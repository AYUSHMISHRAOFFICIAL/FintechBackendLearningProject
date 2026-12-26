const logger = require("./logger");

const TRANSIENT_NETWORK_CODES = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "EPIPE",
    "EAI_AGAIN",
    "ENOTFOUND",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "ERR_SOCKET_CONNECTION_TIMEOUT"
]);

// Note: PostgreSQL "08007" (transaction_resolution_unknown) is intentionally excluded
// from transient retries because an unknown commit outcome must never trigger
// an automatic repeat of a potentially committed operation.
const TRANSIENT_PG_CODES = new Set([
    "08000", // connection_exception
    "08001", // sqlclient_unable_to_establish_sqlconnection
    "08003", // connection_does_not_exist
    "08004", // sqlserver_rejected_establishment_of_sqlconnection
    "08006", // connection_failure
    "40001", // serialization_failure
    "40P01", // deadlock_detected
    "53300", // too_many_connections
    "57P01", // admin_shutdown
    "57P02", // crash_shutdown
    "57P03", // cannot_connect_now
    "57P04"  // database_dropped
]);

const PERMANENT_PG_CODES = new Set([
    "08007", // transaction_resolution_unknown (ambiguous outcome; do not blindly retry)
    "22P02", // invalid_text_representation
    "23502", // not_null_violation
    "23503", // foreign_key_violation
    "23505", // unique_violation
    "23514", // check_violation
    "42601", // syntax_error
    "42703", // undefined_column
    "42P01", // undefined_table
    "57014"  // query_canceled / statement_timeout (do not amplify slow queries)
]);

const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 409, 422]);

function defaultDelay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFiniteNonNegativeNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Extracts Retry-After delay in milliseconds from error.retryAfterMs or HTTP Retry-After
 * fields/headers (numeric seconds or HTTP-date). When the upstream delay exceeds
 * maxDelayMs, it is capped at maxDelayMs to avoid unbounded caller stalls.
 */
function parseRetryAfterMs(error, maxDelayMs, nowFn = Date.now) {
    if (!error) {
        return 0;
    }

    if (error.retryAfterMs !== undefined && error.retryAfterMs !== null) {
        if (!isFiniteNonNegativeNumber(error.retryAfterMs)) {
            logger.warn("Ignoring invalid error.retryAfterMs value", {
                event: "invalid_retry_after",
                field: "retryAfterMs"
            });
            return 0;
        }
        return Math.min(error.retryAfterMs, maxDelayMs);
    }

    const headers = error.headers || error.response?.headers || null;
    const rawHeader =
        error.retryAfter ??
        headers?.["retry-after"] ??
        headers?.["Retry-After"] ??
        (typeof headers?.get === "function" ? headers.get("retry-after") : undefined);

    if (rawHeader === undefined || rawHeader === null || rawHeader === "") {
        return 0;
    }

    if (typeof rawHeader === "number") {
        if (!isFiniteNonNegativeNumber(rawHeader)) {
            return 0;
        }
        return Math.min(Math.floor(rawHeader * 1000), maxDelayMs);
    }

    if (typeof rawHeader === "string") {
        const trimmed = rawHeader.trim();
        if (/^\d+(\.\d+)?$/.test(trimmed)) {
            const seconds = Number(trimmed);
            if (isFiniteNonNegativeNumber(seconds)) {
                return Math.min(Math.floor(seconds * 1000), maxDelayMs);
            }
            return 0;
        }

        const parsedTimestamp = Date.parse(trimmed);
        if (Number.isFinite(parsedTimestamp)) {
            const deltaMs = Math.max(0, parsedTimestamp - nowFn());
            return Math.min(deltaMs, maxDelayMs);
        }
    }

    return 0;
}

