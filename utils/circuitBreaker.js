const logger = require("./logger");

const CIRCUIT_STATES = Object.freeze({
    CLOSED: "CLOSED",
    OPEN: "OPEN",
    HALF_OPEN: "HALF_OPEN"
});

class CircuitBreakerOpenError extends Error {
    constructor(breakerName, state) {
        super(`Circuit breaker '${breakerName}' is ${state}`);
        this.name = "CircuitBreakerOpenError";
        this.code = "CIRCUIT_OPEN";
        this.statusCode = 503;
        this.breakerName = breakerName;
        this.circuitState = state;
        this.isTransient = false;
    }
}

class CircuitBreaker {
    /**
     * @param {Object} [options]
     * @param {string} [options.name="default"]
     * @param {number} [options.failureThreshold=5]
     * @param {number} [options.cooldownMs=30000]
     * @param {number} [options.successThreshold=1]
     * @param {number} [options.halfOpenMaxConcurrent=1] FinPay default is 1 probe at a time for predictable recovery.
     * @param {number|null} [options.failureWindowMs=null] Optional rolling failure window in ms; null uses consecutive failure counting.
     * @param {number} [options.historyLimit=50] Maximum transition history entries retained in memory.
     * @param {(error: Error) => boolean} [options.isFailure] Predicate deciding whether an error reflects dependency health.
     *   Callers should exclude permanent validation/application errors (e.g., 4xx) unrelated to dependency health.
     * @param {() => number} [options.nowFn=Date.now]
     * @param {((event: Object) => void)|null} [options.onStateChange=null]
     */
    constructor(options = {}) {
        if (options === null || typeof options !== "object" || Array.isArray(options)) {
            throw new TypeError("CircuitBreaker options must be an object");
        }

        const {
            name = "default",
            failureThreshold = 5,
            cooldownMs = 30000,
            successThreshold = 1,
            halfOpenMaxConcurrent = 1,
            failureWindowMs = null,
            historyLimit = 50,
            isFailure = () => true,
            nowFn = Date.now,
            onStateChange = null
        } = options;

        if (typeof name !== "string" || name.trim().length === 0) {
            throw new TypeError("CircuitBreaker name must be a non-empty string");
        }
        if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
            throw new RangeError("failureThreshold must be an integer >= 1");
        }
        if (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs <= 0) {
            throw new RangeError("cooldownMs must be a finite number > 0");
        }
        if (!Number.isInteger(successThreshold) || successThreshold < 1) {
            throw new RangeError("successThreshold must be an integer >= 1");
        }
        if (!Number.isInteger(halfOpenMaxConcurrent) || halfOpenMaxConcurrent < 1) {
            throw new RangeError("halfOpenMaxConcurrent must be an integer >= 1");
        }
        if (
            failureWindowMs !== null &&
            (typeof failureWindowMs !== "number" || !Number.isFinite(failureWindowMs) || failureWindowMs <= 0)
        ) {
            throw new RangeError("failureWindowMs must be a finite number > 0 or null");
        }
        if (!Number.isInteger(historyLimit) || historyLimit < 0) {
            throw new RangeError("historyLimit must be an integer >= 0");
        }
        if (typeof isFailure !== "function") {
            throw new TypeError("isFailure must be a function");
        }
        if (typeof nowFn !== "function") {
            throw new TypeError("nowFn must be a function");
        }
        if (onStateChange !== null && typeof onStateChange !== "function") {
            throw new TypeError("onStateChange must be a function or null");
        }

        this.name = name.trim();
        this.failureThreshold = failureThreshold;
        this.cooldownMs = cooldownMs;
        this.successThreshold = successThreshold;
        this.halfOpenMaxConcurrent = halfOpenMaxConcurrent;
        this.failureWindowMs = failureWindowMs;
        this.historyLimit = historyLimit;
        this.isFailure = isFailure;
        this.nowFn = nowFn;
        this.onStateChange = onStateChange;

        this.state = CIRCUIT_STATES.CLOSED;
        this.failureCount = 0;
        this.failureTimestamps = [];
        this.halfOpenSuccesses = 0;
        this.halfOpenInFlight = 0;
        this.halfOpenEpoch = 0;
        this.lastClosedEpoch = null;
        this.openedAt = null;
        this.lastTransitionAt = null;
        this.lastResetAt = null;
        this.transitions = [];

