require("dotenv").config();

const app = require("./app");
const pool = require("./config/db");
const redis = require("./config/redisClient");
const logger = require("./utils/logger");
const { retry } = require("./utils/retry");

const PORT = process.env.PORT || 3000;

let httpServer = null;
let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logger.info("Shutdown signal received; draining resources", {
    event: "server_shutdown_started",
    signal
  });

  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(() => resolve());
    });
  }

  try {
    await pool.end();
    logger.info("PostgreSQL pool closed cleanly", {
      event: "db_pool_closed"
    });
  } catch (error) {
    logger.error("Error closing PostgreSQL pool", {
      event: "db_pool_close_error",
      errorMessage: error.message
    });
  }

  try {
    if (redis && typeof redis.quit === "function") {
      await redis.quit();
      logger.info("Redis connection closed cleanly", {
        event: "redis_closed"
      });
    }
  } catch (error) {
    logger.warn("Error closing Redis connection", {
      event: "redis_close_error",
      errorMessage: error.message
    });
  }

  process.exit(0);
}

async function startServer() {
  try {
    await retry(
      () => pool.query("SELECT 1"),
      {
        maxAttempts: 3,
        initialDelayMs: 300,
        maxDelayMs: 2000,
        operationName: "startup_db_connect"
      }
    );

    logger.info("Neon PostgreSQL connected successfully!");

    httpServer = app.listen(PORT, () => {
      logger.info(`FinPay API running on port ${PORT}`);
      logger.info("FinPay application started");
    });

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));

  } catch (error) {
    logger.error(`Database connection failed: ${error.message}`, {
      event: "startup_db_failed",
      errorCode: error.code || null
    });
    process.exit(1);
  }
}

startServer();
