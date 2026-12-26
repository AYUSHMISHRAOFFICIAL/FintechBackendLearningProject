const express = require("express");
const assert = require("assert");

// 1. Create a mocked Redis client
let redisEvalCalls = 0;

const mockRedis = {
    eval: async () => {
        redisEvalCalls++;

        throw new Error("Simulated Redis connection failure");
    }
};

// 2. Replace redisClient before importing the middleware
const redisPath = require.resolve("./config/redisClient");

require.cache[redisPath] = {
    id: redisPath,
    filename: redisPath,
    loaded: true,
    exports: mockRedis
};

// 3. Import your actual rate limiter
const rateLimiter = require("./middleware/rateLimiter.middleware");

const app = express();

let protectedHandlerExecuted = false;

// 4. Configure rate limiter
const testLimiter = rateLimiter({
    windowSeconds: 60,
    maxRequests: 5,
    keyPrefix: "test",
    keyGenerator: () => "test-user"
});

// 5. Protected endpoint
app.get("/protected", testLimiter, (req, res) => {
    protectedHandlerExecuted = true;

    res.status(200).json({
        success: true,
        message: "Protected route executed"
    });
});

// 6. Run tests
async function runTests() {
    const server = app.listen(0);

    try {
        const address = server.address();
        const url = `http://127.0.0.1:${address.port}/protected`;

        console.log("\nTEST 1: Simulate Redis failure");

        const response = await fetch(url);
        const body = await response.json();

        console.log("HTTP Status:", response.status);
        console.log("Response:", body);

        console.log("\nTEST 2: Verify Redis was called");

        console.log("Redis eval calls:", redisEvalCalls);

        console.log("\nTEST 3: Verify protected route was blocked");

        console.log(
            "Protected handler executed:",
            protectedHandlerExecuted
        );

        // Assertions
        assert.strictEqual(response.status, 503);

        assert.strictEqual(
            body.success,
            false
        );

        assert.strictEqual(
            body.message,
            "Rate limiting service temporarily unavailable"
        );

        assert.strictEqual(redisEvalCalls, 1);

        assert.strictEqual(
            protectedHandlerExecuted,
            false
        );

        console.log("\nALL ASSERTIONS PASSED!");

    } catch (error) {
        console.error("\nTEST FAILED:", error.message);
        process.exitCode = 1;

    } finally {
        await new Promise((resolve, reject) => {
            server.close((error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    }
}

runTests();
