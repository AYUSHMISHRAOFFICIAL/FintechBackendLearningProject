const { Pool } = require("pg");
const logger = require("../utils/logger");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,

  ssl: {
    rejectUnauthorized: false
  },

  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,

  // Node.js driver-side timeout
  query_timeout: 12000
});

pool.on("error", (err) => {
  logger.throttled(
    "error",
    `pg_pool_error:${err.code || err.message}`,
    "Unexpected PostgreSQL pool error",
    {
      event: "db_pool_error",
      errorCode: err.code || null,
      errorMessage: err.message
    },
    10000
  );
});

module.exports = pool;
