const redis = require("../config/redisClient");
const logger = require("../utils/logger");

const RATE_LIMIT_SCRIPT = `
    local current = redis.call("INCR", KEYS[1])

    if current == 1 then
        redis.call("EXPIRE", KEYS[1], ARGV[1])
    end

    local ttl = redis.call("TTL", KEYS[1])

    return {current, ttl}
`;

function rateLimiter({
    windowSeconds,
    maxRequests,
    keyPrefix,
    keyGenerator
}) {
    if (
        !Number.isInteger(windowSeconds) ||
        windowSeconds <= 0 ||
        !Number.isInteger(maxRequests) ||
        maxRequests <= 0 ||
        typeof keyPrefix !== "string" ||
        typeof keyGenerator !== "function"
    ) {
        throw new Error("Invalid rate limiter configuration");
    }

    return async (req, res, next) => {
        try {
            const identifier = keyGenerator(req);

            if (
                typeof identifier !== "string" ||
                identifier.length === 0
            ) {
                return res.status(400).json({
                    success: false,
                    message: "Unable to identify client"
                });
            }

            const redisKey = `${keyPrefix}:${identifier}`;

            const [current, ttl] = await redis.eval(
                RATE_LIMIT_SCRIPT,
                1,
                redisKey,
                windowSeconds
            );

            const remaining = Math.max(
                0,
                maxRequests - Number(current)
            );

            res.setHeader("X-RateLimit-Limit", maxRequests);
            res.setHeader("X-RateLimit-Remaining", remaining);
            res.setHeader("X-RateLimit-Reset", Math.max(0, Number(ttl)));

            if (Number(current) > maxRequests) {
                logger.warn("Rate limit exceeded", {
                    event: "rate_limit_exceeded",
                    keyPrefix,
                    limit: maxRequests,
                    retryAfterSeconds: Math.max(1, Number(ttl))
                });

                return res.status(429).json({
                    success: false,
                    message: "Too many requests. Please try again later.",
                    retryAfter: Math.max(1, Number(ttl))
                });
            }

            return next();
        } catch (error) {
            logger.throttled(
                "error",
                `rate_limit_redis:${keyPrefix}:${error.code || error.message}`,
                "Rate limiter Redis failure; failing closed",
                {
                    event: "rate_limit_redis_error",
                    category: "mandatory_dependency_unavailable",
                    keyPrefix,
                    errorCode: error.code || null,
                    errorMessage: error.message
                },
                5000
            );

            // Fail closed: do not process protected requests
            // when the rate limiter cannot enforce its policy.
            return res.status(503).json({
                success: false,
                message: "Rate limiting service temporarily unavailable"
            });
        }
    };
}

module.exports = rateLimiter;
