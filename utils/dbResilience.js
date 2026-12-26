const logger = require("./logger");
const { retry, TRANSIENT_NETWORK_CODES, TRANSIENT_PG_CODES } = require("./retry");

const PG_ERROR_CODES = Object.freeze({
    STATEMENT_TIMEOUT: "57014",
    TOO_MANY_CONNECTIONS: "53300",
    SERIALIZATION_FAILURE: "40001",
    DEADLOCK_DETECTED: "40P01",
    UNIQUE_VIOLATION: "23505"
});

const DEFAULT_TRANSACTION_STATEMENT_TIMEOUT_MS = Number(
    process.env.DB_TX_STATEMENT_TIMEOUT_MS || 8000
);

function classifyDatabaseError(error) {
    if (!error) {
        return {
            category: "db_unknown_error",
            code: null,
            isTimeout: false,
            isTransient: false,
            statusCode: 500
        };
    }

    const code = typeof error.code === "string" ? error.code : null;
    const message = typeof error.message === "string" ? error.message : "";

    if (code === PG_ERROR_CODES.STATEMENT_TIMEOUT) {
        return {
            category: "db_statement_timeout",
            code,
            isTimeout: true,
            isTransient: false,
            statusCode: 504
        };
    }

    if (
        code === "ETIMEDOUT" ||
        /query read timeout/i.test(message) ||
        /connection terminated due to connection timeout/i.test(message) ||
        /timeout exceeded when trying to connect/i.test(message)
    ) {
        return {
            category: "db_driver_timeout",
            code: code || "ETIMEDOUT",
            isTimeout: true,
            isTransient: true,
            statusCode: 504
        };
    }

    if (
        code === PG_ERROR_CODES.SERIALIZATION_FAILURE ||
        code === PG_ERROR_CODES.DEADLOCK_DETECTED
    ) {
        return {
            category: "db_concurrency_conflict",
            code,
            isTimeout: false,
            isTransient: true,
            statusCode: 503
        };
    }

    if (
        (code && TRANSIENT_PG_CODES.has(code)) ||
        (code && TRANSIENT_NETWORK_CODES.has(code))
    ) {
        return {
            category: "db_connection_error",
            code,
            isTimeout: false,
            isTransient: true,
            statusCode: 503
        };
    }

    if (code === PG_ERROR_CODES.UNIQUE_VIOLATION) {
        return {
            category: "db_unique_violation",
            code,
            isTimeout: false,
            isTransient: false,
            statusCode: 409
        };
    }

    return {
        category: "db_error",
        code,
        isTimeout: false,
        isTransient: false,
        statusCode: error.statusCode || 500
    };
}

/**
 * Applies transaction-scoped statement_timeout on a pooled client.
 * Required for Neon pooled connections where startup options reject statement_timeout.
 */
async function applyLocalStatementTimeout(
    client,
    timeoutMs = DEFAULT_TRANSACTION_STATEMENT_TIMEOUT_MS
) {
    if (!client || typeof client.query !== "function") {
        throw new TypeError("A valid PostgreSQL client is required");
    }

    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000) {
        throw new RangeError("timeoutMs must be an integer between 1 and 60000");
    }

    await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
}

/**
 * Safely rolls back an active transaction and returns any rollback error so
 * callers can destroy corrupted/broken clients via client.release(rollbackError).
 */
async function safeRollback(client, context = {}) {
    if (!client || typeof client.query !== "function") {
        return null;
    }

    try {
        await client.query("ROLLBACK");
        return null;
    } catch (rollbackError) {
        logger.error("PostgreSQL transaction rollback failed", {
            event: "db_rollback_failed",
            ...context,
            errorCode: rollbackError.code || null,
            errorMessage: rollbackError.message
        });
        return rollbackError;
    }
}

function isTransientDbReadError(error) {
    const classification = classifyDatabaseError(error);
    return classification.isTransient && classification.code !== PG_ERROR_CODES.STATEMENT_TIMEOUT;
}

/**
 * Executes a safe, read-only database operation with bounded retry on
 * transient connection/availability errors. Never use for financial mutations.
 */
async function executeReadQueryWithRetry(queryFn, options = {}) {
    return retry(queryFn, {
        maxAttempts: options.maxAttempts ?? 2,
        initialDelayMs: options.initialDelayMs ?? 50,
        maxDelayMs: options.maxDelayMs ?? 250,
        jitter: options.jitter ?? true,
        shouldRetry: options.shouldRetry ?? isTransientDbReadError,
        operationName: options.operationName || "pg_read_query",
        delayFn: options.delayFn,
        randomFn: options.randomFn,
        onRetry: options.onRetry
    });
}

module.exports = {
    PG_ERROR_CODES,
    DEFAULT_TRANSACTION_STATEMENT_TIMEOUT_MS,
    classifyDatabaseError,
    applyLocalStatementTimeout,
    safeRollback,
    isTransientDbReadError,
    executeReadQueryWithRetry
};