function isTransientError(error) {
    if (!error) {
        return false;
    }

    if (
        error.isTransient === false ||
        error.name === "CircuitBreakerOpenError" ||
        error.code === "CIRCUIT_OPEN"
    ) {
        return false;
    }

    if (error.isTransient === true) {
        return true;
    }

    const status = error.statusCode ?? error.status;
    if (typeof status === "number") {
        if (PERMANENT_HTTP_STATUSES.has(status)) {
            return false;
        }
        if (TRANSIENT_HTTP_STATUSES.has(status)) {
            return true;
        }
    }

    if (typeof error.code === "string") {
        if (PERMANENT_PG_CODES.has(error.code)) {
            return false;
        }
        if (
            TRANSIENT_NETWORK_CODES.has(error.code) ||
            TRANSIENT_PG_CODES.has(error.code)
        ) {
            return true;
        }
    }

    return false;
}

function validateRetryOptions(options) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("Retry options must be an object");
    }

    const {
        maxAttempts = 3,
        initialDelayMs = 100,
        maxDelayMs = 5000,
        jitter = true,
        maxJitterMs = null,
        maxElapsedMs = null,
        shouldRetry = isTransientError,
        delayFn = defaultDelay,
        randomFn = Math.random,
        nowFn = Date.now,
        onRetry = null,
        operationName = "operation"
    } = options;

    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
        throw new RangeError("maxAttempts must be an integer >= 1");
    }

    if (!isFiniteNonNegativeNumber(initialDelayMs)) {
        throw new RangeError("initialDelayMs must be a finite number >= 0");
    }

    if (!isFiniteNonNegativeNumber(maxDelayMs) || maxDelayMs < initialDelayMs) {
        throw new RangeError("maxDelayMs must be a finite number >= initialDelayMs");
    }

    if (maxJitterMs !== null && !isFiniteNonNegativeNumber(maxJitterMs)) {
        throw new RangeError("maxJitterMs must be a finite number >= 0 or null");
    }

    if (
        maxElapsedMs !== null &&
        (typeof maxElapsedMs !== "number" || !Number.isFinite(maxElapsedMs) || maxElapsedMs <= 0)
    ) {
        throw new RangeError("maxElapsedMs must be a finite number > 0 or null");
    }

    if (typeof shouldRetry !== "function") {
        throw new TypeError("shouldRetry must be a function");
    }

    if (typeof delayFn !== "function") {
        throw new TypeError("delayFn must be a function");
    }

    if (typeof randomFn !== "function") {
        throw new TypeError("randomFn must be a function");
    }

    if (typeof nowFn !== "function") {
        throw new TypeError("nowFn must be a function");
    }

    if (onRetry !== null && typeof onRetry !== "function") {
        throw new TypeError("onRetry must be a function or null");
    }

    if (typeof operationName !== "string" || operationName.trim().length === 0) {
        throw new TypeError("operationName must be a non-empty string");
    }

    return {
        maxAttempts,
        initialDelayMs,
        maxDelayMs,
        jitter: Boolean(jitter),
        maxJitterMs,
        maxElapsedMs,
        shouldRetry,
        delayFn,
        randomFn,
        nowFn,
        onRetry,
        operationName: operationName.trim()
    };
}

/**
 * Computes exponential backoff delay:
 * delay = min(initialDelayMs * 2^attempt, maxDelayMs) + boundedJitter
 */
function calculateBackoffDelay({
    attempt,
    initialDelayMs = 100,
    maxDelayMs = 5000,
    jitter = true,
    maxJitterMs = null,
    randomFn = Math.random
}) {
    if (!Number.isInteger(attempt) || attempt < 0) {
        throw new RangeError("attempt must be an integer >= 0");
    }

    if (!isFiniteNonNegativeNumber(initialDelayMs)) {
        throw new RangeError("initialDelayMs must be a finite number >= 0");
    }

    if (!isFiniteNonNegativeNumber(maxDelayMs) || maxDelayMs < initialDelayMs) {
        throw new RangeError("maxDelayMs must be a finite number >= initialDelayMs");
    }

    if (maxJitterMs !== null && !isFiniteNonNegativeNumber(maxJitterMs)) {
        throw new RangeError("maxJitterMs must be a finite number >= 0 or null");
    }

    if (typeof randomFn !== "function") {
        throw new TypeError("randomFn must be a function");
    }

    const exponentialDelay = initialDelayMs * Math.pow(2, attempt);
    const baseDelay = Math.min(exponentialDelay, maxDelayMs);

    if (!jitter) {
        return baseDelay;
    }

    const jitterBound = maxJitterMs !== null
        ? maxJitterMs
        : Math.floor(baseDelay * 0.25);

    const rawRandom = Number(randomFn());
    const clampedRandom = Number.isFinite(rawRandom)
        ? Math.min(1, Math.max(0, rawRandom))
        : 0;

    const jitterDelay = Math.floor(clampedRandom * jitterBound);
    return baseDelay + jitterDelay;
}

