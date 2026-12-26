
require("dotenv").config();

const pool = require("./config/db");

async function runTests() {
    const client = await pool.connect();

    try {
        console.log("\nTEST 1: Begin transaction");

        await client.query("BEGIN");

        // Applies only to this transaction
        await client.query(
            "SET LOCAL statement_timeout = '10s'"
        );

        const config = await client.query(
            "SHOW statement_timeout"
        );

        console.log(
            "Statement timeout:",
            config.rows[0].statement_timeout
        );

        console.log("\nTEST 2: Execute slow query");

        const start = Date.now();

        try {
            await client.query("SELECT pg_sleep(15)");

            console.log("Unexpected: Query completed.");

        } catch (error) {
            console.log("Error code:", error.code);
            console.log("Error message:", error.message);
            console.log("Elapsed:", Date.now() - start, "ms");
        }

        console.log("\nTEST 3: Rollback");

        await client.query("ROLLBACK");

        console.log("Transaction rolled back.");

        console.log("\nTEST 4: Recovery");

        const recovery = await client.query(
            "SELECT 1 AS result"
        );

        console.log("Recovery:", recovery.rows[0]);

    } catch (error) {
        console.error("Test failed:", error);
        try {
            await client.query("ROLLBACK");
        } catch (_) { }
    } finally {
        client.release();
        await pool.end();
    }
}

runTests();
