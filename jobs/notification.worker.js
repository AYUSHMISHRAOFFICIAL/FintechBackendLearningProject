const { Worker } = require("bullmq");
const { createRedisConnection } = require("../config/redis");
const logger = require("../utils/logger");

async function processNotificationJob(job) {
    logger.info("Processing notification job", {
        event: "notification_job_processing",
        jobId: job.id
    });

    // Demo notification processing
    await new Promise(resolve => setTimeout(resolve, 2000));

    logger.info("Notification job processed", {
        event: "notification_job_processed",
        jobId: job.id
    });

    return {
        delivered: true,
        processedAt: new Date().toISOString()
    };
}

function startNotificationWorker() {
    const worker = new Worker(
        "finpay-notifications",
        processNotificationJob,
        {
            connection: createRedisConnection({ worker: true })
        }
    );

    worker.on("completed", (job) => {
        logger.info("Notification job completed", {
            event: "notification_worker_completed",
            jobId: job?.id || null
        });
    });

    worker.on("failed", (job, error) => {
        logger.error("Notification job failed", {
            event: "notification_worker_failed",
            jobId: job?.id || null,
            errorCode: error?.code || null,
            errorMessage: error?.message || "Unknown worker error"
        });
    });

    logger.info("FinPay notification worker started", {
        event: "notification_worker_started"
    });

    return worker;
}

if (require.main === module) {
    startNotificationWorker();
}

module.exports = {
    processNotificationJob,
    startNotificationWorker
};
