const {
    CircuitBreaker,
    CircuitBreakerOpenError,
    CIRCUIT_STATES
} = require("../utils/circuitBreaker");

describe("Day 25 - Circuit Breaker", () => {
    test("1. CLOSED permits requests and resets failure count on success", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 3,
            cooldownMs: 5000,
            nowFn: () => now
        });

        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);

        await expect(
            breaker.execute(async () => {
                throw new Error("blip");
            })
        ).rejects.toThrow("blip");

        expect(breaker.getMetrics().failureCount).toBe(1);

        const result = await breaker.execute(async () => "healthy");
        expect(result).toBe("healthy");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics().failureCount).toBe(0);
    });

    test("2. Failure threshold opens circuit and tracks transitions", async () => {
        const transitions = [];
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 3,
            cooldownMs: 10000,
            onStateChange: (event) => transitions.push(event)
        });

        for (let i = 0; i < 3; i++) {
            await expect(
                breaker.execute(async () => {
                    throw new Error(`fail-${i}`);
                })
            ).rejects.toThrow(`fail-${i}`);
        }

        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);
        expect(transitions).toHaveLength(1);
        expect(transitions[0]).toMatchObject({
            from: CIRCUIT_STATES.CLOSED,
            to: CIRCUIT_STATES.OPEN,
            reason: "failure_threshold_reached"
        });
    });

    test("3. OPEN rejects requests immediately without invoking dependency and increments totalRejected", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 2,
            cooldownMs: 10000,
            nowFn: () => now
        });

        const dependency = jest.fn().mockRejectedValue(new Error("down"));

        await expect(breaker.execute(dependency)).rejects.toThrow("down");
        await expect(breaker.execute(dependency)).rejects.toThrow("down");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);

        dependency.mockClear();

        await expect(breaker.execute(dependency)).rejects.toThrow(CircuitBreakerOpenError);
        expect(dependency).not.toHaveBeenCalled();
        expect(breaker.getMetrics()).toMatchObject({
            totalRequests: 3,
            totalFailures: 2,
            totalRejected: 1
        });
    });

    test("4 & 5. Cooldown enables HALF_OPEN and successful probe closes circuit", async () => {
        let now = 1000;
        const transitions = [];
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 2,
            cooldownMs: 5000,
            nowFn: () => now,
            onStateChange: (event) => transitions.push(event)
        });

        await expect(breaker.execute(async () => { throw new Error("e1"); })).rejects.toThrow();
        await expect(breaker.execute(async () => { throw new Error("e2"); })).rejects.toThrow();
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);

        now += 5000;
        expect(breaker.getState()).toBe(CIRCUIT_STATES.HALF_OPEN);

        const recoveryResult = await breaker.execute(async () => "ok");
        expect(recoveryResult).toBe("ok");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics().failureCount).toBe(0);
        expect(transitions.map((t) => t.to)).toEqual([
            CIRCUIT_STATES.OPEN,
            CIRCUIT_STATES.HALF_OPEN,
            CIRCUIT_STATES.CLOSED
        ]);
    });

    test("6. Failed probe in HALF_OPEN reopens circuit and resets cooldown", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 1,
            cooldownMs: 5000,
            nowFn: () => now
        });

        await expect(breaker.execute(async () => { throw new Error("initial"); })).rejects.toThrow();
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);

        now += 5000;
        expect(breaker.getState()).toBe(CIRCUIT_STATES.HALF_OPEN);

        await expect(breaker.execute(async () => { throw new Error("still-down"); })).rejects.toThrow("still-down");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);

        now += 3000;
        const skippedProbe = jest.fn();
        await expect(breaker.execute(skippedProbe)).rejects.toThrow(CircuitBreakerOpenError);
        expect(skippedProbe).not.toHaveBeenCalled();
    });

    test("7. Concurrent half-open probes are controlled when halfOpenMaxConcurrent is 1", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 1,
            cooldownMs: 5000,
            halfOpenMaxConcurrent: 1,
            nowFn: () => now
        });

        await expect(breaker.execute(async () => { throw new Error("down"); })).rejects.toThrow();
        now += 5000;

        let resolveFirstProbe;
        const firstProbePromise = breaker.execute(
            () => new Promise((resolve) => {
                resolveFirstProbe = resolve;
            })
        );

        const secondDependencyCall = jest.fn().mockResolvedValue("should-not-run");

        await expect(breaker.execute(secondDependencyCall)).rejects.toThrow(CircuitBreakerOpenError);
        expect(secondDependencyCall).not.toHaveBeenCalled();

        resolveFirstProbe("probe-ok");
        await expect(firstProbePromise).resolves.toBe("probe-ok");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
    });

    test("7b. Concurrent HALF_OPEN probes: first succeeds, second fails -> circuit reopens", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "concurrent-probes",
            failureThreshold: 1,
            cooldownMs: 5000,
            halfOpenMaxConcurrent: 2,
            successThreshold: 1,
            nowFn: () => now
        });

        await expect(breaker.execute(async () => { throw new Error("down"); })).rejects.toThrow();
        now += 5000;

        let resolveProbe1;
        let rejectProbe2;
        const p1 = breaker.execute(() => new Promise((resolve) => { resolveProbe1 = resolve; }));
        const p2 = breaker.execute(() => new Promise((_, reject) => { rejectProbe2 = reject; }));

        // Third concurrent request exceeds halfOpenMaxConcurrent: 2
        await expect(breaker.execute(async () => "rejected")).rejects.toThrow(CircuitBreakerOpenError);

        resolveProbe1("ok");
        await expect(p1).resolves.toBe("ok");

        rejectProbe2(new Error("probe-2-failed"));
        await expect(p2).rejects.toThrow("probe-2-failed");

        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);
    });

    test("7c. Concurrent HALF_OPEN probes: first fails (reopens), second later succeeds -> stale epoch cannot close circuit", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "stale-epoch",
            failureThreshold: 1,
            cooldownMs: 5000,
            halfOpenMaxConcurrent: 2,
            successThreshold: 2,
            nowFn: () => now
        });

        await expect(breaker.execute(async () => { throw new Error("down"); })).rejects.toThrow();
        now += 5000;

        let rejectProbe1;
        let resolveProbe2;
        const p1 = breaker.execute(() => new Promise((_, reject) => { rejectProbe1 = reject; }));
        const p2 = breaker.execute(() => new Promise((resolve) => { resolveProbe2 = resolve; }));

        rejectProbe1(new Error("probe-1-failed"));
        await expect(p1).rejects.toThrow("probe-1-failed");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);

        resolveProbe2("late-success");
        await expect(p2).resolves.toBe("late-success");
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);
    });

    test("8. Non-failure errors ignored by isFailure predicate do not open circuit", async () => {
        const breaker = new CircuitBreaker({
            name: "test-service",
            failureThreshold: 2,
            cooldownMs: 5000,
            isFailure: (err) => err.statusCode >= 500
        });

        const clientError = Object.assign(new Error("Bad input"), { statusCode: 400 });
        await expect(breaker.execute(async () => { throw clientError; })).rejects.toThrow();
        await expect(breaker.execute(async () => { throw clientError; })).rejects.toThrow();

        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics().failureCount).toBe(0);
    });

    test("9. Callback isolation: onStateChange failure and isFailure exception preserve execution and dependency error", async () => {
        const breaker1 = new CircuitBreaker({
            name: "cb-callback-err",
            failureThreshold: 1,
            cooldownMs: 5000,
            onStateChange: () => {
                throw new Error("Metrics exporter crashed");
            }
        });

        await expect(
            breaker1.execute(async () => {
                throw new Error("upstream down");
            })
        ).rejects.toThrow("upstream down");

        expect(breaker1.getState()).toBe(CIRCUIT_STATES.OPEN);

        const breaker2 = new CircuitBreaker({
            name: "cb-classifier-err",
            failureThreshold: 2,
            cooldownMs: 5000,
            isFailure: () => {
                throw new Error("Classifier exploded");
            }
        });

        // Original dependency error must be preserved instead of classifier error
        await expect(
            breaker2.execute(async () => {
                throw new Error("original dependency error");
            })
        ).rejects.toThrow("original dependency error");

        expect(breaker2.getMetrics().totalFailures).toBe(1);
    });

    test("10. Rolling failure window expires old failures and historyLimit caps retained transitions", async () => {
        let now = 1000;
        const breaker = new CircuitBreaker({
            name: "windowed",
            failureThreshold: 3,
            cooldownMs: 5000,
            failureWindowMs: 1000,
            historyLimit: 2,
            nowFn: () => now
        });

        await expect(breaker.execute(async () => { throw new Error("f1"); })).rejects.toThrow();
        now += 600;
        await expect(breaker.execute(async () => { throw new Error("f2"); })).rejects.toThrow();

        // Advance past f1's window so f1 expires before f3 arrives
        now += 500;
        await expect(breaker.execute(async () => { throw new Error("f3"); })).rejects.toThrow();
        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics().failureCount).toBe(2);

        // One more failure within window trips OPEN
        now += 100;
        await expect(breaker.execute(async () => { throw new Error("f4"); })).rejects.toThrow();
        expect(breaker.getState()).toBe(CIRCUIT_STATES.OPEN);

        // Trigger HALF_OPEN -> OPEN -> reset to exceed historyLimit=2
        now += 5000;
        await expect(breaker.execute(async () => { throw new Error("f5"); })).rejects.toThrow();
        breaker.reset();

        expect(breaker.getMetrics().recentTransitions).toHaveLength(2);
    });

    test("11. reset() clears all metrics, records manual_reset transition, and restores CLOSED", async () => {
        let now = 1000;
        const transitions = [];
        const breaker = new CircuitBreaker({
            name: "resettable",
            failureThreshold: 1,
            cooldownMs: 5000,
            nowFn: () => now,
            onStateChange: (event) => transitions.push(event)
        });

        await expect(breaker.execute(async () => { throw new Error("down"); })).rejects.toThrow();
        await expect(breaker.execute(async () => "blocked")).rejects.toThrow(CircuitBreakerOpenError);

        now += 1000;
        breaker.reset();

        expect(breaker.getState()).toBe(CIRCUIT_STATES.CLOSED);
        expect(breaker.getMetrics()).toMatchObject({
            state: CIRCUIT_STATES.CLOSED,
            failureCount: 0,
            openedAt: null,
            lastResetAt: 2000,
            totalRequests: 0,
            totalSuccesses: 0,
            totalFailures: 0,
            totalRejected: 0
        });
        expect(transitions.map((t) => t.reason)).toEqual([
            "failure_threshold_reached",
            "manual_reset"
        ]);
    });

    test("12. Constructor validates Infinity, NaN, negative bounds, and invalid callback types", () => {
        expect(() => new CircuitBreaker({ cooldownMs: Infinity })).toThrow(RangeError);
        expect(() => new CircuitBreaker({ cooldownMs: NaN })).toThrow(RangeError);
        expect(() => new CircuitBreaker({ cooldownMs: 0 })).toThrow(RangeError);
        expect(() => new CircuitBreaker({ failureWindowMs: Infinity })).toThrow(RangeError);
        expect(() => new CircuitBreaker({ failureWindowMs: -5 })).toThrow(RangeError);
        expect(() => new CircuitBreaker({ historyLimit: -1 })).toThrow(RangeError);
        expect(() => new CircuitBreaker({ onStateChange: "bad" })).toThrow(TypeError);
        expect(() => new CircuitBreaker({ isFailure: "bad" })).toThrow(TypeError);
    });
});
