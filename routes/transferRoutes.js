const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const redis = require("../config/redisClient");

const pool = require("../config/db");
const { authenticateToken } = require("../middleware/auth.middleware");
const { transferLimiter } = require("../middleware/rateLimiter");
const logger = require("../utils/logger");
const {
    DEFAULT_TRANSACTION_STATEMENT_TIMEOUT_MS,
    applyLocalStatementTimeout,
    classifyDatabaseError,
    safeRollback
} = require("../utils/dbResilience");

/**
 * @swagger
 * /api/v1/transfers:
 *   post:
 *     summary: Execute a financial transfer
 *     description: >
 *       Transfers funds between two accounts owned by the authenticated user
 *       as the sender. Requires an idempotency key to prevent duplicate
 *       processing. Reusing the same key with different request details
 *       returns a conflict.
 *     tags:
 *       - Transfers
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: true
 *         description: >
 *           Unique request key, maximum 255 characters.
 *           Allowed characters are letters, numbers, dot, underscore,
 *           colon and hyphen.
 *         schema:
 *           type: string
 *           maxLength: 255
 *           pattern: '^[a-zA-Z0-9._:-]+$'
 *         example: transfer-unique-001
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - sender_account_id
 *               - receiver_account_id
 *               - amount
 *             properties:
 *               sender_account_id:
 *                 type: integer
 *                 minimum: 1
 *                 example: 5
 *               receiver_account_id:
 *                 type: integer
 *                 minimum: 1
 *                 example: 1
 *               amount:
 *                 type: string
 *                 pattern: '^(0|[1-9]\d*)(\.\d{1,2})?$'
 *                 example: "100.00"
 *     responses:
 *       201:
 *         description: Transfer successful
 *       400:
 *         description: Invalid transfer details or insufficient balance
 *       401:
 *         description: Authentication required
 *       403:
 *         description: Unauthorized sender account access
 *       404:
 *         description: Account not found
 *       409:
 *         description: Idempotency key conflict or request still processing
 *       429:
 *         description: Transfer rate limit exceeded
 *       500:
 *         description: Transfer failed
 */
