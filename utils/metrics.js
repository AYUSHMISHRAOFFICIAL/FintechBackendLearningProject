const DEFAULT_SAMPLE_CAPACITY = 1000;
const DEFAULT_MAX_ROUTES = 200;
const DEFAULT_RPS_WINDOW_SECONDS = 60;
const DEFAULT_PG_POOL_MAX = 10;
const MAX_ROUTE_LENGTH = 128;

const UUID_SEGMENT_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT_PATTERN = /^\d+$/;
const LONG_HEX_SEGMENT_PATTERN = /^[0-9a-f]{16,}$/i;
const TOKEN_LIKE_SEGMENT_PATTERN = /^(?=.*\d)[a-zA-Z0-9_-]{20,}$/;

function roundTo(value, decimals) {
    if (!Number.isFinite(value)) {
        return 0;
    }

    const factor = Math.pow(10, decimals);
    return Math.round(value * factor) / factor;
}

function toNonNegativeInt(value, fallback = 0) {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
        return fallback;
    }
    return Math.floor(num);
}

function toPositiveInt(value, fallback) {
    const num = Number(value);
    if (!Number.isInteger(num) || num <= 0) {
        return fallback;
    }
    return num;
}

function normalizeMethod(method) {
    if (typeof method !== "string") {
        return "UNKNOWN";
    }

    const trimmed = method.trim().toUpperCase();
    return /^[A-Z]+$/.test(trimmed) ? trimmed : "UNKNOWN";
}

function normalizeRouteTemplate(route) {
    if (typeof route !== "string") {
        return "UNMATCHED";
    }

    const withoutQuery = route.split("?")[0].split("#")[0].trim();
    if (!withoutQuery || withoutQuery === "UNMATCHED") {
        return "UNMATCHED";
    }

    if (withoutQuery.length > MAX_ROUTE_LENGTH || /\s/.test(withoutQuery) || !withoutQuery.startsWith("/")) {
        return "UNMATCHED";
    }

    if (withoutQuery === "/") {
        return "/";
    }

    const normalizedSegments = withoutQuery
        .replace(/\/+$/, "")
        .split("/")
        .filter((segment, index) => index === 0 || segment.length > 0)
        .map((segment, index) => {
            if (index === 0) {
                return "";
            }
            if (segment.startsWith(":")) {
                return segment;
            }
            if (segment.includes("@")) {
                return ":email";
            }
            if (UUID_SEGMENT_PATTERN.test(segment)) {
                return ":uuid";
            }
            if (NUMERIC_SEGMENT_PATTERN.test(segment) || LONG_HEX_SEGMENT_PATTERN.test(segment) || TOKEN_LIKE_SEGMENT_PATTERN.test(segment)) {
                return ":id";
            }
            return segment;
        });

    return normalizedSegments.join("/") || "/";
}

function normalizeStatusCode(statusCode) {
    const code = Number(statusCode);
    if (!Number.isInteger(code) || code < 100 || code > 599) {
        return 0;
    }
    return code;
}

function calculateNearestRankPercentile(sortedSamples, percentile) {
    if (!Array.isArray(sortedSamples) || sortedSamples.length === 0) {
        return 0;
    }

    const rank = Math.ceil((percentile / 100) * sortedSamples.length);
    const index = Math.min(sortedSamples.length - 1, Math.max(0, rank - 1));
    return roundTo(sortedSamples[index], 2);
}

function defaultGetPool() {
    try {
        return require("../config/db");
    } catch {
        return null;
    }
}

function defaultGetRedis() {
    try {
        return require("../config/redisClient");
    } catch {
        return null;
    }
}

function defaultGetCircuitBreaker() {
    return null;
}

function readPostgresSnapshot(getPool) {
    let pool = null;
    try {
        pool = typeof getPool === "function" ? getPool() : null;
    } catch {
        pool = null;
    }

    const totalConnections = toNonNegativeInt(pool?.totalCount, 0);
    const idleConnections = toNonNegativeInt(pool?.idleCount, 0);
    const waitingRequests = toNonNegativeInt(pool?.waitingCount, 0);
    const activeConnections = Math.max(0, totalConnections - idleConnections);
    const maxConnections = toPositiveInt(pool?.options?.max, DEFAULT_PG_POOL_MAX);
    const utilizationPercent = roundTo(
        Math.min(100, (activeConnections / maxConnections) * 100),
        2
    );

    return {
        totalConnections,
        idleConnections,
        waitingRequests,
        activeConnections,
        maxConnections,
        utilizationPercent
    };
}