async function retry(fn, options = {}) {
    if (typeof fn !== "function") {
        throw new TypeError("Retry target must be a function");
    }

    const config = validateRetryOptions(options);
    const startedAt = config.nowFn();
    let lastError;

    for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
        try {
            return await fn(attempt);
        } catch (error) {
            lastError = error;

            let isRetryableError;
            try {
                isRetryableError = Boolean(config.shouldRetry(error, attempt));
            } catch (classificationError) {
                logger.error("Retry classification callback failed; propagating classifier error", {
                    event: "retry_classifier_error",
                    operation: config.operationName,
                    attempt,
                    errorMessage: classificationError.message
                });
                throw classificationError;
            }

            if (!isRetryableError) {
                throw error;
            }

            if (attempt >= config.maxAttempts) {
                logger.error("Retry attempts exhausted", {
                    event: "retry_exhausted",
                    operation: config.operationName,
                    attemptsMade: attempt,
                    maxAttempts: config.maxAttempts,
                    elapsedMs: Math.max(0, config.nowFn() - startedAt),
                    errorCode: error.code || null,
                    statusCode: error.statusCode ?? error.status ?? null
                });
                throw error;
            }

            const exponentialWait = calculateBackoffDelay({
                attempt: attempt - 1,
                initialDelayMs: config.initialDelayMs,
                maxDelayMs: config.maxDelayMs,
                jitter: config.jitter,
                maxJitterMs: config.maxJitterMs,
                randomFn: config.randomFn
            });

            const retryAfterMs = parseRetryAfterMs(error, config.maxDelayMs, config.nowFn);
            const delayMs = Math.max(exponentialWait, retryAfterMs);

            if (config.maxElapsedMs !== null) {
                const elapsedMs = Math.max(0, config.nowFn() - startedAt);
                const remainingBudgetMs = config.maxElapsedMs - elapsedMs;

                if (remainingBudgetMs <= 0 || delayMs > remainingBudgetMs) {
                    logger.error("Retry time budget exhausted", {
                        event: "retry_budget_exhausted",
                        operation: config.operationName,
                        attempt,
                        maxAttempts: config.maxAttempts,
                        elapsedMs,
                        maxElapsedMs: config.maxElapsedMs,
                        nextDelayMs: delayMs,
                        errorCode: error.code || null,
                        statusCode: error.statusCode ?? error.status ?? null
                    });
                    throw error;
                }
            }

            logger.warn("Transient failure detected; scheduling retry", {
                event: "retry_scheduled",
                operation: config.operationName,
                attempt,
                maxAttempts: config.maxAttempts,
                delayMs,
                errorCode: error.code || null,
                statusCode: error.statusCode ?? error.status ?? null
            });

            if (config.onRetry) {
                try {
                    config.onRetry({
                        attempt,
                        maxAttempts: config.maxAttempts,
                        delayMs,
                        error,
                        operationName: config.operationName
                    });
                } catch (callbackError) {
                    logger.warn("onRetry callback failed; continuing retry schedule", {
                        event: "retry_callback_error",
                        operation: config.operationName,
                        attempt,
                        errorMessage: callbackError.message
                    });
                }
            }

            if (delayMs > 0) {
                await config.delayFn(delayMs);
            }
        }
    }

    throw lastError;
}

module.exports = {
    retry,
    calculateBackoffDelay,
    parseRetryAfterMs,
    isTransientError,
    TRANSIENT_NETWORK_CODES,
    TRANSIENT_PG_CODES,
    PERMANENT_PG_CODES
};
