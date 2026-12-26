const { retry } = require("../utils/retry");
const {
    CircuitBreaker,
    CircuitBreakerOpenError,
    CIRCUIT_STATES
} = require("../utils/circuitBreaker");

describe("Day 25 - Retry and Circuit Breaker Integration", () => {
    test("1. Retry stops immediately when circuit breaker transitions to OPEN", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "upstream-service",
            failureThreshold: 2,
            cooldownMs: 10000,
            nowFn: () => now
        });

        const dependency = jest.fn().mockRejectedValue(
            Object.assign(new Error("Upstream 503"), { statusCode: 503 })
        );
        const delayFn = jest.fn().mockResolvedValue(undefined);

        // Retry allows up to 5 attempts, but breaker trips OPEN after 2 failures.
        // The 3rd attempt hits OPEN -> CircuitBreakerOpenError -> retry stops immediately!
        await expect(
            retry(
                () => breaker.execute(dependency),
                {
                    maxAttempts: 5,
                    initialDelayMs: 10,
                    jitter: false,
                    delayFn,
                    operationName: "cb_protected_call"
                }
            )
        ).rejects.toThrow(CircuitBreakerOpenError);

        expect(dependency).toHaveBeenCalledTimes(2);
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);
        expect(breaker.getMetrics()).toMatchObject({
            totalRequests: 3,
            totalFailures: 2,
            totalRejected: 1
        });
    });

    test("2. Circuit breaker records final dependency outcome cleanly when wrapping retried call", async () => {
        const breaker = new CircuitBreaker({
            name: "retry-then-breaker",
            failureThreshold: 2,
            cooldownMs: 10000
        });

        const delayFn = jest.fn().mockResolvedValue(undefined);
        const transientErr = Object.assign(new Error("Transient ECONNRESET"), {
            code: "ECONNRESET"
        });

        // Call 1: transient failure on attempt 1, succeeds on attempt 2 -> breaker records 1 success
        const flakyDependency = jest.fn()
            .mockRejectedValueOnce(transientErr)
            .mockResolvedValueOnce("recovered");

        const result = await breaker.execute(() =>
            retry(flakyDependency, {
                maxAttempts: 3,
                initialDelayMs: 10,
                jitter: false,
                delayFn
            })
        );

        expect(result).toBe("recovered");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics()).toMatchObject({
            totalSuccesses: 1,
            totalFailures: 0,
            failureCount: 0
        });

        // Call 2 & Call 3: retries exhaust -> each exhausted operation counts as 1 final failure -> opens circuit
        const failingDependency = jest.fn().mockRejectedValue(transientErr);

        await expect(
            breaker.execute(() =>
                retry(failingDependency, {
                    maxAttempts: 2,
                    initialDelayMs: 5,
                    jitter: false,
                    delayFn
                })
            )
        ).rejects.toThrow("Transient ECONNRESET");

        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics().totalFailures).toBe(1);

        await expect(
            breaker.execute(() =>
                retry(failingDependency, {
                    maxAttempts: 2,
                    initialDelayMs: 5,
                    jitter: false,
                    delayFn
                })
            )
        ).rejects.toThrow("Transient ECONNRESET");

        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);
        expect(breaker.getMetrics().totalFailures).toBe(2);
    });
});