router.post(
    "/",
    authenticateToken,
    transferLimiter,
    async (req, res) => {
    const {
        sender_account_id,
        receiver_account_id,
        amount
    } = req.body || {};

    // 1. Validate transfer details
    if (
        !Number.isInteger(sender_account_id) ||
        !Number.isInteger(receiver_account_id) ||
        sender_account_id <= 0 ||
        receiver_account_id <= 0 ||
        sender_account_id === receiver_account_id ||
        typeof amount !== "string" ||
        !/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(amount) ||
        Number(amount) <= 0
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid transfer details"
        });
    }

    // 2. Require an idempotency key
    const idempotencyKey = req.get("Idempotency-Key");

    if (
        !idempotencyKey ||
        idempotencyKey.length > 255 ||
        !/^[a-zA-Z0-9._:-]+$/.test(idempotencyKey)
    ) {
        return res.status(400).json({
            success: false,
            message: "A valid Idempotency-Key header is required"
        });
    }

    // 3. Create a fingerprint of the request
    const requestHash = crypto
        .createHash("sha256")
        .update(JSON.stringify({
            sender_account_id,
            receiver_account_id,
            amount
        }))
        .digest("hex");

    let client;
    let releaseError = null;

    try {
        client = await pool.connect();

        await client.query("BEGIN");

        // Enforce PostgreSQL-side statement cancellation inside the transaction
        // so slow queries release row locks before the Node driver timeout fires.
        await applyLocalStatementTimeout(
            client,
            DEFAULT_TRANSACTION_STATEMENT_TIMEOUT_MS
        );

        // 4. Try to reserve this key for this user
        const reservation = await client.query(
            `INSERT INTO idempotency_records
                (user_id, idempotency_key, request_hash)
             VALUES ($1, $2, $3)
             ON CONFLICT (user_id, idempotency_key)
             DO NOTHING
             RETURNING id`,
            [req.user.id, idempotencyKey, requestHash]
        );

        // 5. Key already exists: retrieve original result
        if (reservation.rows.length === 0) {
            const existing = await client.query(
                `SELECT request_hash, response_status, response_body
                 FROM idempotency_records
                 WHERE user_id = $1 AND idempotency_key = $2
                 FOR UPDATE`,
                [req.user.id, idempotencyKey]
            );

            if (existing.rows.length === 0) {
                throw new Error("Unable to retrieve idempotency record");
            }

            const record = existing.rows[0];

            if (record.request_hash !== requestHash) {
                const error = new Error(
                    "Idempotency key was already used with different transfer details"
                );
                error.statusCode = 409;
                throw error;
            }

            if (
                record.response_status === null ||
                record.response_body === null
            ) {
                const error = new Error(
                    "Request is still being processed. Retry shortly."
                );
                error.statusCode = 409;
                throw error;
            }

            await client.query("COMMIT");

            return res
                .status(record.response_status)
                .json(record.response_body);
        }

        // 6. Lock both accounts
        const accounts = await client.query(
            `SELECT id, user_id, balance
             FROM accounts
             WHERE id = ANY($1::int[])
             ORDER BY id
             FOR UPDATE`,
            [[sender_account_id, receiver_account_id]]
        );

        if (accounts.rows.length !== 2) {
            const error = new Error("Account not found");
            error.statusCode = 404;
            throw error;
        }

        const sender = accounts.rows.find(
            account => Number(account.id) === sender_account_id
        );

        const receiver = accounts.rows.find(
            account => Number(account.id) === receiver_account_id
        );

        if (Number(sender.user_id) !== Number(req.user.id)) {
            const error = new Error("Unauthorized account access");
            error.statusCode = 403;
            throw error;
        }

        // 7. Check sender balance
        const check = await client.query(
            `SELECT balance >= $1::numeric AS sufficient
             FROM accounts
             WHERE id = $2`,
            [amount, sender_account_id]
        );

        if (!check.rows[0].sufficient) {
            const error = new Error("Insufficient balance");
            error.statusCode = 400;
            throw error;
        }

        // 8. Debit sender
        await client.query(
            `UPDATE accounts
             SET balance = balance - $1::numeric
             WHERE id = $2`,
            [amount, sender_account_id]
        );

        // 9. Credit receiver
        await client.query(
            `UPDATE accounts
             SET balance = balance + $1::numeric
             WHERE id = $2`,
            [amount, receiver_account_id]
        );

        // 10. Create transaction record
        const result = await client.query(
            `INSERT INTO transactions
                (sender_account_id, receiver_account_id, amount, status)
             VALUES ($1, $2, $3, 'SUCCESS')
             RETURNING *`,
            [sender_account_id, receiver_account_id, amount]
        );

        const responseBody = {
            success: true,
            message: "Transfer successful",
            transaction: result.rows[0]
        };

        // 11. Save the original API response
        await client.query(
            `UPDATE idempotency_records
             SET response_status = $1,
                 response_body = $2::jsonb
             WHERE user_id = $3
               AND idempotency_key = $4`,
            [
                201,
                JSON.stringify(responseBody),
                req.user.id,
                idempotencyKey
            ]
        );

        // 12. Commit transfer AND idempotency record together
        await client.query("COMMIT");

        // 13. Invalidate transaction-history cache versions (best-effort post-commit)
        try {
            await Promise.all([
                redis.incr(
                    `finpay:transactions:version:user:${sender.user_id}:account:${sender_account_id}`
                ),
                redis.incr(
                    `finpay:transactions:version:user:${receiver.user_id}:account:${receiver_account_id}`
                )
            ]);

            logger.debug("Transaction history cache invalidated", {
                event: "cache_invalidated",
                senderAccountId: sender_account_id,
                receiverAccountId: receiver_account_id
            });

        } catch (cacheError) {
            // Transfer is already committed. Never report it as failed
            // merely because cache invalidation failed.
            logger.warn("Post-commit cache invalidation failed; transfer remains committed", {
                event: "cache_invalidation_failed",
                category: "optional_dependency_failure",
                errorCode: cacheError.code || null,
                errorMessage: cacheError.message
            });
        }

        return res.status(201).json(responseBody);

    } catch (error) {
        const dbClassification = classifyDatabaseError(error);

        if (client) {
            const rollbackError = await safeRollback(client, {
                operation: "transfer",
                userId: req.user?.id
            });

            // Destroy pooled connection if rollback failed or a driver-side read timeout
            // left the wire state potentially out of sync.
            if (rollbackError || dbClassification.category === "db_driver_timeout") {
                releaseError = rollbackError || error;
            }
        }

        const status =
            error.statusCode ||
            (dbClassification.statusCode >= 500 ? dbClassification.statusCode : 500);

        const category = error.statusCode
            ? "transfer_rejected"
            : dbClassification.category;

        logger.error("Transfer request failed", {
            event: "transfer_failed",
            category,
            statusCode: status,
            errorCode: error.code || null,
            userId: req.user?.id
        });

        return res.status(status).json({
            success: false,
            message: status >= 500
                ? "Transfer failed"
                : error.message
        });

    } finally {
        if (client) {
            if (releaseError) {
                client.release(releaseError);
            } else {
                client.release();
            }
        }
    }
});

module.exports = router;
