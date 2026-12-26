
require("dotenv").config();

const pool = require("./config/db");

async function run() {
    try {
        console.log("TEST 1: Database connectivity");

        const result = await pool.query(
            "SELECT NOW() AS current_time"
        );

        console.log("Database:", result.rows[0]);

        console.log("\nTEST 2: Pool statistics");

        console.log({
            totalConnections: pool.totalCount,
            idleConnections: pool.idleCount,
            waitingRequests: pool.waitingCount
        });

        console.log("\nTEST 3: Multiple concurrent queries");

        const queries = Array.from(
            { length: 10 },
            () => pool.query("SELECT 1 AS result")
        );

        const results = await Promise.all(queries);

        console.log("Successful queries:", results.length);

        console.log("\nFINAL POOL STATE");

        console.log({
            totalConnections: pool.totalCount,
            idleConnections: pool.idleCount,
            waitingRequests: pool.waitingCount
        });

    } catch (error) {
        console.error("TEST FAILED:", error.message);
    } finally {
        await pool.end();
    }
}

run();

