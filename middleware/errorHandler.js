const logger = require("../utils/logger");
const { classifyDatabaseError } = require("../utils/dbResilience");

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  // Invalid JSON
  if (err.type === "entity.parse.failed") {
    logger.warn("Invalid JSON request body", {
      event: "request_parse_error",
      category: "validation_error",
      method: req.method,
      path: req.originalUrl
    });

    return res.status(400).json({
      success: false,
      message: "Invalid JSON request body"
    });
  }

  // Duplicate unique record in PostgreSQL
  if (err.code === "23505") {
    logger.warn("PostgreSQL unique constraint conflict", {
      event: "db_conflict",
      category: "db_unique_violation",
      method: req.method,
      path: req.originalUrl,
      errorCode: err.code
    });

    return res.status(409).json({
      success: false,
      message: "Resource already exists"
    });
  }

  const dbClassification = classifyDatabaseError(err);
  const statusCode =
    err.statusCode ||
    (dbClassification.statusCode >= 500 ? dbClassification.statusCode : 500);

  const category = err.statusCode
    ? "application_error"
    : dbClassification.category;

  logger.error(`${req.method} ${req.originalUrl} | ${statusCode} | ${err.message}`, {
    event: "request_error",
    category,
    statusCode,
    errorCode: err.code || null
  });

  res.status(statusCode).json({
    success: false,
    message: statusCode >= 500
      ? "Internal Server Error"
      : err.message
  });
};

module.exports = errorHandler;
