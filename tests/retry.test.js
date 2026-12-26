const {
    retry,
    calculateBackoffDelay,
    parseRetryAfterMs,
    isTransientError
} = require("../utils/retry");
const { CircuitBreakerOpenError } = require("../utils/circuitBreaker");
const logger = require("../utils/logger");

describe("Day 25 - Retry with Exponential Backoff", () => {
    test("1. Successful first attempt does not retry", async () => {
        const delayFn = jest.fn().mockResolvedValue(undefined);
        const fn = jest.fn().mockResolvedValue("ok");

        const result = await retry(fn, {
            maxAttempts: 3,
            initialDelayMs: 100,
            delayFn
        });

        expect(result).toBe("ok");
        expect(fn).toHaveBeenCalledTimes(1);
        expect(delayFn).not.toHaveBeenCalled();
    });

    test("2. Transient failure retries and succeeds on later attempt", async () => {
        const delayFn = jest.fn().mockResolvedValue(undefined);
        const transientErr = Object.assign(new Error("Connection reset"), {
            code: "ECONNRESET"
        });

        const fn = jest.fn()
            .mockRejectedValueOnce(transientErr)
            .mockRejectedValueOnce(Object.assign(new Error("Serialization failure"), { code: "40001" }))
            .mockResolvedValueOnce("recovered");

        const result = await retry(fn, {
            maxAttempts: 4,
            initialDelayMs: 50,
            jitter: false,
            delayFn
        });

        expect(result).toBe("recovered");
        expect(fn).toHaveBeenCalledTimes(3);
        expect(delayFn).toHaveBeenCalledTimes(2);
    });

    test("3. Retry stops after maximum attempts, logs exhaustion, and rethrows last error", async () => {
        const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => {});
        const delayFn = jest.fn().mockResolvedValue(undefined);
        const transientErr = Object.assign(new Error("Service unavailable"), {
            statusCode: 503
        });

        const fn = jest.fn().mockRejectedValue(transientErr);

        try {
            await expect(
                retry(fn, {
                    maxAttempts: 3,
                    initialDelayMs: 100,
                    jitter: false,
                    delayFn,
                    operationName: "external_lookup"
                })
            ).rejects.toThrow("Service unavailable");

            expect(fn).toHaveBeenCalledTimes(3);
            expect(delayFn).toHaveBeenCalledTimes(2);
            expect(errorSpy).toHaveBeenCalledWith(
                "Retry attempts exhausted",
                expect.objectContaining({
                    event: "retry_exhausted",
                    operation: "external_lookup",
                    attemptsMade: 3,
                    maxAttempts: 3,
                    statusCode: 503
                })
            );
        } finally {
            errorSpy.mockRestore();
        }
    });

    test("4. Exponential delay increases correctly across attempts", async () => {
        const recordedDelays = [];
        const delayFn = jest.fn(async (ms) => {
            recordedDelays.push(ms);
        });
        const transientErr = Object.assign(new Error("Timeout"), {
            code: "ETIMEDOUT"
        });
        const fn = jest.fn().mockRejectedValue(transientErr);

        await expect(
            retry(fn, {
                maxAttempts: 4,
                initialDelayMs: 100,
                maxDelayMs: 5000,
                jitter: false,
                delayFn
            })
        ).rejects.toThrow("Timeout");

        expect(recordedDelays).toEqual([100, 200, 400]);
    });

    test("5. Maximum delay cap works", async () => {
        const recordedDelays = [];
        const delayFn = jest.fn(async (ms) => {
            recordedDelays.push(ms);
        });
        const transientErr = Object.assign(new Error("Bad gateway"), {
            statusCode: 502
        });
        const fn = jest.fn().mockRejectedValue(transientErr);

        await expect(
            retry(fn, {
                maxAttempts: 5,
                initialDelayMs: 200,
                maxDelayMs: 500,
                jitter: false,
                delayFn
            })
        ).rejects.toThrow("Bad gateway");

        expect(recordedDelays).toEqual([200, 400, 500, 500]);
    });

    test("6. Permanent errors including PG 08007 are not retried", async () => {
        const permanentErrors = [
            Object.assign(new Error("Bad request"), { statusCode: 400 }),
            Object.assign(new Error("Unauthorized"), { statusCode: 401 }),
            Object.assign(new Error("Forbidden"), { statusCode: 403 }),
            Object.assign(new Error("Not found"), { statusCode: 404 }),
            Object.assign(new Error("Idempotency conflict"), { statusCode: 409 }),
            Object.assign(new Error("Validation failed"), { statusCode: 422 }),
            Object.assign(new Error("Unique violation"), { code: "23505" }),
            Object.assign(new Error("Transaction resolution unknown"), { code: "08007" }),
            Object.assign(new Error("Statement timeout"), { code: "57014" }),
            new CircuitBreakerOpenError("redis-cache", "OPEN")
        ];

        for (const err of permanentErrors) {
            const delayFn = jest.fn();
            const fn = jest.fn().mockRejectedValue(err);

            await expect(
                retry(fn, { maxAttempts: 3, initialDelayMs: 50, delayFn })
            ).rejects.toThrow(err.message);

            expect(fn).toHaveBeenCalledTimes(1);
            expect(delayFn).not.toHaveBeenCalled();
            expect(isTransientError(err)).toBe(false);
        }
    });

    test("7. Jitter behavior is bounded, clamped, and testable", () => {
        const minJitter = calculateBackoffDelay({
            attempt: 1,
            initialDelayMs: 100,
            maxDelayMs: 1000,
            jitter: true,
            maxJitterMs: 50,
            randomFn: () => -5
        });

        const midJitter = calculateBackoffDelay({
            attempt: 1,
            initialDelayMs: 100,
            maxDelayMs: 1000,
            jitter: true,
            maxJitterMs: 50,
            randomFn: () => 0.5
        });

        const maxJitter = calculateBackoffDelay({
            attempt: 1,
            initialDelayMs: 100,
            maxDelayMs: 1000,
            jitter: true,
            maxJitterMs: 50,
            randomFn: () => 3
        });

        const zeroJitter = calculateBackoffDelay({
            attempt: 2,
            initialDelayMs: 100,
            maxDelayMs: 1000,
            jitter: true,
            maxJitterMs: 0,
            randomFn: () => 0.9
        });

        expect(minJitter).toBe(200);
        expect(midJitter).toBe(225);
        expect(maxJitter).toBe(250);
        expect(zeroJitter).toBe(400);
    });

    test("8. Configuration validation rejects Infinity, NaN, and invalid option types", async () => {
        await expect(retry(() => "ok", { maxAttempts: 0 })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { initialDelayMs: -1 })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { initialDelayMs: Infinity })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { maxDelayMs: Infinity })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { maxDelayMs: NaN })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { initialDelayMs: 500, maxDelayMs: 100 })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { maxJitterMs: Infinity })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { maxElapsedMs: 0 })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { maxElapsedMs: Infinity })).rejects.toThrow(RangeError);
        await expect(retry(() => "ok", { onRetry: "not-a-fn" })).rejects.toThrow(TypeError);
        await expect(retry(() => "ok", { operationName: "   " })).rejects.toThrow(TypeError);
        await expect(retry(() => "ok", { operationName: 123 })).rejects.toThrow(TypeError);
        await expect(retry(() => "ok", { nowFn: "not-a-fn" })).rejects.toThrow(TypeError);
    });

    test("9. onRetry callback failures do not interrupt retry execution", async () => {
        const delayFn = jest.fn().mockResolvedValue(undefined);
        const fn = jest.fn()
            .mockRejectedValueOnce(Object.assign(new Error("Temporary"), { code: "ECONNRESET" }))
            .mockResolvedValueOnce("ok");

        const result = await retry(fn, {
            maxAttempts: 3,
            initialDelayMs: 25,
            jitter: false,
            delayFn,
            onRetry: () => {
                throw new Error("Metrics sink down");
            }
        });

        expect(result).toBe("ok");
        expect(fn).toHaveBeenCalledTimes(2);
        expect(delayFn).toHaveBeenCalledWith(25);
    });

    test("10. shouldRetry classifier exception propagates without retrying", async () => {
        const delayFn = jest.fn();
        const fn = jest.fn().mockRejectedValue(new Error("Dependency error"));

        await expect(
            retry(fn, {
                maxAttempts: 3,
                delayFn,
                shouldRetry: () => {
                    throw new Error("Classifier bug");
                }
            })
        ).rejects.toThrow("Classifier bug");

        expect(fn).toHaveBeenCalledTimes(1);
        expect(delayFn).not.toHaveBeenCalled();
    });

    test("11. Retry-After supports retryAfterMs, numeric seconds, HTTP-date, caps at maxDelayMs, and ignores invalid values", async () => {
        const now = 1_700_000_000_000;
        const nowFn = () => now;

        // Invalid retryAfterMs falls back cleanly to 0
        expect(parseRetryAfterMs({ retryAfterMs: Infinity }, 5000, nowFn)).toBe(0);
        expect(parseRetryAfterMs({ retryAfterMs: -10 }, 5000, nowFn)).toBe(0);
        expect(parseRetryAfterMs({ retryAfterMs: NaN }, 5000, nowFn)).toBe(0);

        // Numeric Retry-After header in seconds capped by maxDelayMs
        expect(
            parseRetryAfterMs({ statusCode: 429, headers: { "retry-after": "10" } }, 3000, nowFn)
        ).toBe(3000);

        // HTTP-date Retry-After header (RFC 7231 HTTP-date has 1-second resolution)
        const futureDate = new Date(now + 2000).toUTCString();
        expect(
            parseRetryAfterMs({ statusCode: 503, headers: { "Retry-After": futureDate } }, 5000, nowFn)
        ).toBe(2000);

        // Integration inside retry()
        const recordedDelays = [];
        const fn = jest.fn()
            .mockRejectedValueOnce(Object.assign(new Error("Rate limited"), {
                statusCode: 429,
                headers: { "retry-after": "2" }
            }))
            .mockResolvedValueOnce("ok");

        const result = await retry(fn, {
            maxAttempts: 2,
            initialDelayMs: 50,
            maxDelayMs: 5000,
            jitter: false,
            nowFn,
            delayFn: async (ms) => {
                recordedDelays.push(ms);
            }
        });

        expect(result).toBe("ok");
        expect(recordedDelays).toEqual([2000]);
    });

    test("12. Overall retry time budget (maxElapsedMs) aborts further retries once exceeded", async () => {
        let now = 1000;
        const delayFn = jest.fn(async (ms) => {
            now += ms;
        });
        const transientErr = Object.assign(new Error("Timeout"), { code: "ETIMEDOUT" });
        const fn = jest.fn().mockRejectedValue(transientErr);

        await expect(
            retry(fn, {
                maxAttempts: 5,
                initialDelayMs: 100,
                maxDelayMs: 1000,
                maxElapsedMs: 250,
                jitter: false,
                nowFn: () => now,
                delayFn
            })
        ).rejects.toThrow("Timeout");

        // Attempt 1 fails at elapsed 0 -> waits 100ms (now=1100, elapsed=100)
        // Attempt 2 fails at elapsed 100 -> next delay 200ms exceeds remaining budget 150ms -> stops!
        expect(fn).toHaveBeenCalledTimes(2);
        expect(delayFn).toHaveBeenCalledTimes(1);
        expect(delayFn).toHaveBeenCalledWith(100);
    });

    test("13. Custom shouldRetry classifier overrides default classification", async () => {
        const delayFn = jest.fn().mockResolvedValue(undefined);
        const customErr = Object.assign(new Error("Custom retryable"), { statusCode: 418 });

        const fn = jest.fn()
            .mockRejectedValueOnce(customErr)
            .mockResolvedValueOnce("teapot-ok");

        const res = await retry(fn, {
            maxAttempts: 2,
            initialDelayMs: 10,
            jitter: false,
            delayFn,
            shouldRetry: (err) => err.statusCode === 418
        });

        expect(res).toBe("teapot-ok");
        expect(fn).toHaveBeenCalledTimes(2);
    });
});
