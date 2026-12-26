jest.mock("../config/db", () => ({
    connect: jest.fn(),
    query: jest.fn(),
    on: jest.fn(),
    totalCount: 1,
    idleCount: 1,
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

const request = require("supertest");
const pool = require("../config/db");
const app = require("../app");
const transactionRoutes = require("../routes/transactionRoutes");

describe("FinPay Health API", () => {

    beforeEach(() => {
        pool.query.mockReset();
        transactionRoutes.redisCacheBreaker.reset();
    });

    test("GET /health should return 200", async () => {

        const response = await request(app)
            .get("/health");

        expect(response.statusCode).toBe(200);

    });

    test("Health API should return JSON", async () => {

        const response = await request(app)
            .get("/health");

        expect(response.headers["content-type"])
            .toMatch(/application\/json/);

    });

    test("Health API should contain status information", async () => {

        const response = await request(app)
            .get("/health");

        expect(response.body).toHaveProperty("status");

    });

    test("GET /health/ready returns Ready when DB is up and cache circuit is CLOSED", async () => {
        pool.query.mockResolvedValueOnce({ rows: [{ connected: 1 }] });

        const response = await request(app).get("/health/ready");

        expect(response.statusCode).toBe(200);
        expect(response.body).toMatchObject({
            success: true,
            status: "Ready",
            dependencies: {
                database: "up",
                cacheCircuit: "CLOSED"
            }
        });
    });

    test("GET /health/ready returns 503 when PostgreSQL is unreachable", async () => {
        pool.query.mockRejectedValue(
            Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" })
        );

        const response = await request(app).get("/health/ready");

        expect(response.statusCode).toBe(503);
        expect(response.body).toMatchObject({
            success: false,
            status: "Unavailable",
            dependencies: {
                database: "down"
            }
        });
    });

});
