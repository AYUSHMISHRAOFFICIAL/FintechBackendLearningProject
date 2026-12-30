const request = require("supertest");
const crypto = require("crypto");

// Mock PostgreSQL and Redis — no real database or network operations.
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

function createToken(payload) {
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
        .createHmac("sha256", TEST_SECRET)
        .update(unsignedToken)
        .digest("base64url");

    return `${unsignedToken}.${signature}`;
}

describe("FinPay Transfer API Tests", () => {

    let token;

    beforeEach(() => {
        process.env.JWT_SECRET = TEST_SECRET;
        token = createToken({
            id: 1,
            exp: Math.floor(Date.now() / 1000) + 3600
        });
        pool.connect.mockReset();
        redis.eval.mockResolvedValue([1, 60]);
        redis.incr.mockResolvedValue(1);
    });

    test("01 - Reject invalid transfer amount", async () => {
        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "transfer-test-01")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "-100"
            });

        expect(response.statusCode).toBe(400);
        expect(response.body.message).toBe("Invalid transfer details");
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test("02 - Reject transfer to the same account", async () => {
        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "transfer-test-02")
            .send({
                sender_account_id: 1,
                receiver_account_id: 1,
                amount: "100.00"
            });

        expect(response.statusCode).toBe(400);
        expect(response.body.message).toBe("Invalid transfer details");
        expect(pool.connect).not.toHaveBeenCalled();
    });

    test("03 - Return 404 when accounts do not exist", async () => {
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
            .set("Idempotency-Key", "transfer-test-03")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "100.00"
            });

        expect(response.statusCode).toBe(404);
        expect(response.body.message).toBe("Account not found");
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test("04 - Reject transfer when balance is insufficient", async () => {
        const client = {
            query: jest.fn(async (sql) => {
                if (sql.includes("INSERT INTO idempotency_records")) {
                    return { rows: [{ id: 1 }] };
                }
                if (sql.includes("FROM accounts") && sql.includes("FOR UPDATE")) {
                    return {
                        rows: [
                            { id: 1, user_id: 1, balance: "50.00" },
                            { id: 2, user_id: 2, balance: "200.00" }
                        ]
                    };
                }
                if (sql.includes("balance >=")) {
                    return { rows: [{ sufficient: false }] };
                }
                return { rows: [] };
            }),
            release: jest.fn()
        };

        pool.connect.mockResolvedValue(client);

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "transfer-test-04")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "100.00"
            });

        expect(response.statusCode).toBe(400);
        expect(response.body.message).toBe("Insufficient balance");
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test("05 - Successfully transfer money between accounts", async () => {
        const transaction = {
            id: 101,
            sender_account_id: 1,
            receiver_account_id: 2,
            amount: "100.00",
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

        pool.connect.mockResolvedValue(client);

        const response = await request(app)
            .post("/api/v1/transfers")
            .set("Authorization", `Bearer ${token}`)
            .set("Idempotency-Key", "transfer-test-05")
            .send({
                sender_account_id: 1,
                receiver_account_id: 2,
                amount: "100.00"
            });

        expect(response.statusCode).toBe(201);
        expect(response.body.message).toBe("Transfer successful");
        expect(response.body.transaction).toEqual(transaction);

        expect(client.query).toHaveBeenCalledWith("BEGIN");
        expect(client.query).toHaveBeenCalledWith("SET LOCAL statement_timeout = '8000ms'");
        expect(client.query).toHaveBeenCalledWith("COMMIT");
        expect(client.release).toHaveBeenCalledTimes(1);
    });
});
