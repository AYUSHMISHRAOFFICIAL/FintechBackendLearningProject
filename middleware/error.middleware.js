function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  console.error("API Error:", err);

  // Invalid JSON
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON request body"
    });
  }

  // Duplicate email in PostgreSQL
  if (err.code === "23505") {
    return res.status(409).json({
      success: false,
      message: "Email already exists"
    });
  }

  const statusCode = err.statusCode || 500;

  res.status(statusCode).json({
    success: false,
    message: statusCode >= 500
      ? "Internal server error"
      : err.message
  });
}

module.exports = errorHandler;