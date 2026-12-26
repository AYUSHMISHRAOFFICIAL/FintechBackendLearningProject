require("dotenv").config();

const pool = require("../config/db");

async function runTest() {
  try {
    console.log("Starting 20 concurrent database queries...\n");

    const queries = Array.from({ length: 20 }, (_, i) =>
      pool.query(
        "SELECT pg_sleep(2), $1 AS request_id",
        [i + 1]
      )
    );

    const results = await Promise.all(queries);

    console.log("Successful queries:", results.length);

    console.log("\nPool statistics:");
    console.log({
      totalConnections: pool.totalCount,
      idleConnections: pool.idleCount,
      waitingRequests: pool.waitingCount
    });

  } catch (error) {
    console.error("Test failed:", error.message);
  } finally {
    await pool.end();
  }
}

runTest();
