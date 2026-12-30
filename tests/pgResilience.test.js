const request = require("supertest");
const crypto = require("crypto");

jest.mock("../config/db", () => ({
    connect: jest.fn(),
    query: jest.fn(),
    on: jest.fn(),
    totalCount: 3,
    idleCount: 2,
    waitingCount: 0
}));

jest.mock("../config/redisClient", () => ({
    eval: jest.fn().mockResolvedValue([1, 60]),
    get: jest.fn().mockResolvedValue(null),
    setex: jest.fn().mockResolvedValue("OK"),
    incr: jest.fn().mockResolvedValue(1),
    quit: jest.fn().mockResolvedValue("OK")
}));

jest.mock("../jobs/notification.queue", () => ({
    add: jest.fn().mockResolvedValue({ id: "mock-job-1" })
}));

const pool = require("../config/db");
const app = require("../app");
const { getPoolStats, checkDatabaseConnection } = require("../utils/dbMonitor");
const {
    PG_ERROR_CODES,
    classifyDatabaseError,
    applyLocalStatementTimeout,
    executeReadQueryWithRetry
} = require("../utils/dbResilience");

const TEST_SECRET = "finpay_test_secret_123";

function createToken(payload) {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = crypto
        .createHmac("sha256", TEST_SECRET)
        .update(`${header}.${body}`)
        .digest("base64url");
    return `${header}.${body}.${sig}`;
}

describe("Day 25 - PostgreSQL Resilience", () => {
    let token;

    beforeEach(() => {
        process.env.JWT_SECRET = TEST_SECRET;
        token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });
        pool.connect.mockReset();
        pool.query.mockReset();
    });

    test("1. Normal query succeeds and pool stats are reported", async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ connected: 1 }] });

        const connected = await checkDatabaseConnection();
        const stats = getPoolStats();

        expect(connected).toBe(true);
        expect(stats).toEqual({
            totalConnections: 3,
            idleConnections: 2,
            waitingRequests: 0
        });
    });

    test("2. Transaction-scoped statement_timeout is applied inside transfer transaction", async () => {
        const client = {
            query: jest.fn().mockResolvedValue({ rows: [] }),
            release: jest.fn()
        };

        await applyLocalStatementTimeout(client, 8000);
        expect(client.query).toHaveBeenCalledWith("SET LOCAL statement_timeout = '8000ms'");
    });

    test("3, 5, 6, 7. Slow query cancellation (57014) rolls back, releases client, and subsequent queries succeed", async () => {
        const timeoutError = Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: PG_ERROR_CODES.STATEMENT_TIMEOUT }
        );

        const slowClient = {
            query: jest.fn(async (sql) => {
                if (sql.includes("FROM accounts")) {
                    throw timeoutError;
                }
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 1 }] };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        const healthyClient = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 2 }] };
                }
                if (sql.includes("FROM accounts") && sql.includes("FOR UPDATE")) {
                    return {
                        rows: [
                            { id: 1, user_id: 1, balance: "500.00" },
                            { id: 2, user_id: 2, balance: "100.00" }
                        ]
                    };
                }
                if (sql.includes("balance >=")) {
                    return { rows: [{ sufficient: true }] };
                }
                if (sql.includes("INSERT INTO transactions")) {
                    return {
                        rows: [{
                            id: 55,
                            sender_account_id: 1,
                            receiver_account_id: 2,
                            amount: "25.00",
                            status: "SUCCESS"
                        }]
                    };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect
            .mockResolvedValueOnce(slowClient)
            .mockResolvedValueOnce(healthyClient);

        // First request hits statement timeout
        const failedRes = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "pg-timeout-1")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "25.00"
            });

        expect(failedRes.statusCode).toBe(504);
        expect(failedRes.body).toEqual({
            success: false,
            message: "Transfer failed"
        });
        expect(slowClient.query).toHaveBeenCalledWith("BEGIN");
        expect(slowClient.query).toHaveBeenCalledWith("SET LOCAL statement_timeout = '8000ms'");
        expect(slowClient.query).toHaveBeenCalledWith("ROLLBACK");
        expect(slowClient.release).toHaveBeenCalledTimes(1);
        expect(slowClient.release).toHaveBeenCalledWith();

        // Subsequent request succeeds cleanly on pooled connection
        const recoveredRes = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "pg-recover-2")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "25.00"
            });

        expect(recoveredRes.statusCode).toBe(201);
        expect(recoveredRes.body.success).toBe(true);
        expect(healthyClient.release).toHaveBeenCalledTimes(1);
    });

    test("4. PostgreSQL error codes are accurately classified", () => {
        expect(classifyDatabaseError({ code: "57014", message: "canceling statement" }))
            .toMatchObject({ category: "db_statement_timeout", isTimeout: true, isTransient: false, statusCode: 504 });

        expect(classifyDatabaseError({ message: "Query read timeout" }))
            .toMatchObject({ category: "db_driver_timeout", isTimeout: true, statusCode: 504 });

        expect(classifyDatabaseError({ code: "53300", message: "too many connections" }))
            .toMatchObject({ category: "db_connection_error", isTransient: true, statusCode: 503 });

        expect(classifyDatabaseError({ code: "40001", message: "could not serialize access" }))
            .toMatchObject({ category: "db_concurrency_conflict", isTransient: true, statusCode: 503 });

        expect(classifyDatabaseError({ code: "23505", message: "duplicate key" }))
            .toMatchObject({ category: "db_unique_violation", isTransient: false, statusCode: 409 });

        expect(classifyDatabaseError({ code: "08007", message: "transaction resolution unknown" }))
            .toMatchObject({ category: "db_error", isTransient: false, statusCode: 500 });
    });

    test("5b. Failed rollback destroys broken client instead of returning it to pool", async () => {
        const queryError = Object.assign(new Error("Query read timeout"), {});
        const rollbackError = new Error("Connection terminated unexpectedly");

        const brokenClient = {
            query: jest.fn(async (sql) => {
                if (sql === "ROLLBACK") {
                    throw rollbackError;
                }
                if (sql.includes("FROM accounts")) {
                    throw queryError;
                }
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 1 }] };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValueOnce(brokenClient);

        const res = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "pg-broken-rollback")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "10.00"
            });

        expect(res.statusCode).toBe(504);
        expect(brokenClient.release).toHaveBeenCalledTimes(1);
        expect(brokenClient.release).toHaveBeenCalledWith(rollbackError);
    });

    test("7b. Read-only query retries transient DB connection failure, never retries 57014", async () => {
        const transientErr = Object.assign(new Error("connection failure"), { code: "08006" });
        const readFn = jest.fn()
            .mockRejectedValueOnce(transientErr)
            .mockResolvedValueOnce({ rows: [{ id: 1 }] });

        const res = await executeReadQueryWithRetry(readFn, {
            delayFn: async () => {}
        });
        expect(res.rows).toEqual([{ id: 1 }]);
        expect(readFn).toHaveBeenCalledTimes(2);

        const timeoutFn = jest.fn().mockRejectedValue(
            Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" })
        );
        await expect(
            executeReadQueryWithRetry(timeoutFn, { delayFn: async () => {} })
        ).rejects.toThrow("canceling statement");
        expect(timeoutFn).toHaveBeenCalledTimes(1);
    });
});
