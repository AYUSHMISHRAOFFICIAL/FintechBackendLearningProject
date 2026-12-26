const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const redis = require("../config/redisClient");
const { authenticateToken } = require("../middleware/auth.middleware");
const logger = require("../utils/logger");
const { CircuitBreaker, CircuitBreakerOpenError } = require("../utils/circuitBreaker");
const { executeReadQueryWithRetry, classifyDatabaseError } = require("../utils/dbResilience");

const CACHE_TTL = 60;

// Temporary local-development-only fault injection for Redis transaction-cache operations.
// Disabled by default and strictly refused when NODE_ENV === "production".
function isCacheFaultInjectionEnabled() {
    if (process.env.FINPAY_INJECT_TX_CACHE_FAULT !== "true") {
        return false;
    }

    if (process.env.NODE_ENV === "production") {
        logger.throttled(
            "warn",
            "tx_cache_fault_injection_blocked_prod",
            "Refusing to activate transaction-cache fault injection in production",
            { event: "fault_injection_blocked_production" },
            60000
        );
        return false;
    }

    return true;
}

function assertCacheOperationAllowed(operation) {
    if (!isCacheFaultInjectionEnabled()) {
        return;
    }

    const error = new Error(
        `Simulated Redis transaction-cache ${operation} failure (local fault injection)`
    );
    error.code = "ECONNREFUSED";
    error.isInjectedFault = true;
    throw error;
}

// Protects optional Redis cache lookups/writes from slowing down PostgreSQL fallbacks
// when Redis is degraded or unreachable.
const redisCacheBreaker = new CircuitBreaker({
    name: "redis-transaction-cache",
    failureThreshold: 3,
    cooldownMs: 15000,
    successThreshold: 1,
    halfOpenMaxConcurrent: 1
});

router.get("/:accountId", authenticateToken, async (req, res) => {
    try {
        const accountId = Number(req.params.accountId);

        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 10);

        if (
            !Number.isInteger(accountId) ||
            accountId <= 0 ||
            !Number.isInteger(page) ||
            page <= 0 ||
            !Number.isInteger(limit) ||
            limit <= 0 ||
            limit > 100
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid pagination or account details"
            });
        }

        // 1. Always verify account ownership first (safe read-only retry on transient DB error)
        const account = await executeReadQueryWithRetry(
            () => pool.query(
                `SELECT id FROM accounts
                 WHERE id = $1 AND user_id = $2`,
                [accountId, req.user.id]
            ),
            { operationName: "verify_account_ownership" }
        );

        if (account.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Account not found"
            });
        }

        // 2. Construct a version-based cache key
        const userId = req.user.id;

        const versionKey =
            `finpay:transactions:version:user:${userId}:account:${accountId}`;

        const cachePrefix =
            `finpay:transactions:user:${userId}:account:${accountId}:page:${page}:limit:${limit}`;

        let cacheAvailable = false;
        let cacheKey;

        // 3. Try optional Redis cache protected by circuit breaker
        try {
            const cacheResult = await redisCacheBreaker.execute(async () => {
                assertCacheOperationAllowed("get");
                const version = (await redis.get(versionKey)) || "0";
                const resolvedKey = `${cachePrefix}:v${version}`;
                const cachedData = await redis.get(resolvedKey);
                return { resolvedKey, cachedData };
            });

            cacheKey = cacheResult.resolvedKey;
            cacheAvailable = true;

            if (cacheResult.cachedData) {
                logger.debug("Transaction history cache hit", {
                    event: "cache_hit",
                    accountId
                });

                res.set("X-Cache", "HIT");

                return res.status(200).json(JSON.parse(cacheResult.cachedData));
            }

            logger.debug("Transaction history cache miss", {
                event: "cache_miss",
                accountId
            });

        } catch (redisError) {
            if (redisError instanceof CircuitBreakerOpenError) {
                logger.debug("Redis cache circuit open; bypassing to PostgreSQL", {
                    event: "cache_fallback_circuit_open",
                    category: "optional_dependency_fallback",
                    breakerState: redisError.circuitState,
                    accountId
                });
            } else {
                logger.warn("Redis cache read failed; falling back to PostgreSQL", {
                    event: "cache_read_failed",
                    category: "optional_dependency_fallback",
                    errorCode: redisError.code || null,
                    errorMessage: redisError.message,
                    accountId
                });
            }
        }

        // 4. Cache miss or Redis unavailable: query PostgreSQL safely
        const offset = (page - 1) * limit;

        const result = await executeReadQueryWithRetry(
            () => pool.query(
                `SELECT
                    t.id,
                    t.amount,
                    t.status,
                    t.sender_account_id,
                    t.receiver_account_id,
                    sender.user_id AS sender_user_id,
                    receiver.user_id AS receiver_user_id
                 FROM transactions t
                 JOIN accounts sender
                    ON t.sender_account_id = sender.id
                 JOIN accounts receiver
                    ON t.receiver_account_id = receiver.id
                 WHERE t.sender_account_id = $1
                    OR t.receiver_account_id = $1
                 ORDER BY t.id DESC
                 LIMIT $2 OFFSET $3`,
                [accountId, limit, offset]
            ),
            { operationName: "fetch_transaction_history" }
        );

        const responseBody = {
            success: true,
            page,
            limit,
            count: result.rows.length,
            transactions: result.rows
        };

        // 5. Store successful database response in Redis if cache is healthy
        if (cacheAvailable && cacheKey) {
            try {
                await redisCacheBreaker.execute(() => {
                    assertCacheOperationAllowed("setex");
                    return redis.setex(
                        cacheKey,
                        CACHE_TTL,
                        JSON.stringify(responseBody)
                    );
                });
            } catch (redisError) {
                logger.warn("Redis cache write failed; returning PostgreSQL response", {
                    event: "cache_write_failed",
                    category: "optional_dependency_failure",
                    errorCode: redisError.code || null,
                    errorMessage: redisError.message,
                    accountId
                });
            }
        }

        res.set(
            "X-Cache",
            cacheAvailable ? "MISS" : "BYPASS"
        );

        return res.status(200).json(responseBody);

    } catch (error) {
        const dbClassification = classifyDatabaseError(error);
        const statusCode =
            dbClassification.statusCode >= 500 ? dbClassification.statusCode : 500;

        logger.error("Transaction history retrieval failed", {
            event: "transaction_history_error",
            category: dbClassification.category,
            statusCode,
            errorCode: error.code || null
        });

        return res.status(statusCode).json({
            success: false,
            message: "Unable to retrieve transactions"
        });
    }
});

router.redisCacheBreaker = redisCacheBreaker;

module.exports = router;
