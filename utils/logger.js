const winston = require("winston");
const { getRequestId } = require("./requestContext");

const SENSITIVE_KEY_PATTERN =
    /^(password|password_hash|token|access_?token|refresh_?token|jwt|jwt_secret|authorization|secret|database_url|redis_password|connectionstring|cookie|set[-_]?cookie|api_?key|x[-_]?api[-_]?key|client_?secret|private_?key)$/i;

const CONNECTION_URI_PATTERN =
    /\b(postgres(?:ql)?|rediss?):\/\/[^\s"'`]+/gi;

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const SENSITIVE_QUERY_PARAM_PATTERN =
    /([?&](?:token|access_?token|refresh_?token|jwt|secret|password|api_?key|x-api-key|client_secret|authorization|session|code)=)[^&\s"'`]+/gi;

function sanitizeString(value) {
    return value
        .replace(CONNECTION_URI_PATTERN, "$1://[REDACTED]")
        .replace(BEARER_PATTERN, "Bearer [REDACTED]")
        .replace(JWT_PATTERN, "[REDACTED_JWT]")
        .replace(SENSITIVE_QUERY_PARAM_PATTERN, "$1[REDACTED]");
}

function sanitizeLogMeta(value, depth = 0) {
    if (value === null || value === undefined) {
        return value;
    }

    if (depth > 4) {
        return "[TRUNCATED]";
    }

    if (typeof value === "string") {
        return sanitizeString(value);
    }

    if (typeof value !== "object") {
        return value;
    }

    if (value instanceof Error) {
        return {
            name: value.name,
            message: sanitizeString(value.message || ""),
            code: value.code,
            statusCode: value.statusCode
        };
    }

    if (Array.isArray(value)) {
        return value.map((item) => sanitizeLogMeta(item, depth + 1));
    }

    const sanitized = {};
    for (const [key, entry] of Object.entries(value)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
            sanitized[key] = "[REDACTED]";
        } else {
            sanitized[key] = sanitizeLogMeta(entry, depth + 1);
        }
    }

    return sanitized;
}

const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || "debug",

    format: winston.format.combine(
        winston.format.timestamp({
            format: "YYYY-MM-DD HH:mm:ss"
        }),

        winston.format.printf(({ timestamp, level, message, ...meta }) => {
            const safeMessage =
                typeof message === "string"
                    ? sanitizeString(message)
                    : sanitizeLogMeta(message);

            const activeRequestId = meta.requestId || getRequestId();
            const metaCopy = {};

            for (const key of Object.keys(meta)) {
                if (typeof key === "string") {
                    metaCopy[key] = meta[key];
                }
            }

            if (activeRequestId && !metaCopy.requestId) {
                metaCopy.requestId = activeRequestId;
            }

            if (Object.keys(metaCopy).length === 0) {
                return `[${timestamp}] [${level.toUpperCase()}] ${safeMessage}`;
            }

            const safeMeta = sanitizeLogMeta(metaCopy);
            return `[${timestamp}] [${level.toUpperCase()}] ${safeMessage} | ${JSON.stringify(safeMeta)}`;
        })
    ),

    transports: [
        new winston.transports.Console(),

        new winston.transports.File({
            filename: "logs/error.log",
            level: "error"
        }),

        new winston.transports.File({
            filename: "logs/combined.log"
        })
    ]
});

const throttleState = new Map();

/**
 * Emits a log entry at most once per intervalMs for a given dedupKey,
 * tracking how many identical events were suppressed in between.
 */
logger.throttled = function logThrottled(
    level,
    dedupKey,
    message,
    meta = {},
    intervalMs = 10000
) {
    const now = Date.now();
    const existing = throttleState.get(dedupKey);

    if (existing && now - existing.lastLoggedAt < intervalMs) {
        existing.suppressedCount += 1;
        return false;
    }

    const suppressedCount = existing ? existing.suppressedCount : 0;
    throttleState.set(dedupKey, {
        lastLoggedAt: now,
        suppressedCount: 0
    });

    const payload = suppressedCount > 0
        ? { ...meta, suppressedDuplicates: suppressedCount }
        : { ...meta };

    const logFn = typeof logger[level] === "function"
        ? logger[level].bind(logger)
        : logger.error.bind(logger);

    logFn(message, payload);
    return true;
};

logger.sanitizeLogMeta = sanitizeLogMeta;
logger.sanitizeString = sanitizeString;

module.exports = logger;
