const logger = require("../utils/logger");
const { classifyDatabaseError } = require("../utils/dbResilience");
const { getRequestId } = require("../utils/requestContext");
const { getSafeRequestPath } = require("./requestTracing.middleware");

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  const requestId = req.id || getRequestId();
  const safePath = getSafeRequestPath(req);

  // Invalid JSON
  if (err.type === "entity.parse.failed") {
    logger.warn("Invalid JSON request body", {
      event: "request_parse_error",
      category: "validation_error",
      requestId,
      method: req.method,
      path: safePath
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
      requestId,
      method: req.method,
      path: safePath,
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

  logger.error(`${req.method} ${safePath} | ${statusCode} | ${err.message}`, {
    event: "request_error",
    category,
    requestId,
    method: req.method,
    path: safePath,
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
