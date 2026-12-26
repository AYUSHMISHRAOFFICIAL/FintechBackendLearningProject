require("dotenv").config();

const pool = require("../config/db");

async function runTest() {
  const clients = [];

  try {
    console.log("Initial pool:", {
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount
    });

    // Intentionally acquire all 10 connections.
    for (let i = 0; i < 10; i++) {
      const client = await pool.connect();
      clients.push(client);

      console.log(`Connection ${i + 1} acquired`);
    }

    console.log("\nPool exhausted:", {
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount
    });

    // This request must wait because all connections are occupied.
    const waitingQuery = pool.query("SELECT NOW()");

    console.log("\nAn additional query is waiting...");

    // Release one connection after a short delay.
    await new Promise(resolve => setTimeout(resolve, 2000));

    clients[0].release();
    clients.shift();

    await waitingQuery;

    console.log("\nWaiting query completed!");

  } catch (error) {
    console.error(error);

  } finally {
    // Release every remaining client.
    clients.forEach(client => client.release());

    console.log("\nFinal pool state:", {
      total: pool.totalCount,
      idle: pool.idleCount,
      waiting: pool.waitingCount
    });

    await pool.end();
  }
}

runTest();
