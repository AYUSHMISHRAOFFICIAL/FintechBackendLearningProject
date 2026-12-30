const express = require("express");
require("dotenv").config();
const helmet = require("helmet");
const NodeCache = require("node-cache");
const logger = require("./utils/logger");
const {
  requestTracing,
  getSafeRequestPath
} = require("./middleware/requestTracing.middleware");
const { body } = require("express-validator");
const swaggerUi = require("swagger-ui-express");
const swaggerSpec = require("./config/swagger");
const cors = require("cors");

const allowedOrigins = (process.env.CLIENT_ORIGINS || "")
  .split(",")
  .map(origin => origin.trim())
  .filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {

    // Allow requests without an Origin header,
    // such as Postman and server-to-server requests.
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    // Do not grant browser access to other origins.
    return callback(null, false);
  },

  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],

  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Request-Id",
    "Idempotency-Key"
  ],

  exposedHeaders: ["X-Request-Id"]
};


const userRoutes = require("./routes/user.routes");
const authRoutes = require("./routes/auth.routes");
const transferRoutes = require("./routes/transferRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const { metricsMiddleware } = require("./middleware/metrics.middleware");
const { metricsCollector } = require("./utils/metrics");
const transactionRoutes = require("./routes/transactionRoutes");
const { apiLimiter, loginLimiter } = require("./middleware/rateLimiter");
const validateRequest = require("./middleware/validation");
const {
  getPoolStats,
  checkDatabaseConnection
} = require("./utils/dbMonitor");

const app = express();
const cache = new NodeCache({
  stdTTL: 30
});

// Security headers
app.use(helmet());

// CORS configuration
app.use(cors(corsOptions));

// Assign request ID, establish AsyncLocalStorage context, and log completion
app.use(requestTracing);

// Collect HTTP request metrics
app.use(metricsMiddleware);

// Limit incoming JSON payload size
app.use(express.json({ limit: "10kb" }));

// Swagger documentation
app.use(
  "/api-docs",
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpec)
);

// Health check
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "FinPay Day07 API is running!"
  });
});


/**
 * @swagger
 * /health:
 *   get:
 *     summary: Check FinPay application health
 *     tags:
 *       - Monitoring
 *     responses:
 *       200:
 *         description: Application is responding
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 service:
 *                   type: string
 *                   example: FinPay API
 *                 status:
 *                   type: string
 *                   example: Healthy
 */
app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    service: "FinPay API",
    status: "Healthy",
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    memory: {
      heapUsed: process.memoryUsage().heapUsed,
      heapTotal: process.memoryUsage().heapTotal
    }
  });
});

app.get("/health/ready", async (req, res) => {
  try {
    const dbConnected = await checkDatabaseConnection();
    const cacheMetrics = transactionRoutes.redisCacheBreaker
      ? transactionRoutes.redisCacheBreaker.getMetrics()
      : null;

    if (!dbConnected) {
      return res.status(503).json({
        success: false,
        status: "Unavailable",
        dependencies: {
          database: "down",
          cacheCircuit: cacheMetrics ? cacheMetrics.state : "UNKNOWN"
        }
      });
    }

    const cacheDegraded = cacheMetrics && cacheMetrics.state === "OPEN";
    return res.status(200).json({
      success: true,
      status: cacheDegraded ? "Degraded" : "Ready",
      dependencies: {
        database: "up",
        cacheCircuit: cacheMetrics ? cacheMetrics.state : "UNKNOWN"
      }
    });
  } catch (error) {
    logger.error("Readiness check failed", {
      event: "readiness_check_failed",
      category: "db_connection_error",
      errorCode: error.code || null,
      errorMessage: error.message
    });

    return res.status(503).json({
      success: false,
      status: "Unavailable",
      dependencies: {
        database: "down"
      }
    });
  }
});

