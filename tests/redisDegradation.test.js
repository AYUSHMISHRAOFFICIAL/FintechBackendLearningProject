const request = require("supertest");
const crypto = require("crypto");

jest.mock("../config/db", () => ({
    connect: jest.fn(),
    query: jest.fn(),
    on: jest.fn(),
    totalCount: 2,
    idleCount: 2,
    waitingCount: 0
}));

jest.mock("../config/redisClient", () => ({
    eval: jest.fn(),
    get: jest.fn(),
    setex: jest.fn(),
    incr: jest.fn(),
    quit: jest.fn().mockResolvedValue("OK")
}));

jest.mock("../jobs/notification.queue", () => ({
    add: jest.fn().mockResolvedValue({ id: "mock-job-1" })
}));

const pool = require("../config/db");
const redis = require("../config/redisClient");
const app = require("../app");
const transactionRoutes = require("../routes/transactionRoutes");
const logger = require("../utils/logger");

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

describe("Day 25 - Redis Graceful Degradation, Rate Limiting & Regressions", () => {
    let token;

    beforeEach(() => {
        process.env.JWT_SECRET = TEST_SECRET;
        token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });
        pool.connect.mockReset();
        pool.query.mockReset();
        redis.eval.mockReset();
        redis.get.mockReset();
        redis.setex.mockReset();
        redis.incr.mockReset();

        // Default healthy rate limiter
        redis.eval.mockResolvedValue([1, 60]);
        transactionRoutes.redisCacheBreaker.reset();
    });

    test("1 & 2. Normal Redis cache MISS populates cache, followed by cache HIT", async () => {
        const txRows = [
            {
                id: 10,
                amount: "50.00",
                status: "SUCCESS",
                sender_account_id: 1,
                receiver_account_id: 2,
                sender_user_id: 1,
                receiver_user_id: 2
            }
        ];

        // Request 1: Cache MISS -> queries DB and calls setex
        pool.query
            .mockResolvedValueOnce({ rows: [{ id: 1 }] }) // ownership check
            .mockResolvedValueOnce({ rows: txRows }); // transactions query

        redis.get
            .mockResolvedValueOnce("3") // version
            .mockResolvedValueOnce(null); // cache miss
        redis.setex.mockResolvedValueOnce("OK");

        const missRes = await request(app)
            .get("/api/v1/transactions/1?page=1&limit=10")
            .set("Authorization", `Bearer ${token}`);

        expect(missRes.statusCode).toBe(200);
        expect(missRes.headers["x-cache"]).toBe("MISS");
        expect(missRes.body.transactions).toEqual(txRows);
        expect(redis.setex).toHaveBeenCalledTimes(1);

        // Request 2: Cache HIT -> verifies ownership in DB, skips transactions SELECT
        pool.query.mockResolvedValueOnce({ rows: [{ id: 1 }] });
        redis.get
            .mockResolvedValueOnce("3")
            .mockResolvedValueOnce(JSON.stringify(missRes.body));

        const hitRes = await request(app)
            .get("/api/v1/transactions/1?page=1&limit=10")
            .set("Authorization", `Bearer ${token}`);

        expect(hitRes.statusCode).toBe(200);
        expect(hitRes.headers["x-cache"]).toBe("HIT");
        expect(hitRes.body.transactions).toEqual(txRows);
        expect(pool.query).toHaveBeenCalledTimes(3); // 2 on miss + 1 ownership check on hit
    });

    test("3 & 4. Redis failure during optional cache falls back to PostgreSQL and trips circuit breaker", async () => {
        const txRows = [{ id: 11, amount: "75.00", status: "SUCCESS", sender_account_id: 1, receiver_account_id: 2 }];

        redis.get.mockRejectedValue(new Error("ECONNREFUSED"));

        // 3 consecutive cache failures open the circuit breaker (failureThreshold = 3)
        for (let i = 0; i < 3; i++) {
            pool.query
                .mockResolvedValueOnce({ rows: [{ id: 1 }] })
                .mockResolvedValueOnce({ rows: txRows });

            const res = await request(app)
                .get("/api/v1/transactions/1")
                .set("Authorization", `Bearer ${token}`);

            expect(res.statusCode).toBe(200);
            expect(res.headers["x-cache"]).toBe("BYPASS");
            expect(res.body.transactions).toEqual(txRows);
        }

        expect(transactionRoutes.redisCacheBreaker.getState()).toBe("OPEN");

        // 4th request immediately bypasses Redis without calling redis.get
        redis.get.mockClear();
        pool.query
            .mockResolvedValueOnce({ rows: [{ id: 1 }] })
            .mockResolvedValueOnce({ rows: txRows });

        const bypassRes = await request(app)
            .get("/api/v1/transactions/1")
            .set("Authorization", `Bearer ${token}`);

        expect(bypassRes.statusCode).toBe(200);
        expect(bypassRes.headers["x-cache"]).toBe("BYPASS");
        expect(redis.get).not.toHaveBeenCalled();
    });

    test("5. Rate limiter fails closed with 503 when Redis is unavailable", async () => {
        redis.eval.mockRejectedValue(new Error("Redis connection refused"));

        const apiRes = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(apiRes.statusCode).toBe(503);
        expect(apiRes.body).toEqual({
            success: false,
            message: "Rate limiting service temporarily unavailable"
        });
        expect(pool.connect).not.toHaveBeenCalled();

        const loginRes = await request(app)
            .post("/api/v1/auth/login")
            .send({ email: "user@example.com", password: "password123" });

        expect(loginRes.statusCode).toBe(503);
        expect(loginRes.body.message).toBe("Rate limiting service temporarily unavailable");
    });

    test("5b. Login and general API rate limiters enforce 429 limits when threshold exceeded", async () => {
        // Exceed login limiter (maxRequests = 5) on 2nd eval after apiLimiter passes (1st eval)
        redis.eval
            .mockResolvedValueOnce([1, 900]) // apiLimiter
            .mockResolvedValueOnce([6, 45]); // loginLimiter (>5)

        const loginLimitRes = await request(app)
            .post("/api/v1/auth/login")
            .send({ email: "user@example.com", password: "password123" });

        expect(loginLimitRes.statusCode).toBe(429);
        expect(loginLimitRes.body.retryAfter).toBe(45);

        // Exceed general API limiter (maxRequests = 100)
        redis.eval.mockResolvedValueOnce([101, 600]);

        const apiLimitRes = await request(app)
            .get("/api/v1/transactions/1")
            .set("Authorization", `Bearer ${token}`);

        expect(apiLimitRes.statusCode).toBe(429);
        expect(apiLimitRes.headers["x-ratelimit-remaining"]).toBe("0");
    });

    test("6. Post-commit cache invalidation failure never misrepresents committed transfer", async () => {
        const transaction = {
            id: 202,
            sender_account_id: 1,
            receiver_account_id: 2,
            amount: "40.00",
            status: "SUCCESS"
        };

        const client = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 1 }] };
                }
                if (sql.includes("FROM accounts") && sql.includes("FOR UPDATE")) {
                    return {
                        rows: [
                            { id: 1, user_id: 1, balance: "500.00" },
                            { id: 2, user_id: 2, balance: "200.00" }
                        ]
                    };
                }
                if (sql.includes("balance >=")) {
                    return { rows: [{ sufficient: true }] };
                }
                if (sql.includes("INSERT INTO transactions")) {
                    return { rows: [transaction] };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValueOnce(client);
        redis.incr.mockRejectedValue(new Error("Redis timeout during invalidation"));

        const res = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "cache-inv-fail-1")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "40.00"
            });

        expect(res.statusCode).toBe(201);
        expect(res.body).toEqual({
            success: true,
            message: "Transfer successful",
            transaction
        });
        expect(client.query).toHaveBeenCalledWith("COMMIT");
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test("7. Transfer idempotency replay and payload conflict protection remain intact", async () => {
        const cachedResponse = {
            success: true,
            message: "Transfer successful",
            transaction: { id: 99, amount: "10.00", status: "SUCCESS" }
        };

        const payload = {
            sender_account_id: 1,
            receiver_account_id: 2,
            amount: "10.00"
        };
        const expectedHash = crypto
            .createHash("sha256")
            .update(JSON.stringify(payload))
            .digest("hex");

        // Replay with identical payload
        const replayClient = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [] }; // key already exists
                }
                if (sql.includes("FROM idempotency_records")) {
                    return {
                        rows: [{
                            request_hash: expectedHash,
                            response_status: 201,
                            response_body: cachedResponse
                        }]
                    };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValueOnce(replayClient);

        const replayRes = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "idem-key-1")
            .send(payload);

        expect(replayRes.statusCode).toBe(201);
        expect(replayRes.body).toEqual(cachedResponse);
        expect(replayClient.query).toHaveBeenCalledWith("COMMIT");
        expect(replayClient.release).toHaveBeenCalledTimes(1);

        // Conflict with different payload
        const conflictClient = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [] };
                }
                if (sql.includes("FROM idempotency_records")) {
                    return {
                        rows: [{
                            request_hash: "different_hash",
                            response_status: 201,
                            response_body: cachedResponse
                        }]
                    };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValueOnce(conflictClient);

        const conflictRes = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "idem-key-1")
            .send({ ...payload, amount: "20.00" });

        expect(conflictRes.statusCode).toBe(409);
        expect(conflictClient.query).toHaveBeenCalledWith("ROLLBACK");
        expect(conflictClient.release).toHaveBeenCalledTimes(1);
    });

    test("8. Logger redacts sensitive secrets and throttles duplicate errors", () => {
        const sanitized = logger.sanitizeLogMeta({
            password: "super-secret-password",
            token: "eyJ.abc.def",
            database_url: "postgres://user:pass@host/db",
            note: "Bearer abc.def.ghi rediss://:secret@upstash.io:6379"
        });

        expect(sanitized.password).toBe("[REDACTED]");
        expect(sanitized.token).toBe("[REDACTED]");
        expect(sanitized.database_url).toBe("[REDACTED]");
        expect(sanitized.note).toBe("Bearer [REDACTED] rediss://[REDACTED]");

        const first = logger.throttled("warn", "test_dedup_key", "Duplicate error", {}, 60000);
        const second = logger.throttled("warn", "test_dedup_key", "Duplicate error", {}, 60000);

        expect(first).toBe(true);
        expect(second).toBe(false);
    });

    test("9. Controlled local fault injection fails only tx-cache ops, keeps rate limiter working, opens breaker, and falls back to PostgreSQL", async () => {
        const originalFaultFlag = process.env.FINPAY_INJECT_TX_CACHE_FAULT;
        const originalNodeEnv = process.env.NODE_ENV;
        const txRows = [
            {
                id: 303,
                amount: "25.00",
                status: "SUCCESS",
                sender_account_id: 1,
                receiver_account_id: 2
            }
        ];

        process.env.NODE_ENV = "development";
        process.env.FINPAY_INJECT_TX_CACHE_FAULT = "true";

        try {
            // 3 requests trip failureThreshold=3; 4th executes while breaker is OPEN
            for (let i = 0; i < 4; i++) {
                pool.query
                    .mockResolvedValueOnce({ rows: [{ id: 1 }] })
                    .mockResolvedValueOnce({ rows: txRows });

                const res = await request(app)
                    .get("/api/v1/transactions/1?page=1&limit=10")
                    .set("Authorization", `Bearer ${token}`);

                expect(res.statusCode).toBe(200);
                expect(res.headers["x-cache"]).toBe("BYPASS");
                expect(res.headers["x-ratelimit-limit"]).toBe("100");
                expect(res.body.transactions).toEqual(txRows);
            }

            // Rate limiter eval still ran on every request; real Redis cache was never touched
            expect(redis.eval).toHaveBeenCalledTimes(4);
            expect(redis.get).not.toHaveBeenCalled();
            expect(redis.setex).not.toHaveBeenCalled();
            expect(transactionRoutes.redisCacheBreaker.getState()).toBe("OPEN");
        } finally {
            if (originalFaultFlag === undefined) {
                delete process.env.FINPAY_INJECT_TX_CACHE_FAULT;
            } else {
                process.env.FINPAY_INJECT_TX_CACHE_FAULT = originalFaultFlag;
            }

            if (originalNodeEnv === undefined) {
                delete process.env.NODE_ENV;
            } else {
                process.env.NODE_ENV = originalNodeEnv;
            }
        }
    });

    test("10. Fault injection refuses to activate when NODE_ENV is production", async () => {
        const originalFaultFlag = process.env.FINPAY_INJECT_TX_CACHE_FAULT;
        const originalNodeEnv = process.env.NODE_ENV;
        const txRows = [
            {
                id: 304,
                amount: "15.00",
                status: "SUCCESS",
                sender_account_id: 1,
                receiver_account_id: 2
            }
        ];

        process.env.NODE_ENV = "production";
        process.env.FINPAY_INJECT_TX_CACHE_FAULT = "true";

        try {
            pool.query
                .mockResolvedValueOnce({ rows: [{ id: 1 }] })
                .mockResolvedValueOnce({ rows: txRows });
            redis.get
                .mockResolvedValueOnce("1")
                .mockResolvedValueOnce(null);
            redis.setex.mockResolvedValueOnce("OK");

            const res = await request(app)
                .get("/api/v1/transactions/1?page=1&limit=10")
                .set("Authorization", `Bearer ${token}`);

            expect(res.statusCode).toBe(200);
            expect(res.headers["x-cache"]).toBe("MISS");
            expect(redis.get).toHaveBeenCalledTimes(2);
            expect(redis.setex).toHaveBeenCalledTimes(1);
            expect(transactionRoutes.redisCacheBreaker.getState()).toBe("CLOSED");
        } finally {
            if (originalFaultFlag === undefined) {
                delete process.env.FINPAY_INJECT_TX_CACHE_FAULT;
            } else {
                process.env.FINPAY_INJECT_TX_CACHE_FAULT = originalFaultFlag;
            }

            if (originalNodeEnv === undefined) {
                delete process.env.NODE_ENV;
            } else {
                process.env.NODE_ENV = originalNodeEnv;
            }
        }
    });
});