function readRedisSnapshot(getRedis) {
    let client = null;
    try {
        client = typeof getRedis === "function" ? getRedis() : null;
    } catch {
        client = null;
    }

    const status =
        client && typeof client.status === "string" && client.status.trim().length > 0
            ? client.status.trim()
            : "unknown";

    return { status };
}

function readCircuitBreakerSnapshot(getCircuitBreaker) {
    try {
        const breaker =
            typeof getCircuitBreaker === "function" ? getCircuitBreaker() : null;

        if (!breaker || typeof breaker.getMetrics !== "function") {
            return null;
        }

        const metrics = breaker.getMetrics();
        if (!metrics || typeof metrics !== "object") {
            return null;
        }

        return {
            name: typeof metrics.name === "string" ? metrics.name : "unknown",
            state: typeof metrics.state === "string" ? metrics.state : "UNKNOWN",
            failureCount: toNonNegativeInt(metrics.failureCount, 0),
            failureThreshold: toNonNegativeInt(metrics.failureThreshold, 0),
            cooldownMs: toNonNegativeInt(metrics.cooldownMs, 0),
            halfOpenInFlight: toNonNegativeInt(metrics.halfOpenInFlight, 0),
            halfOpenSuccesses: toNonNegativeInt(metrics.halfOpenSuccesses, 0),
            totalRequests: toNonNegativeInt(metrics.totalRequests, 0),
            totalSuccesses: toNonNegativeInt(metrics.totalSuccesses, 0),
            totalFailures: toNonNegativeInt(metrics.totalFailures, 0),
            totalRejected: toNonNegativeInt(metrics.totalRejected, 0),
            openedAt: metrics.openedAt ?? null,
            lastTransitionAt: metrics.lastTransitionAt ?? null,
            lastResetAt: metrics.lastResetAt ?? null
        };
    } catch {
        return null;
    }
}

/**
 * Creates a dependency-free, in-memory HTTP and system metrics collector.
 *
 * Latency percentiles (p50, p95, p99) are computed from a bounded circular
 * buffer of the most recent completed requests (default capacity: 1000) rather
 * than unlimited lifetime history.
 *
 * @param {Object} [options]
 * @param {number} [options.sampleCapacity=1000] Max recent duration samples kept in circular buffer.
 * @param {number} [options.maxRoutes=200] Max distinct (method, route, statusCode) entries retained.
 * @param {number} [options.rpsWindowSeconds=60] Rolling window size in seconds for recent RPS.
 * @param {() => number} [options.nowFn=Date.now] Wall-clock millisecond provider.
 * @param {() => bigint} [options.hrtimeFn=process.hrtime.bigint] High-resolution nanosecond clock.
 * @param {() => number} [options.uptimeFn=process.uptime] Process uptime provider in seconds.
 * @param {() => NodeJS.MemoryUsage} [options.memoryUsageFn=process.memoryUsage] Process memory provider.
 * @param {() => Object|null} [options.getPool] PostgreSQL pool provider.
 * @param {() => Object|null} [options.getRedis] Redis client provider.
 * @param {() => Object|null} [options.getCircuitBreaker] Circuit breaker provider.
 */