// Development metrics endpoint
if (process.env.NODE_ENV !== "production") {
  app.get("/metrics", (req, res) => {
    try {
      const snapshot = metricsCollector.getSnapshot();

      return res.status(200).json({
        success: true,
        service: "FinPay API",
        metrics: snapshot
      });

    } catch (error) {
      logger.error("Metrics collection failed", {
        event: "metrics_collection_failed",
        errorCode: error.code || null
      });

      return res.status(500).json({
        success: false,
        message: "Unable to collect metrics"
      });
    }
  });
}

// Apply general rate limiting to API routes
app.use("/api/", apiLimiter);



// User routes
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/auth", authRoutes);

// Transfer routes
app.use("/api/v1/transfers", transferRoutes);

// Notification routes
app.use("/api/v1/notifications", notificationRoutes);

// Transaction routes
app.use("/api/v1/transactions", transactionRoutes);


// Demo products endpoint with caching
app.get("/api/v1/demo-products", (req, res) => {
  // Check cache first
  const cachedData = cache.get("products");

  if (cachedData) {
    logger.debug("Serving demo products from cache");
    return res.json({
      source: "CACHE",
      data: cachedData
    });
  }

  logger.debug("Fetching demo products from database");

  // Simulated database data
  const products = [
    {
      id: 1,
      name: "Premium Account",
      price: 1000
    },
    {
      id: 2,
      name: "Basic Account",
      price: 500
    }
  ];

  // Store data for 30 seconds
  cache.set("products", products);

  res.json({
    source: "DATABASE",
    data: products
  });
});

// Demo validation endpoint
/**
 * @swagger
 * /api/v1/demo-validation:
 *   post:
 *     summary: Validate receiver email and transfer amount
 *     description: Demonstration endpoint for FinPay request validation.
 *     tags:
 *       - Validation
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - receiverEmail
 *               - amount
 *             properties:
 *               receiverEmail:
 *                 type: string
 *                 format: email
 *                 example: test@gmail.com
 *               amount:
 *                 type: number
 *                 exclusiveMinimum: 0
 *                 example: 500
 *     responses:
 *       200:
 *         description: Input validation successful
 *       422:
 *         description: Validation failed
 */
app.post(
  "/api/v1/demo-validation",
  [
    body("receiverEmail")
      .notEmpty()
      .withMessage("Receiver email is required")
      .isEmail()
      .withMessage("Enter a valid email"),

    body("amount")
      .notEmpty()
      .withMessage("Amount is required")
      .isFloat({ gt: 0 })
      .withMessage("Amount must be greater than zero")
  ],
  validateRequest,
  (req, res) => {
    const { receiverEmail, amount } = req.body;

    res.status(200).json({
      success: true,
      message: "Input validation successful",
      data: {
        receiverEmail,
        amount
      }
    });
  }
);

// Demo error endpoint
app.get("/api/v1/demo-error", (req, res, next) => {
  const error = new Error("Demo internal server error");
  error.statusCode = 500;
  next(error);
});

// Temporary demo logging endpoint
app.get("/api/v1/demo-log", (req, res) => {
  logger.info("Demo API was accessed");
  logger.warn("This is a sample warning");

  res.json({
    success: true,
    message: "Logging test successful"
  });
});

// Development database pool monitor
if (process.env.NODE_ENV !== "production") {
  app.get("/debug/db-pool", async (req, res) => {
    try {
      const connected = await checkDatabaseConnection();

      res.status(200).json({
        success: true,
        databaseConnected: connected,
        pool: getPoolStats()
      });

    } catch (error) {
      logger.error("Database monitor check failed", {
        event: "db_monitor_error",
        errorCode: error.code || null,
        errorMessage: error.message
      });

      res.status(503).json({
        success: false,
        databaseConnected: false,
        message: "Database connection check failed"
      });
    }
  });
}

// Unknown routes
app.use((req, res) => {
  logger.warn("Route not found", {
    event: "route_not_found",
    method: req.method,
    path: getSafeRequestPath(req)
  });
  res.status(404).json({
    success: false,
    message: "Route not found"
  });
});

// Error middleware must be last
const errorHandler = require("./middleware/errorHandler");

app.use(errorHandler);

module.exports = app;