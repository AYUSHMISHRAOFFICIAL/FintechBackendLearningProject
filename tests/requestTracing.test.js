const crypto = require("crypto");
const EventEmitter = require("events");
const request = require("supertest");

jest.mock("../config/db", () => ({
    connect: jest.fn(),
    query: jest.fn(),
    on: jest.fn(),
    totalCount: 2,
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
const redis = require("../config/redisClient");
const app = require("../app");
const logger = require("../utils/logger");
const {
    runWithRequestContext,
    getRequestId
} = require("../utils/requestContext");
const {
    createRequestTracingMiddleware
} = require("../middleware/requestTracing.middleware");
const { processNotificationJob } = require("../jobs/notification.worker");

const TEST_SECRET = "finpay_test_secret_123";
const UUID_V4_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createToken(payload) {
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = crypto
        .createHmac("sha256", TEST_SECRET)
        .update(`${header}.${body}`)
        .digest("base64url");
    return `${header}.${body}.${sig}`;
}

describe("Day 27 - Backend Observability & Request Tracing", () => {
    let token;

    beforeEach(() => {
        process.env.JWT_SECRET = TEST_SECRET;
        token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });
        pool.connect.mockReset();
        pool.query.mockReset();
        redis.eval.mockResolvedValue([1, 60]);
        redis.get.mockResolvedValue(null);
        redis.setex.mockResolvedValue("OK");
        redis.incr.mockResolvedValue(1);
    });

    test("1. Assigns unique X-Request-Id for separate requests", async () => {
        const res1 = await request(app).get("/health");
        const res2 = await request(app).get("/health");

        expect(res1.statusCode).toBe(200);
        expect(res2.statusCode).toBe(200);
        expect(res1.headers["x-request-id"]).toMatch(UUID_V4_REGEX);
        expect(res2.headers["x-request-id"]).toMatch(UUID_V4_REGEX);
        expect(res1.headers["x-request-id"]).not.toBe(res2.headers["x-request-id"]);
    });

    test("2. Propagates valid inbound X-Request-Id when within allowlist", async () => {
        const res = await request(app)
            .get("/health")
            .set("X-Request-Id", "req-abc_123.test");

        expect(res.statusCode).toBe(200);
        expect(res.headers["x-request-id"]).toBe("req-abc_123.test");
    });

    test("3. Rejects invalid or oversized inbound X-Request-Id and generates fresh UUID", async () => {
        const invalidIds = [
            "bad id with spaces",
            "bad/slash/id",
            "<script>alert(1)</script>",
            "a".repeat(65),
            ""
        ];

        for (const badId of invalidIds) {
            const res = await request(app)
                .get("/health")
                .set("X-Request-Id", badId);

            expect(res.statusCode).toBe(200);
            expect(res.headers["x-request-id"]).toMatch(UUID_V4_REGEX);
            expect(res.headers["x-request-id"]).not.toBe(badId);
        }

        // Untrusted proxy mode ignores even allowlisted inbound headers
        const untrustedMiddleware = createRequestTracingMiddleware({
            trustInboundHeader: false
        });
        const req = { method: "GET", path: "/health", get: () => "valid-client-id" };
        const res = new EventEmitter();
        res.setHeader = jest.fn();
        res.statusCode = 200;

        untrustedMiddleware(req, res, () => {});
        expect(req.id).toMatch(UUID_V4_REGEX);
        expect(req.id).not.toBe("valid-client-id");
    });

    test("4. AsyncLocalStorage preserves isolation across concurrent asynchronous requests", async () => {
        const results = await Promise.all([
            runWithRequestContext({ requestId: "req-concurrent-A" }, async () => {
                await new Promise((resolve) => setTimeout(resolve, 25));
                return getRequestId();
            }),
            runWithRequestContext({ requestId: "req-concurrent-B" }, async () => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                return getRequestId();
            })
        ]);

        expect(results).toEqual(["req-concurrent-A", "req-concurrent-B"]);
        expect(getRequestId()).toBeNull();
    });

    test("5 & 6. Logs HTTP completion exactly once for core API routes, rate-limit rejections, and 404s", async () => {
        const httpSpy = jest.spyOn(logger, "http").mockImplementation(() => {});
        const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => {});
        const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => {});

        const findCompletionLogs = (reqId) => [
            ...httpSpy.mock.calls,
            ...warnSpy.mock.calls,
            ...errorSpy.mock.calls
        ].filter(
            ([msg, meta]) =>
                msg === "HTTP request completed" &&
                meta?.requestId === reqId
        );

        try {
            // Core API route: GET /api/v1/transactions/:accountId
            pool.query
                .mockResolvedValueOnce({ rows: [{ id: 1 }] })
                .mockResolvedValueOnce({ rows: [] });

            const txRes = await request(app)
                .get("/api/v1/transactions/1?page=1&limit=10")
                .set("Authorization", `Bearer ${token}`)
                .set("X-Request-Id", "trace-tx-001");

            expect(txRes.statusCode).toBe(200);
            expect(txRes.headers["x-request-id"]).toBe("trace-tx-001");

            const txCompletions = findCompletionLogs("trace-tx-001");
            expect(txCompletions).toHaveLength(1);
            expect(txCompletions[0][1]).toMatchObject({
                event: "http_request_completed",
                requestId: "trace-tx-001",
                method: "GET",
                path: "/api/v1/transactions/:accountId",
                statusCode: 200
            });
            expect(typeof txCompletions[0][1].durationMs).toBe("number");

            // Rate limiter 503 rejection still logs completion once (at error level since status >= 500)
            redis.eval.mockRejectedValueOnce(new Error("Redis unavailable"));
            const rlRes = await request(app)
                .get("/api/v1/users")
                .set("X-Request-Id", "trace-rl-503");

            expect(rlRes.statusCode).toBe(503);
            expect(rlRes.headers["x-request-id"]).toBe("trace-rl-503");
            const rlCompletions = findCompletionLogs("trace-rl-503");
            expect(rlCompletions).toHaveLength(1);
            expect(rlCompletions[0][1]).toMatchObject({
                statusCode: 503,
                path: "/api/v1/users"
            });

            // 404 route logs completion once
            const notFoundRes = await request(app)
                .get("/does-not-exist")
                .set("X-Request-Id", "trace-404");

            expect(notFoundRes.statusCode).toBe(404);
            const notFoundCompletions = findCompletionLogs("trace-404");
            expect(notFoundCompletions).toHaveLength(1);
            expect(notFoundCompletions[0][1]).toMatchObject({
                statusCode: 404,
                path: "/does-not-exist"
            });
        } finally {
            httpSpy.mockRestore();
            warnSpy.mockRestore();
            errorSpy.mockRestore();
        }
    });

    test("7. Error handler logs include corresponding requestId and preserve 500 JSON contract", async () => {
        const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => {});

        try {
            const res = await request(app)
                .get("/api/v1/demo-error")
                .set("X-Request-Id", "trace-err-500");

            expect(res.statusCode).toBe(500);
            expect(res.headers["x-request-id"]).toBe("trace-err-500");
            expect(res.body).toEqual({
                success: false,
                message: "Internal Server Error"
            });

            const handlerCalls = errorSpy.mock.calls.filter(
                ([, meta]) =>
                    meta?.event === "request_error" &&
                    meta?.requestId === "trace-err-500"
            );
            expect(handlerCalls).toHaveLength(1);
            expect(handlerCalls[0][1]).toMatchObject({
                statusCode: 500,
                method: "GET",
                path: "/api/v1/demo-error"
            });

            const completionCalls = errorSpy.mock.calls.filter(
                ([msg, meta]) =>
                    msg === "HTTP request completed" &&
                    meta?.requestId === "trace-err-500"
            );
            expect(completionCalls).toHaveLength(1);
        } finally {
            errorSpy.mockRestore();
        }
    });

    test("8. Aborted response before finish logs http_request_aborted and never logs completion", () => {
        const httpSpy = jest.spyOn(logger, "http").mockImplementation(() => {});
        const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => {});

        try {
            const middleware = createRequestTracingMiddleware();
            const req = { method: "GET", path: "/api/v1/users", get: () => "trace-abort-1" };
            const res = new EventEmitter();
            res.setHeader = jest.fn();
            res.statusCode = 200;
            res.writableEnded = false;

            middleware(req, res, () => {
                res.emit("close");
            });

            expect(httpSpy).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledWith(
                "HTTP request closed before response finished",
                expect.objectContaining({
                    event: "http_request_aborted",
                    requestId: "trace-abort-1",
                    method: "GET",
                    path: "/api/v1/users"
                })
            );
        } finally {
            httpSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    test("9. Sensitive query parameters, secrets, and headers are redacted and never logged", async () => {
        const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => {});

        try {
            const res = await request(app)
                .get("/missing-endpoint?token=super_secret_token&password=mypassword123")
                .set("Authorization", `Bearer ${token}`)
                .set("X-Request-Id", "trace-redact-1");

            expect(res.statusCode).toBe(404);

            const loggedText = JSON.stringify(warnSpy.mock.calls);
            expect(loggedText).not.toContain("super_secret_token");
            expect(loggedText).not.toContain("mypassword123");
            expect(loggedText).not.toContain(token);

            // Direct sanitizer coverage for new sensitive keys & query parameters
            const meta = {
                "x-api-key": "key-123",
                client_secret: "cs-456",
                private_key: "pk-789",
                "set-cookie": "sid=abc",
                url: "/callback?token=leak123&api_key=leak456",
                rawJwt: token
            };
            const sanitized = logger.sanitizeLogMeta(meta);
            expect(sanitized["x-api-key"]).toBe("[REDACTED]");
            expect(sanitized.client_secret).toBe("[REDACTED]");
            expect(sanitized.private_key).toBe("[REDACTED]");
            expect(sanitized["set-cookie"]).toBe("[REDACTED]");
            expect(sanitized.url).toBe("/callback?token=[REDACTED]&api_key=[REDACTED]");
            expect(sanitized.rawJwt).toBe("[REDACTED_JWT]");

            // Original caller object must not be mutated
            expect(meta.client_secret).toBe("cs-456");
        } finally {
            warnSpy.mockRestore();
        }
    });

    test("10. Notification worker logs safe jobId metadata and never logs email or message payload", async () => {
        jest.useFakeTimers();
        const infoSpy = jest.spyOn(logger, "info").mockImplementation(() => {});

        try {
            const promise = processNotificationJob({
                id: "job-777",
                data: {
                    email: "sensitive.user@example.com",
                    message: "OTP code is 998877"
                }
            });

            await jest.advanceTimersByTimeAsync(2000);
            const result = await promise;

            expect(result.delivered).toBe(true);

            const allLogs = JSON.stringify(infoSpy.mock.calls);
            expect(allLogs).toContain("job-777");
            expect(allLogs).not.toContain("sensitive.user@example.com");
            expect(allLogs).not.toContain("OTP code is 998877");
        } finally {
            infoSpy.mockRestore();
            jest.useRealTimers();
        }
    });

    test("11. CORS exposes X-Request-Id and allows X-Request-Id header for configured origins", async () => {
        const res = await request(app)
            .options("/health")
            .set("Origin", "http://localhost:5173")
            .set("Access-Control-Request-Method", "GET")
            .set("Access-Control-Request-Headers", "Authorization, X-Request-Id");

        expect(res.statusCode).toBe(204);
        expect(res.headers["access-control-expose-headers"]).toContain("X-Request-Id");
        expect(res.headers["access-control-allow-headers"]).toContain("X-Request-Id");
    });
});
