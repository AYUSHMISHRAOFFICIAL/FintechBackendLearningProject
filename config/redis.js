const Redis = require("ioredis");
const logger = require("../utils/logger");

function createRedisConnection({ worker = false } = {}) {
    const connection = new Redis({
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT || 6379),
        password: process.env.REDIS_PASSWORD,

        // Upstash requires TLS.
        tls: {},

        // Workers must keep retrying; API producers should fail faster.
        maxRetriesPerRequest: worker ? null : 1,

        connectTimeout: 10000
    });

    connection.on("connect", () => {
        logger.info("Redis connection established", {
            event: "redis_connected",
            worker
        });
    });

    connection.on("ready", () => {
        logger.info("Redis connection ready", {
            event: "redis_ready",
            worker
        });
    });

    connection.on("error", (error) => {
        logger.throttled(
            "error",
            `redis_conn_error:${error.code || error.message}`,
            "Redis connection error",
            {
                event: "redis_connection_error",
                worker,
                errorCode: error.code || null,
                errorMessage: error.message
            },
            10000
        );
    });

    return connection;
}

module.exports = { createRedisConnection };
