const request = require("supertest");
const crypto = require("crypto");

// Mock the database and Redis so tests never perform real transfers or network calls.
jest.mock("../config/db", () => ({
    connect: jest.fn(),
    query: jest.fn(),
    on: jest.fn()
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

const TEST_SECRET = "finpay_test_secret_123";

function createToken(payload, secret = TEST_SECRET) {
    const header = {
        alg: "HS256",
        typ: "JWT"
    };

    const encodedHeader = Buffer
        .from(JSON.stringify(header))
        .toString("base64url");

    const encodedPayload = Buffer
        .from(JSON.stringify(payload))
        .toString("base64url");

    const unsignedToken = `${encodedHeader}.${encodedPayload}`;

    const signature = crypto
        .createHmac("sha256", secret)
        .update(unsignedToken)
        .digest("base64url");

    return `${unsignedToken}.${signature}`;
}

describe("FinPay Authentication Tests", () => {

    const originalSecret = process.env.JWT_SECRET;

    beforeEach(() => {
        process.env.JWT_SECRET = TEST_SECRET;
        pool.connect.mockReset();
        redis.eval.mockResolvedValue([1, 60]);
        redis.incr.mockResolvedValue(1);
    });

    afterAll(() => {
        if (originalSecret === undefined) {
            delete process.env.JWT_SECRET;
        } else {
            process.env.JWT_SECRET = originalSecret;
        }
    });

    test("01 - Reject request without JWT", async () => {

        const response = await request(app)
            .post("/api/v1/transfers")
            .send({});

        expect(response.statusCode).toBe(401);

        expect(response.body.message)
            .toBe("Access token required");
    });

    test("02 - Reject malformed JWT", async () => {

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", "Bearer invalid.token")
            .send({});

        expect(response.statusCode).toBe(401);

        expect(response.body.message)
            .toBe("Invalid or expired token");
    });

    test("03 - Reject JWT with invalid signature", async () => {

        const token = createToken(
            { id: 1, exp: Math.floor(Date.now() / 1000) + 3600 },
            "incorrect_secret"
        );

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);

        expect(response.body.message)
            .toBe("Invalid or expired token");
    });

    test("04 - Reject expired JWT", async () => {

        const token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) - 60
        });

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);

        expect(response.body.message)
            .toBe("Token expired");
    });

    test("05 - Reject JWT with invalid user ID", async () => {

        const token = createToken({
            id: 0,
            exp: Math.floor(Date.now() / 1000) + 3600
        });

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);

        expect(response.body.message)
            .toBe("Invalid token payload");
    });

    test("06 - Valid JWT should pass authentication", async () => {

        const token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });

        const client = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 1 }] };
                }
                if (sql.includes("FROM accounts")) {
                    return { rows: [] };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValue(client);

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "auth-test-06")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "100.00"
            });

        // 404 means authentication passed,
        // but the mocked database found no accounts.
        expect(response.statusCode).toBe(404);

        expect(response.body.message)
            .toBe("Account not found");

        expect(pool.connect).toHaveBeenCalledTimes(1);

        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test("07 - Missing JWT secret should return 500", async () => {

        delete process.env.JWT_SECRET;

        const token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(500);

        expect(response.body.message)
            .toBe("Authentication secret is not configured");

        expect(pool.connect).not.toHaveBeenCalled();
    });

    test("08 - Reject transfer from another user's account", async () => {
        const token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });

        const client = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 1 }] };
                }
                if (sql.includes("FROM accounts") && sql.includes("FOR UPDATE")) {
                    return {
                        rows: [
                            { id: 1, user_id: 99, balance: "5000.00" },
                            { id: 2, user_id: 2, balance: "2000.00" }
                        ]
                    };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValue(client);

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "auth-test-08")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "100.00"
            });

        expect(response.statusCode).toBe(403);
        expect(response.body.message).toBe("Unauthorized account access");
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test("09 - Reject JWT with missing exp claim", async () => {
        const token = createToken({ id: 1 });

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);
        expect(response.body.message).toBe("Invalid or expired token");
    });

    test("10 - Reject JWT with string exp claim", async () => {
        const token = createToken({
            id: 1,
            exp: String(Math.floor(Date.now() / 1000) + 3600)
        });

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);
        expect(response.body.message).toBe("Invalid or expired token");
    });

    test("11 - Reject JWT with null exp claim", async () => {
        const token = createToken({
            id: 1,
            exp: null
        });

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);
        expect(response.body.message).toBe("Invalid or expired token");
    });

    test("12 - Reject JWT with non-finite exp claim (Infinity via JSON overflow)", async () => {
        const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
        const payload = Buffer.from('{"id":1,"exp":1e309}').toString("base64url");
        const unsigned = `${header}.${payload}`;
        const sig = crypto.createHmac("sha256", TEST_SECRET).update(unsigned).digest("base64url");
        const token = `${unsigned}.${sig}`;

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);
        expect(response.body.message).toBe("Invalid or expired token");
    });

    test("13 - Reject JWT with unsupported signing algorithm", async () => {
        const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
        const payload = Buffer.from(JSON.stringify({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        })).toString("base64url");
        const unsigned = `${header}.${payload}`;
        const sig = crypto.createHmac("sha256", TEST_SECRET).update(unsigned).digest("base64url");
        const token = `${unsigned}.${sig}`;

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .send({});

        expect(response.statusCode).toBe(401);
        expect(response.body.message).toBe("Invalid or expired token");
    });

});
