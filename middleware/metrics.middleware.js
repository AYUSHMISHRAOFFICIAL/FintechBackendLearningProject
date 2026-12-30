const { metricsCollector } = require("../utils/metrics");

function normalizePathForExclusion(req) {
    const rawPath =
        typeof req.path === "string" && req.path.length > 0
            ? req.path
            : typeof req.originalUrl === "string"
                ? req.originalUrl.split("?")[0]
                : "/";

    if (rawPath === "/") {
        return "/";
    }

    return rawPath.replace(/\/+$/, "") || "/";
}

/**
 * Resolves a low-cardinality Express route template without retaining
 * raw URLs, query strings, or dynamic path parameter values.
 *
 * Returns "UNMATCHED" when Express did not match a route handler.
 */
function resolveRouteTemplate(req) {
    if (!req || !req.route) {
        return "UNMATCHED";
    }

    const baseUrl = typeof req.baseUrl === "string"
        ? req.baseUrl
        : "";

    const routePath = req.route.path;

    if (typeof routePath === "string") {
        const combined = `${baseUrl}${routePath}`;
        return combined.replace(/\/+$/, "") || "/";
    }

    if (Array.isArray(routePath)) {
        const firstStringPath = routePath.find(
            (entry) => typeof entry === "string"
        );

        if (firstStringPath) {
            const combined = `${baseUrl}${firstStringPath}`;
            return combined.replace(/\/+$/, "") || "/";
        }
    }

    return "UNMATCHED";
}
function createMetricsMiddleware(options = {}) {
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("Metrics middleware options must be an object");
    }

    const collector = options.collector || metricsCollector;
    if (!collector || typeof collector.startRequest !== "function") {
        throw new TypeError("Metrics middleware requires a valid collector");
    }

    const rawExcludePaths = Array.isArray(options.excludePaths)
        ? options.excludePaths
        : ["/metrics"];

    const excludedPaths = new Set(
        rawExcludePaths
            .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
            .map((entry) => {
                const trimmed = entry.trim().split("?")[0];
                return trimmed === "/" ? "/" : trimmed.replace(/\/+$/, "") || "/";
            })
    );

    return function metricsMiddleware(req, res, next) {
        if (excludedPaths.size > 0 && excludedPaths.has(normalizePathForExclusion(req))) {
            return next();
        }

        const tracker = collector.startRequest();
        let settled = false;

        function onFinish() {
            if (settled) {
                return;
            }
            settled = true;

            tracker.complete({
                method: req.method,
                route: resolveRouteTemplate(req),
                statusCode: res.statusCode
            });
        }

        function onClose() {
            if (settled || res.writableFinished) {
                return;
            }
            settled = true;

            tracker.abort();
        }

        res.on("finish", onFinish);
        res.on("close", onClose);

        return next();
    };
}

const metricsMiddleware = createMetricsMiddleware();

module.exports = {
    metricsMiddleware,
    createMetricsMiddleware,
    resolveRouteTemplate
};
