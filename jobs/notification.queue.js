
const { Queue } = require("bullmq");
const { createRedisConnection } = require("../config/redis");

const notificationQueue = new Queue("finpay-notifications", {
    connection: createRedisConnection(),

    defaultJobOptions: {
        attempts: 3,

        backoff: {
            type: "exponential",
            delay: 2000
        },

        removeOnComplete: true,
        removeOnFail: false
    }
});

module.exports = notificationQueue;
