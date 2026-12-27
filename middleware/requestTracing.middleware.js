const crypto = require("crypto");
const logger = require("../utils/logger");
const { runWithRequestContext } = require("../utils/requestContext");

// Strict allowlist for inbound correlation IDs: alphanumeric, dot, underscore, hyphen; max 64 chars.
const VALID_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;

function resolveRequestId(req, trustInboundHeader) {
    if (trustInboundHeader && typeof req.get === "function") {
        const inbound = req.get("X-Request-Id");
        if (typeof inbound === "string" && VALID_REQUEST_ID_PATTERN.test(inbound)) {
            return inbound;
        }
    }

    return crypto.randomUUID();
}

function getSafeRequestPath(req) {
    if (req.route && typeof req.route.path === "string") {
        const fullRoute = `${req.baseUrl || ""}${req.route.path}`;
        return fullRoute || "/";
    }

    const fallbackPath = `${req.baseUrl || ""}${req.path || "/"}`;
    const withoutQuery = fallbackPath.split("?")[0];
    return withoutQuery || "/";
}

function computeDurationMs(startNs) {
    const elapsedNs = process.hrtime.bigint() - startNs;
    return Math.round((Number(elapsedNs) / 1e6) * 100) / 100;
}

function createRequestTracingMiddleware(options = {}) {
    const trustInboundHeader =
        options.trustInboundHeader ??
        (process.env.TRUST_INBOUND_REQUEST_ID !== "false");

    return function requestTracingMiddleware(req, res, next) {
        const requestId = resolveRequestId(req, trustInboundHeader);
        const startNs = process.hrtime.bigint();
        let completedLogged = false;

        req.id = requestId;
        req.requestId = requestId;
        res.setHeader("X-Request-Id", requestId);

        res.on("finish", () => {
            if (completedLogged) {
                return;
            }
            completedLogged = true;

            const statusCode = res.statusCode;
            const durationMs = computeDurationMs(startNs);
            const path = getSafeRequestPath(req);
            const level =
                statusCode >= 500
                    ? "error"
                    : statusCode >= 400
                        ? "warn"
                        : "http";

            logger[level]("HTTP request completed", {
                event: "http_request_completed",
                requestId,
                method: req.method,
                path,
                statusCode,
                durationMs
            });
        });

        res.on("close", () => {
            if (completedLogged || res.writableEnded) {
                return;
            }
            completedLogged = true;

            const durationMs = computeDurationMs(startNs);
            const path = getSafeRequestPath(req);

            logger.warn("HTTP request closed before response finished", {
                event: "http_request_aborted",
                requestId,
                method: req.method,
                path,
                statusCode: res.statusCode,
                durationMs
            });
        });

        return runWithRequestContext({ requestId }, () => next());
    };
}

const requestTracing = createRequestTracingMiddleware();

module.exports = {
    requestTracing,
    createRequestTracingMiddleware,
    resolveRequestId,
    getSafeRequestPath,
    VALID_REQUEST_ID_PATTERN
};
