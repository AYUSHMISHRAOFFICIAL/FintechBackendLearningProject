const pool = require("../config/db");
const { executeReadQueryWithRetry } = require("./dbResilience");

function getPoolStats() {
  return {
    totalConnections: pool.totalCount,
    idleConnections: pool.idleCount,
    waitingRequests: pool.waitingCount
  };
}

async function checkDatabaseConnection() {
  const result = await executeReadQueryWithRetry(
    () => pool.query("SELECT 1 AS connected"),
    {
      maxAttempts: 2,
      initialDelayMs: 50,
      maxDelayMs: 150,
      operationName: "db_health_check"
    }
  );

  return result.rows[0].connected === 1;
}

module.exports = {
  getPoolStats,
  checkDatabaseConnection
};
