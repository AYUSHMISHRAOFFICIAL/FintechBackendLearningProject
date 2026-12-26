const express = require("express");
const assert = require("assert");

// Track what happens during the test
const events = [];
const redisCalls = [];

let rollbackCalled = false;
let clientReleased = false;

// Helper: inject mocked modules before importing the route
function mockModule(relativePath, exports) {
    const modulePath = require.resolve(relativePath);

    require.cache[modulePath] = {
        id: modulePath,
        filename: modulePath,
        loaded: true,
        exports
    };
}

// 1. Mock PostgreSQL
const mockClient = {
    async query(sql, params) {
        const normalized = sql.trim().toUpperCase();

        events.push(`DB: ${normalized.split(/\s+/)[0]}`);

        if (normalized === "BEGIN") {
            return { rows: [] };
        }

        if (normalized === "COMMIT") {
            events.push("DB: COMMIT_COMPLETED");
            return { rows: [] };
        }

        if (normalized === "ROLLBACK") {
            rollbackCalled = true;
            return { rows: [] };
        }

        if (normalized.startsWith("INSERT INTO IDEMPOTENCY_RECORDS")) {
            return { rows: [{ id: 101 }] };
        }

        if (normalized.startsWith("SELECT ID, USER_ID, BALANCE")) {
            return {
                rows: [
                    { id: 5, user_id: 12, balance: "5000.00" },
                    { id: 1, user_id: 1, balance: "2000.00" }
                ]
            };
        }

        if (normalized.startsWith("SELECT BALANCE >=")) {
            return {
                rows: [{ sufficient: true }]
            };
        }

        if (normalized.startsWith("INSERT INTO TRANSACTIONS")) {
            return {
                rows: [{
                    id: 999,
                    sender_account_id: 5,
                    receiver_account_id: 1,
                    amount: "10.00",
                    status: "SUCCESS"
                }]
            };
        }

        return { rows: [] };
    },

    release() {
        clientReleased = true;
        events.push("DB: CLIENT_RELEASED");
    }
};

const mockPool = {
    async connect() {
        events.push("DB: CONNECT");
        return mockClient;
    }
};

mockModule("./config/db", mockPool);

// 2. Mock Redis: both invalidation operations fail
const mockRedis = {
    async incr(key) {
        redisCalls.push(key);
        events.push("REDIS: INCR_FAILED");

        throw new Error("Simulated Redis connection failure");
    }
};

mockModule("./config/redisClient", mockRedis);

// 3. Mock authentication
mockModule("./middleware/auth.middleware", {
    authenticateToken: (req, res, next) => {
        req.user = { id: 12 };
        next();
    }
});

// 4. Mock transfer rate limiter
mockModule("./middleware/rateLimiter", {
    transferLimiter: (req, res, next) => next()
});

// 5. Import your actual transfer route
const transferRouter = require("./routes/transferRoutes");

const app = express();
app.use(express.json());
app.use("/api/v1/transfers", transferRouter);

// 6. Run the test
async function runTests() {
    const server = app.listen(0);

    try {
        const address = server.address();

        const response = await fetch(
            `http://127.0.0.1:${address.port}/api/v1/transfers`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Idempotency-Key": "test-cache-failure-001"
                },
                body: JSON.stringify({
                    sender_account_id: 5,
                    receiver_account_id: 1,
                    amount: "10.00"
                })
            }
        );

        const body = await response.json();

        console.log("\nTEST 1: PostgreSQL transaction");
        console.log("COMMIT completed:",
            events.includes("DB: COMMIT_COMPLETED"));
        console.log("ROLLBACK called:", rollbackCalled);

        console.log("\nTEST 2: Redis cache invalidation");
        console.log("Redis calls:", redisCalls.length);
        console.log("Redis errors simulated:", redisCalls.length);

        console.log("\nTEST 3: API response");
        console.log("HTTP status:", response.status);
        console.log("Response:", body);

        console.log("\nTEST 4: Database connection cleanup");
        console.log("Client released:", clientReleased);

        console.log("\nEVENT ORDER:");
        events.forEach((event, index) => {
            console.log(`${index + 1}. ${event}`);
        });

        // Assertions
        assert.strictEqual(response.status, 201);
        assert.strictEqual(body.success, true);

        assert.strictEqual(
            body.message,
            "Transfer successful"
        );

        assert.strictEqual(
            events.includes("DB: COMMIT_COMPLETED"),
            true
        );

        assert.strictEqual(rollbackCalled, false);
        assert.strictEqual(redisCalls.length, 2);
        assert.strictEqual(clientReleased, true);

        const commitIndex = events.indexOf("DB: COMMIT_COMPLETED");
        const redisIndex = events.indexOf("REDIS: INCR_FAILED");

        assert.ok(commitIndex !== -1);
        assert.ok(redisIndex > commitIndex);

        console.log("\nALL ASSERTIONS PASSED!");

    } catch (error) {
        console.error("\nTEST FAILED:", error);
        process.exitCode = 1;

    } finally {
        await new Promise((resolve, reject) => {
            server.close(error => {
                if (error) reject(error);
                else resolve();
            });
        });
    }
}

runTests();
