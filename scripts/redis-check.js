
require("dotenv").config();

const { createRedisConnection } = require("../config/redis");

async function checkRedis() {
    const redis = createRedisConnection();

    try {
        const response = await redis.ping();

        console.log("--------------------------------");
        console.log("FinPay Redis Connection Test");
        console.log("--------------------------------");
        console.log("Redis response:", response);

        if (response !== "PONG") {
            throw new Error("Unexpected Redis response");
        }

        console.log("Redis connection successful!");
    } catch (error) {
        console.error("Redis connection failed:", error.message);
        process.exitCode = 1;
    } finally {
        await redis.quit();
    }
}

checkRedis();