        this.totalRequests = 0;
        this.totalSuccesses = 0;
        this.totalFailures = 0;
        this.totalRejected = 0;
    }

    _recordTransition(fromState, toState, reason) {
        const timestamp = this.nowFn();
        this.lastTransitionAt = timestamp;

        const transitionEvent = {
            name: this.name,
            from: fromState,
            to: toState,
            reason,
            failureCount: this.failureCount,
            timestamp
        };

        if (this.historyLimit > 0) {
            this.transitions.push(transitionEvent);
            while (this.transitions.length > this.historyLimit) {
                this.transitions.shift();
            }
        }

        const logLevel = toState === CIRCUIT_STATES.OPEN ? "warn" : "info";
        logger[logLevel]("Circuit breaker state transition", {
            event: "circuit_breaker_transition",
            breaker: this.name,
            fromState,
            toState,
            reason,
            failureCount: this.failureCount
        });

        if (this.onStateChange) {
            try {
                this.onStateChange(transitionEvent);
            } catch (callbackError) {
                logger.warn("onStateChange callback failed; continuing execution", {
                    event: "circuit_breaker_callback_error",
                    breaker: this.name,
                    fromState,
                    toState,
                    errorMessage: callbackError.message
                });
            }
        }
    }

    _transition(toState, reason) {
        if (this.state === toState) {
            return;
        }

        const fromState = this.state;
        this.state = toState;
        this._recordTransition(fromState, toState, reason);
    }

    _pruneFailureWindow(now) {
        if (this.failureWindowMs === null) {
            return;
        }

        const cutoff = now - this.failureWindowMs;
        while (this.failureTimestamps.length > 0 && this.failureTimestamps[0] <= cutoff) {
            this.failureTimestamps.shift();
        }
        this.failureCount = this.failureTimestamps.length;
    }

    _evaluateOpenState() {
        if (this.state !== CIRCUIT_STATES.OPEN) {
            return;
        }

        const elapsed = this.nowFn() - this.openedAt;
        if (elapsed >= this.cooldownMs) {
            this.halfOpenSuccesses = 0;
            this.halfOpenInFlight = 0;
            this.halfOpenEpoch += 1;
            this.lastClosedEpoch = null;
            this._transition(CIRCUIT_STATES.HALF_OPEN, "cooldown_elapsed");
        }
    }

    _evaluateIsFailure(error) {
        try {
            return Boolean(this.isFailure(error));
        } catch (classifierError) {
            logger.error("isFailure classifier failed; preserving original dependency error", {
                event: "circuit_breaker_classifier_error",
                breaker: this.name,
                errorMessage: classifierError.message
            });
            return true;
        }
    }

    async execute(fn) {
        if (typeof fn !== "function") {
            throw new TypeError("CircuitBreaker.execute requires a function");
        }

        this.totalRequests += 1;
        this._evaluateOpenState();

        if (this.state === CIRCUIT_STATES.OPEN) {
            this.totalRejected += 1;
            throw new CircuitBreakerOpenError(this.name, this.state);
        }

        const isHalfOpenProbe = this.state === CIRCUIT_STATES.HALF_OPEN;
        const probeEpoch = isHalfOpenProbe ? this.halfOpenEpoch : null;

        if (isHalfOpenProbe) {
            if (this.halfOpenInFlight >= this.halfOpenMaxConcurrent) {
                this.totalRejected += 1;
                throw new CircuitBreakerOpenError(this.name, this.state);
            }
            this.halfOpenInFlight += 1;
        }

        try {
            const result = await fn();
            this._onSuccess(isHalfOpenProbe, probeEpoch);
            return result;
        } catch (error) {
            this._onError(error, isHalfOpenProbe, probeEpoch);
            throw error;
        } finally {
            if (isHalfOpenProbe && this.halfOpenInFlight > 0) {
                this.halfOpenInFlight -= 1;
            }
        }
    }

    _onSuccess(wasHalfOpenProbe, probeEpoch) {
        this.totalSuccesses += 1;

        if (wasHalfOpenProbe) {
            if (
                this.state === CIRCUIT_STATES.HALF_OPEN &&
                probeEpoch === this.halfOpenEpoch
            ) {
                this.halfOpenSuccesses += 1;
                if (this.halfOpenSuccesses >= this.successThreshold) {
                    this.failureCount = 0;
                    this.failureTimestamps = [];
                    this.halfOpenSuccesses = 0;
                    this.openedAt = null;
                    this.lastClosedEpoch = probeEpoch;
                    this._transition(CIRCUIT_STATES.CLOSED, "recovery_probe_succeeded");
                }
            }
            return;
        }

        if (this.state === CIRCUIT_STATES.CLOSED) {
            this.failureCount = 0;
            this.failureTimestamps = [];
            this.lastClosedEpoch = null;
        }
    }

    _onError(error, wasHalfOpenProbe, probeEpoch) {
        if (!this._evaluateIsFailure(error)) {
            return;
        }

        this.totalFailures += 1;
        const now = this.nowFn();

        if (wasHalfOpenProbe) {
            // Reopen if still in the same HALF_OPEN epoch OR if another probe from the
            // same batch prematurely closed the circuit before this concurrent probe finished.
            const activeHalfOpen =
                this.state === CIRCUIT_STATES.HALF_OPEN &&
                probeEpoch === this.halfOpenEpoch;
            const concurrentBatchClosed =
                this.state === CIRCUIT_STATES.CLOSED &&
                this.lastClosedEpoch === probeEpoch;

            if (activeHalfOpen || concurrentBatchClosed) {
                this.halfOpenSuccesses = 0;
                this.halfOpenEpoch += 1;
                this.lastClosedEpoch = null;
                this.openedAt = now;
                this._transition(
                    CIRCUIT_STATES.OPEN,
                    concurrentBatchClosed
                        ? "concurrent_half_open_probe_failed"
                        : "recovery_probe_failed"
                );
            }
            return;
        }

        if (this.state === CIRCUIT_STATES.CLOSED) {
            if (this.failureWindowMs !== null) {
                this.failureTimestamps.push(now);
                this._pruneFailureWindow(now);
            } else {
                this.failureCount += 1;
            }

            if (this.failureCount >= this.failureThreshold) {
                this.openedAt = now;
                this._transition(CIRCUIT_STATES.OPEN, "failure_threshold_reached");
            }
        }
    }

    getState() {
        this._evaluateOpenState();
        return this.state;
    }

    getMetrics() {
        const state = this.getState();
        if (state === CIRCUIT_STATES.CLOSED && this.failureWindowMs !== null) {
            this._pruneFailureWindow(this.nowFn());
        }

        return {
            name: this.name,
            state,
            failureCount: this.failureCount,
            failureThreshold: this.failureThreshold,
            failureWindowMs: this.failureWindowMs,
            cooldownMs: this.cooldownMs,
            halfOpenInFlight: this.halfOpenInFlight,
            halfOpenSuccesses: this.halfOpenSuccesses,
            openedAt: this.openedAt,
            lastTransitionAt: this.lastTransitionAt,
            lastResetAt: this.lastResetAt,
            totalRequests: this.totalRequests,
            totalSuccesses: this.totalSuccesses,
            totalFailures: this.totalFailures,
            totalRejected: this.totalRejected,
            historyLimit: this.historyLimit,
            recentTransitions: [...this.transitions]
        };
    }

    reset() {
        const previousState = this.state;
        const now = this.nowFn();

        this.state = CIRCUIT_STATES.CLOSED;
        this.failureCount = 0;
        this.failureTimestamps = [];
        this.halfOpenSuccesses = 0;
        this.halfOpenInFlight = 0;
        this.halfOpenEpoch += 1;
        this.lastClosedEpoch = null;
        this.openedAt = null;
        this.lastResetAt = now;

        this.totalRequests = 0;
        this.totalSuccesses = 0;
        this.totalFailures = 0;
        this.totalRejected = 0;

        if (previousState !== CIRCUIT_STATES.CLOSED) {
            this._recordTransition(previousState, CIRCUIT_STATES.CLOSED, "manual_reset");
        } else {
            logger.info("Circuit breaker reset", {
                event: "circuit_breaker_reset",
                breaker: this.name,
                state: this.state
            });
        }
    }
}

module.exports = {
    CircuitBreaker,
    CircuitBreakerOpenError,
    CIRCUIT_STATES
};
