const EventEmitter = require("events");
const express = require("express");
const request = require("supertest");

const { createMetricsCollector } = require("../utils/metrics");
const {
    createMetricsMiddleware,
    resolveRouteTemplate
} = require("../middleware/metrics.middleware");
const {
    createRequestTracingMiddleware
} = require("../middleware/requestTracing.middleware");

function createMockRes(statusCode = 200) {
    const res = new EventEmitter();
    res.statusCode = statusCode;
    res.writableEnded = false;
    res.setHeader = jest.fn();
    return res;
}

describe("Day 28 Step 2 - HTTP Metrics Middleware", () => {
    test("1. Resolves direct, mounted router, and unmatched route templates safely", () => {
        expect(
            resolveRouteTemplate({
                baseUrl: "",
                route: { path: "/health" },
                path: "/health"
            })
        ).toBe("/health");

        expect(
            resolveRouteTemplate({
                baseUrl: "/api/v1/transactions",
                route: { path: "/:accountId" },
                path: "/42",
                originalUrl: "/api/v1/transactions/42?page=1&token=secret"
            })
        ).toBe("/api/v1/transactions/:accountId");

        expect(
            resolveRouteTemplate({
                baseUrl: "/api/v1/users",
                route: { path: "/" },
                path: "/"
            })
        ).toBe("/api/v1/users");

        expect(
            resolveRouteTemplate({
                baseUrl: "",
                route: null,
                path: "/unknown/12345",
                originalUrl: "/unknown/12345?secret=abc"
            })
        ).toBe("UNMATCHED");
    });

    test("2. Normal completion calls tracker.complete once with method, route template, and status", () => {
        const tracker = {
            complete: jest.fn().mockReturnValue(true),
            abort: jest.fn().mockReturnValue(true)
        };
        const mockCollector = {
            startRequest: jest.fn().mockReturnValue(tracker)
        };

        const middleware = createMetricsMiddleware({ collector: mockCollector });
        const req = {
            method: "GET",
            baseUrl: "/api/v1/transactions",
            route: { path: "/:accountId" },
            path: "/99",
            originalUrl: "/api/v1/transactions/99?page=2"
        };
        const res = createMockRes(200);
        const next = jest.fn();

        middleware(req, res, next);

        expect(mockCollector.startRequest).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(1);

        res.writableEnded = true;
        res.emit("finish");
        res.emit("close");

        expect(tracker.complete).toHaveBeenCalledTimes(1);
        expect(tracker.complete).toHaveBeenCalledWith({
            method: "GET",
            route: "/api/v1/transactions/:accountId",
            statusCode: 200
        });
        expect(tracker.abort).not.toHaveBeenCalled();
    });

    test("3. Aborted request (close before finish) calls tracker.abort exactly once", () => {
        const tracker = {
            complete: jest.fn().mockReturnValue(true),
            abort: jest.fn().mockReturnValue(true)
        };
        const mockCollector = {
            startRequest: jest.fn().mockReturnValue(tracker)
        };

        const middleware = createMetricsMiddleware({ collector: mockCollector });
        const req = { method: "POST", path: "/api/v1/transfers" };
        const res = createMockRes(200);
        const next = jest.fn();

        middleware(req, res, next);

        res.emit("close");
        res.emit("close");
        res.emit("finish");

        expect(tracker.abort).toHaveBeenCalledTimes(1);
        expect(tracker.complete).not.toHaveBeenCalled();
    });

    test("4. Excluded paths (e.g., /metrics) are not tracked", () => {
        const mockCollector = {
            startRequest: jest.fn()
        };

        const middleware = createMetricsMiddleware({
            collector: mockCollector,
            excludePaths: ["/metrics"]
        });
        const req = { method: "GET", path: "/metrics", originalUrl: "/metrics?format=json" };
        const res = createMockRes(200);
        const next = jest.fn();

        middleware(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(mockCollector.startRequest).not.toHaveBeenCalled();
    });

    test("5. Integrates with Express, mounted routers, 4xx/5xx responses, and requestTracing without double decrement", async () => {
        const collector = createMetricsCollector({
            getPool: () => null,
            getRedis: () => null,
            getCircuitBreaker: () => null
        });
        const tracingMiddleware = createRequestTracingMiddleware({
            trustInboundHeader: false
        });
        const metricsMiddleware = createMetricsMiddleware({ collector });

        const testApp = express();
        testApp.use(tracingMiddleware);
        testApp.use(metricsMiddleware);
        testApp.use(express.json());

        const router = express.Router();
        router.get("/:accountId", (req, res) => {
            res.status(200).json({ ok: true });
        });
        router.post("/fail", (req, res) => {
            res.status(500).json({ success: false });
        });

        testApp.use("/api/v1/transactions", router);
        testApp.get("/metrics", (req, res) => {
            res.status(200).json(collector.getSnapshot());
        });
        testApp.use((req, res) => {
            res.status(404).json({ success: false, message: "Route not found" });
        });

        const sensitiveAccountId = "987654321";
        const sensitiveUnmatchedId = "876543210";
        const sensitiveEmail = "alice.audit@finpay.test";
        const sensitiveQueryToken = "secret_query_token_xyz";
        const sensitiveBodyPassword = "secret_body_password_xyz";
        const sensitiveJwt = "eyJhbGciOiJIUzI1NiJ9.eyJpZCI6OTg3NjU0MzIxfQ.fakesig12345";
        const sensitiveTraceId = "trace-privacy-sentinel-001";

        const okRes = await request(testApp)
            .get(`/api/v1/transactions/${sensitiveAccountId}?page=1&token=${sensitiveQueryToken}&email=${encodeURIComponent(sensitiveEmail)}`)
            .set("Authorization", `Bearer ${sensitiveJwt}`)
            .set("X-Request-Id", sensitiveTraceId);
        expect(okRes.statusCode).toBe(200);
        expect(okRes.headers["x-request-id"]).toBeTruthy();

        const notFoundRes = await request(testApp)
            .get(`/missing/${sensitiveUnmatchedId}/${encodeURIComponent(sensitiveEmail)}?password=secret_query_pw`)
            .set("Authorization", `Bearer ${sensitiveJwt}`);
        expect(notFoundRes.statusCode).toBe(404);

        const errRes = await request(testApp)
            .post("/api/v1/transactions/fail")
            .send({
                email: sensitiveEmail,
                password: sensitiveBodyPassword,
                accountId: sensitiveAccountId
            });
        expect(errRes.statusCode).toBe(500);

        const metricsRes = await request(testApp).get("/metrics");
        expect(metricsRes.statusCode).toBe(200);

        const snapshot = metricsRes.body;
        expect(snapshot.counters.totalRequests).toBe(3);
        expect(snapshot.counters.totalClientErrors).toBe(1);
        expect(snapshot.counters.totalErrors).toBe(1);
        expect(snapshot.counters.abortedRequests).toBe(0);
        expect(snapshot.gauges.activeRequests).toBe(0);
        expect(snapshot.gauges.peakActiveRequests).toBeGreaterThanOrEqual(1);

        expect(snapshot.routes.entries).toEqual([
            expect.objectContaining({
                method: "GET",
                route: "/api/v1/transactions/:accountId",
                statusCode: 200,
                count: 1
            }),
            expect.objectContaining({
                method: "POST",
                route: "/api/v1/transactions/fail",
                statusCode: 500,
                count: 1
            }),
            expect.objectContaining({
                method: "GET",
                route: "UNMATCHED",
                statusCode: 404,
                count: 1
            })
        ]);

        // Verify route labels remain strictly templated and never expose raw IDs, query params, or emails
        for (const entry of snapshot.routes.entries) {
            expect(Object.keys(entry).sort()).toEqual([
                "averageLatencyMs",
                "count",
                "method",
                "route",
                "statusCode"
            ]);
            expect(entry.route).not.toContain(sensitiveAccountId);
            expect(entry.route).not.toContain(sensitiveUnmatchedId);
            expect(entry.route).not.toContain("?");
            expect(entry.route).not.toContain("=");
            expect(entry.route).not.toContain("@");
        }

        // Verify full snapshot leaks no sensitive request data, headers, tokens, emails, or trace IDs
        const serialized = JSON.stringify(snapshot);
        for (const forbidden of [
            sensitiveAccountId,
            sensitiveUnmatchedId,
            sensitiveEmail,
            sensitiveQueryToken,
            "secret_query_pw",
            sensitiveBodyPassword,
            sensitiveJwt,
            "Bearer",
            sensitiveTraceId,
            okRes.headers["x-request-id"]
        ]) {
            expect(serialized).not.toContain(forbidden);
        }
    });
});
