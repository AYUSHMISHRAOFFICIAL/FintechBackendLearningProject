const { AsyncLocalStorage } = require("async_hooks");

const requestContextStorage = new AsyncLocalStorage();

/**
 * Runs a function within an isolated AsyncLocalStorage request context.
 * Clones the context object so callers cannot share mutable state across requests.
 */
function runWithRequestContext(context, fn) {
    if (typeof fn !== "function") {
        throw new TypeError("runWithRequestContext requires a callback function");
    }

    const safeContext =
        context && typeof context === "object" && !Array.isArray(context)
            ? { ...context }
            : {};

    return requestContextStorage.run(safeContext, fn);
}

function getRequestContext() {
    return requestContextStorage.getStore() || null;
}

function getRequestId() {
    const store = requestContextStorage.getStore();
    return store && typeof store.requestId === "string" ? store.requestId : null;
}

module.exports = {
    runWithRequestContext,
    getRequestContext,
    getRequestId
};