function createMetricsCollector(options = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("Metrics collector options must be an object");
    }

    const {
        sampleCapacity = DEFAULT_SAMPLE_CAPACITY,
        maxRoutes = DEFAULT_MAX_ROUTES,
        rpsWindowSeconds = DEFAULT_RPS_WINDOW_SECONDS,
        nowFn = Date.now,
        hrtimeFn = process.hrtime.bigint,
        uptimeFn = process.uptime,
        memoryUsageFn = process.memoryUsage,
        getPool = defaultGetPool,
        getRedis = defaultGetRedis,
        getCircuitBreaker = defaultGetCircuitBreaker
    } = options;

    if (!Number.isInteger(sampleCapacity) || sampleCapacity < 1) {
        throw new RangeError("sampleCapacity must be an integer >= 1");
    }
    if (!Number.isInteger(maxRoutes) || maxRoutes < 1) {
        throw new RangeError("maxRoutes must be an integer >= 1");
    }
    if (!Number.isInteger(rpsWindowSeconds) || rpsWindowSeconds < 1) {
        throw new RangeError("rpsWindowSeconds must be an integer >= 1");
    }
    if (typeof nowFn !== "function") {
        throw new TypeError("nowFn must be a function");
    }
    if (typeof hrtimeFn !== "function") {
        throw new TypeError("hrtimeFn must be a function");
    }
    if (typeof uptimeFn !== "function") {
        throw new TypeError("uptimeFn must be a function");
    }
    if (typeof memoryUsageFn !== "function") {
        throw new TypeError("memoryUsageFn must be a function");
    }

    let generation = 0;
    let createdAtNs = hrtimeFn();

    // Counters
    let totalRequests = 0;
    let totalErrors = 0;
    let totalClientErrors = 0;
    let abortedRequests = 0;

    // Gauges
    let activeRequests = 0;
    let peakActiveRequests = 0;

    // Latency aggregates + bounded circular buffer for recent samples
    let durationCount = 0;
    let durationSumMs = 0;
    let sampleBuffer = new Array(sampleCapacity);
    let sampleWriteIndex = 0;
    let sampleCount = 0;

    // Fixed-size 1-second ring buffer for rolling rpsLast60s (no timers, O(1) memory)
    let rpsBuckets = Array.from({ length: rpsWindowSeconds }, () => ({
        epochSec: -1,
        count: 0
    }));

    // Bounded route statistics map keyed by "METHOD routeTemplate statusCode"
    const routeStats = new Map();
    let routeOverflowCount = 0;

    function computeElapsedMs(startNs) {
        const endNs = hrtimeFn();
        const diffNs = endNs >= startNs ? endNs - startNs : 0n;
        return roundTo(Number(diffNs) / 1e6, 2);
    }

    function recordDurationSample(durationMs) {
        const safeDuration =
            typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
                ? roundTo(durationMs, 2)
                : 0;

        durationCount += 1;
        durationSumMs += safeDuration;

        sampleBuffer[sampleWriteIndex] = safeDuration;
        sampleWriteIndex = (sampleWriteIndex + 1) % sampleCapacity;
        if (sampleCount < sampleCapacity) {
            sampleCount += 1;
        }

        return safeDuration;
    }

    function recordRpsBucket() {
        const currentSec = Math.floor(nowFn() / 1000);
        const index = ((currentSec % rpsWindowSeconds) + rpsWindowSeconds) % rpsWindowSeconds;
        const bucket = rpsBuckets[index];

        if (bucket.epochSec !== currentSec) {
            bucket.epochSec = currentSec;
            bucket.count = 0;
        }

        bucket.count += 1;
    }

    function recordRouteStat(method, route, statusCode, durationMs) {
        const safeMethod = normalizeMethod(method);
        const safeRoute = normalizeRouteTemplate(route);
        const safeStatus = normalizeStatusCode(statusCode);
        const key = `${safeMethod} ${safeRoute} ${safeStatus}`;

        const existing = routeStats.get(key);
        if (existing) {
            existing.count += 1;
            existing.durationSumMs += durationMs;
            return;
        }

        if (routeStats.size < maxRoutes) {
            routeStats.set(key, {
                method: safeMethod,
                route: safeRoute,
                statusCode: safeStatus,
                count: 1,
                durationSumMs: durationMs
            });
            return;
        }

        routeOverflowCount += 1;
    }

    function decrementActiveRequests() {
        if (activeRequests > 0) {
            activeRequests -= 1;
        }
    }

    function resolveDurationMs(explicitDurationMs, startNs) {
        if (
            typeof explicitDurationMs === "number" &&
            Number.isFinite(explicitDurationMs) &&
            explicitDurationMs >= 0
        ) {
            return roundTo(explicitDurationMs, 2);
        }

        if (typeof startNs === "bigint") {
            return computeElapsedMs(startNs);
        }

        return 0;
    }

    function applyCompletedRecord(details = {}, startNs = null, fromActiveRequest = false) {
        const statusCode = normalizeStatusCode(details.statusCode);
        const durationMs = resolveDurationMs(details.durationMs, startNs);

        if (fromActiveRequest) {
            decrementActiveRequests();
        }

        totalRequests += 1;

        if (statusCode >= 500) {
            totalErrors += 1;
        } else if (statusCode >= 400) {
            totalClientErrors += 1;
        }

        const safeDuration = recordDurationSample(durationMs);
        recordRpsBucket();
        recordRouteStat(details.method, details.route, statusCode, safeDuration);

        return true;
    }

    function applyAbortedRecord(fromActiveRequest = false) {
        if (fromActiveRequest) {
            decrementActiveRequests();
        }

        abortedRequests += 1;
        return true;
    }

    /**
     * Begins tracking an in-flight request without retaining request/response objects.
     * Returned handle enforces single settlement across complete/abort calls.
     */
    function startRequest() {
        const startNs = hrtimeFn();
        const trackerGeneration = generation;
        let settled = false;

        activeRequests += 1;
        if (activeRequests > peakActiveRequests) {
            peakActiveRequests = activeRequests;
        }

        const tracker = {
            getElapsedMs() {
                return computeElapsedMs(startNs);
            },

            isSettled() {
                return settled;
            },

            complete(details = {}) {
                if (settled) {
                    return false;
                }
                settled = true;

                // Ignore trackers started before reset() so stale requests
                // cannot pollute the new generation's counters or gauges.
                if (trackerGeneration !== generation) {
                    return false;
                }

                return applyCompletedRecord(details, startNs, true);
            },

            abort() {
                if (settled) {
                    return false;
                }
                settled = true;

                if (trackerGeneration !== generation) {
                    return false;
                }

                return applyAbortedRecord(true);
            },

            _settleCompleted(details = {}) {
                return tracker.complete(details);
            },

            _settleAborted() {
                return tracker.abort();
            }
        };

        return tracker;
    }

    function isTrackerHandle(value) {
        return Boolean(
            value &&
            typeof value === "object" &&
            typeof value._settleCompleted === "function" &&
            typeof value._settleAborted === "function"
        );
    }

    /**
     * Records a completed HTTP request. Accepts either `(tracker, details)` from
     * `startRequest()` (preventing duplicate recording) or `(details)` directly.
     */
    function recordCompleted(trackerOrDetails = {}, maybeDetails = {}) {
        if (isTrackerHandle(trackerOrDetails)) {
            return trackerOrDetails._settleCompleted(maybeDetails || {});
        }

        return applyCompletedRecord(trackerOrDetails || {}, null, false);
    }

    /**
     * Records an aborted HTTP request. Accepts either `tracker` from `startRequest()`
     * (preventing duplicate recording) or no argument for direct counting.
     */
    function recordAborted(tracker) {
        if (isTrackerHandle(tracker)) {
            return tracker._settleAborted();
        }

        return applyAbortedRecord(false);
    }

    function getRpsMetrics() {
        const rawElapsedNs = hrtimeFn() - createdAtNs;
        const elapsedSeconds =
            typeof rawElapsedNs === "bigint" && rawElapsedNs > 0n
                ? Number(rawElapsedNs) / 1e9
                : 0;

        const averageRps =
            Number.isFinite(elapsedSeconds) && elapsedSeconds > 0
                ? roundTo(totalRequests / elapsedSeconds, 4)
                : 0;

        const currentSec = Math.floor(nowFn() / 1000);
        const minSec = currentSec - (rpsWindowSeconds - 1);
        let windowCount = 0;

        for (let i = 0; i < rpsBuckets.length; i += 1) {
            const bucket = rpsBuckets[i];
            if (bucket.epochSec >= minSec && bucket.epochSec <= currentSec) {
                windowCount += bucket.count;
            }
        }

        const rpsLast60s = roundTo(windowCount / rpsWindowSeconds, 4);

        return {
            elapsedSeconds: roundTo(elapsedSeconds, 2),
            averageRps,
            rpsLast60s
        };
    }

    function getLatencyMetrics() {
        const activeSamples = sampleBuffer.slice(0, sampleCount);
        const sortedSamples = activeSamples.slice().sort((a, b) => a - b);

        const averageLatencyMs =
            durationCount > 0 ? roundTo(durationSumMs / durationCount, 2) : 0;

        return {
            durationCount,
            durationSumMs: roundTo(durationSumMs, 2),
            averageLatencyMs,
            p50: calculateNearestRankPercentile(sortedSamples, 50),
            p95: calculateNearestRankPercentile(sortedSamples, 95),
            p99: calculateNearestRankPercentile(sortedSamples, 99),
            sampleCount,
            sampleCapacity,
            percentilesScope: "recent_bounded_sample"
        };
    }

    function getRouteMetrics() {
        const entries = [];

        for (const stat of routeStats.values()) {
            entries.push({
                method: stat.method,
                route: stat.route,
                statusCode: stat.statusCode,
                count: stat.count,
                averageLatencyMs:
                    stat.count > 0 ? roundTo(stat.durationSumMs / stat.count, 2) : 0
            });
        }

        entries.sort((a, b) => {
            if (a.route !== b.route) {
                return a.route.localeCompare(b.route);
            }
            if (a.method !== b.method) {
                return a.method.localeCompare(b.method);
            }
            return a.statusCode - b.statusCode;
        });

        return {
            maxRoutes,
            trackedRoutes: entries.length,
            overflowCount: routeOverflowCount,
            entries
        };
    }

    function getSnapshot() {
        const memory = memoryUsageFn();
        const rps = getRpsMetrics();
        const latency = getLatencyMetrics();
        const routes = getRouteMetrics();

        const errorRate4xx =
            totalRequests > 0 ? roundTo(totalClientErrors / totalRequests, 4) : 0;
        const errorRate5xx =
            totalRequests > 0 ? roundTo(totalErrors / totalRequests, 4) : 0;

        return {
            timestamp: new Date(nowFn()).toISOString(),
            counters: {
                totalRequests,
                totalErrors,
                totalClientErrors,
                abortedRequests
            },
            gauges: {
                activeRequests,
                peakActiveRequests
            },
            rates: {
                averageRps: rps.averageRps,
                rpsLast60s: rps.rpsLast60s,
                errorRate4xx,
                errorRate5xx,
                elapsedSeconds: rps.elapsedSeconds
            },
            latency,
            routes,
            system: {
                node: {
                    uptimeSeconds: roundTo(Number(uptimeFn()) || 0, 2),
                    memory: {
                        rss: toNonNegativeInt(memory?.rss, 0),
                        heapUsed: toNonNegativeInt(memory?.heapUsed, 0),
                        heapTotal: toNonNegativeInt(memory?.heapTotal, 0),
                        external: toNonNegativeInt(memory?.external, 0)
                    }
                },
                postgres: readPostgresSnapshot(getPool),
                redis: readRedisSnapshot(getRedis),
                circuitBreaker: readCircuitBreakerSnapshot(getCircuitBreaker)
            }
        };
    }

    function reset() {
        generation += 1;
        createdAtNs = hrtimeFn();

        totalRequests = 0;
        totalErrors = 0;
        totalClientErrors = 0;
        abortedRequests = 0;

        activeRequests = 0;
        peakActiveRequests = 0;

        durationCount = 0;
        durationSumMs = 0;
        sampleBuffer = new Array(sampleCapacity);
        sampleWriteIndex = 0;
        sampleCount = 0;

        rpsBuckets = Array.from({ length: rpsWindowSeconds }, () => ({
            epochSec: -1,
            count: 0
        }));

        routeStats.clear();
        routeOverflowCount = 0;
    }

    return {
        startRequest,
        recordCompleted,
        recordAborted,
        getSnapshot,
        reset
    };
}

const defaultMetricsCollector = createMetricsCollector();

module.exports = {
    createMetricsCollector,
    metricsCollector: defaultMetricsCollector,
    defaultMetricsCollector,
    DEFAULT_SAMPLE_CAPACITY,
    DEFAULT_MAX_ROUTES,
    DEFAULT_RPS_WINDOW_SECONDS
};
