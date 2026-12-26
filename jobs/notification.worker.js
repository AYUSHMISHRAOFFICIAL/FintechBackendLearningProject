const { Worker } = require("bullmq");
const { createRedisConnection } = require("../config/redis");

const worker = new Worker(
    "finpay-notifications",
    async (job) => {
        console.log("Processing notification:", job.id);
        console.log("Notification data:", job.data);

        // Demo notification processing
        await new Promise(resolve => setTimeout(resolve, 2000));

        console.log("Notification processed successfully!");

        return {
            delivered: true,
            processedAt: new Date().toISOString()
        };
    },
    {
        connection: createRedisConnection({ worker: true })
    }
);

worker.on("completed", (job) => {
    console.log(`[WORKER] Job ${job.id} completed`);
});

worker.on("failed", (job, error) => {
    console.error(`[WORKER] Job ${job?.id} failed:`, error.message);
});

console.log("[WORKER] FinPay notification worker started");