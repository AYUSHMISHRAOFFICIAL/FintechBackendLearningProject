
const rateLimiter = require("./rateLimiter.middleware");

// General API rate limiter
const apiLimiter = rateLimiter({
    windowSeconds: 15 * 60,
    maxRequests: 100,
    keyPrefix: "finpay:rate-limit:api",

    keyGenerator: (req) => req.ip
});

// Strict login rate limiter
const loginLimiter = rateLimiter({
    windowSeconds: 60,
    maxRequests: 5,
    keyPrefix: "finpay:rate-limit:login",

    keyGenerator: (req) => req.ip
});

// Transfer rate limiter — per authenticated user
const transferLimiter = rateLimiter({
    windowSeconds: 60,
    maxRequests: 10,

    keyPrefix: "finpay:rate-limit:transfer:user",

    keyGenerator: (req) => {
        return String(req.user.id);
    }
});

module.exports = {
    apiLimiter,
    loginLimiter,
    transferLimiter
};
