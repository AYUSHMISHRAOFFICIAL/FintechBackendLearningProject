const express = require("express");
const router = express.Router();

const notificationQueue = require("../jobs/notification.queue");
const logger = require("../utils/logger");

router.post("/demo", async (req, res) => {
    try {
        const { email, message } = req.body || {};

        if (!email || !message) {
            return res.status(400).json({
                success: false,
                message: "Email and message are required"
            });
        }

        const job = await notificationQueue.add("send-notification", {
            email,
            message
        });

        return res.status(202).json({
            success: true,
            message: "Notification queued successfully",
            jobId: job.id
        });

    } catch (error) {
        logger.error("Notification queue error", {
            event: "notification_queue_error",
            category: "queue_dependency_unavailable",
            errorCode: error.code || null,
            errorMessage: error.message
        });

        return res.status(503).json({
            success: false,
            message: "Could not queue notification"
        });
    }
});

module.exports = router;
