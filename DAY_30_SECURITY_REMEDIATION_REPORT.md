# FinPay API — Day 30 Security Remediation & Regression Verification Report

**Report Date:** 2026-12-30  
**Scope:** Investigation, debugging, and test remediation following Day 30 security hardening (`F-01` user authorization, `F-02` CORS `Idempotency-Key`, `F-03` mandatory JWT `exp` enforcement) and investigation of the `tests/metrics.middleware.test.js` intermittent privacy assertion failure.  
**Constraint Compliance:** Existing architecture preserved; `middleware/auth.middleware.js`, `middleware/authorization.middleware.js`, `routes/user.routes.js`, `app.js`, database schema, and Redis configuration were kept intact without weakening any security control.

---

## A. Executive Summary

### What Was Broken
1. **Regressions across 5 existing Jest suites (`17` failing tests):** After `verifyJwtHs256()` in `middleware/auth.middleware.js` was hardened (`F-03`) to require a finite numeric `exp` claim, existing test suites (`tests/auth.test.js`, `tests/requestTracing.test.js`, `tests/redisDegradation.test.js`, `tests/pgResilience.test.js`, `tests/transfer.test.js`) generated test JWTs without an `exp` claim (`createToken({ id: 1 })` / `createToken({ id: 0 })`), causing `authenticateToken` to reject them with `401 Invalid or expired token`.
2. **Intermittent failure in `tests/metrics.middleware.test.js` (`1` failing test in the earlier full run):** Test 5 asserted `expect(JSON.stringify(snapshot)).not.toContain("123")` after hitting `/api/v1/transactions/123?page=1`.

### Why It Was Broken
1. **JWT Test Helpers Omitted `exp`:** Prior to `F-03`, `verifyJwtHs256()` only checked expiration when `payload.exp !== undefined`. Legacy test suites relied on that insecure behavior by minting `exp`-less tokens. In `tests/auth.test.js` test `05`, `createToken({ id: 0 })` failed at expiry validation (`"Invalid or expired token"`) before reaching user-ID validation (`"Invalid token payload"`).
2. **Flawed Substring Assertion in Metrics Privacy Test (False Positive, Not Data Leakage):** Inspection of `middleware/metrics.middleware.js` (`resolveRouteTemplate`) and `utils/metrics.js` (`normalizeRouteTemplate`, `getSnapshot`) confirmed that raw account IDs, emails, query strings, headers, and request payloads are **not** stored or exposed in metrics snapshots. The failure occurred because `snapshot.timestamp` (milliseconds), `process.memoryUsage()` (`rss`, `heapUsed`, `heapTotal`, `external`), and calculated latency/rate numbers are dynamic runtime values that can randomly contain the 3-digit substring `"123"` (e.g., `.123Z` or `54123904`).

### What Was Changed
- Updated `createToken(...)` call sites in `tests/auth.test.js`, `tests/requestTracing.test.js`, `tests/redisDegradation.test.js`, `tests/pgResilience.test.js`, and `tests/transfer.test.js` to include `exp: Math.floor(Date.now() / 1000) + 3600` for valid test tokens (and invalid-user-ID test `05`).
- Added 5 dedicated JWT expiry/algorithm security tests (`09`–`13`) in `tests/auth.test.js` covering missing `exp`, string `exp`, `null` `exp`, non-finite `exp` (`Infinity` via JSON `1e309`), and unsupported `alg: "none"`.
- Replaced the flaky `"123"` substring check in `tests/metrics.middleware.test.js` with deterministic, high-entropy privacy and route-normalization assertions (verifying that unique sentinel account IDs, emails, query tokens/passwords, body passwords, Bearer JWTs, and request IDs never appear in `snapshot.routes.entries` or the serialized metrics snapshot).

### Final Security & Test Status
- All scoped security controls (`F-01`, `F-02`, `F-03`) remain strictly enforced.
- All targeted suites (`tests/auth.test.js`, `tests/metrics.middleware.test.js`, `tests/authorization.test.js`) and the complete Jest regression suite passed: **11/11 suites passed, 88/88 tests passed in `4.526 s`**.

---

## B. Root Cause Analysis

### 1. `tests/auth.test.js` (Tests 05, 06, 08) & 4 Other Token-Minting Suites
- **Files & Functions:**
  - `middleware/auth.middleware.js` → `verifyJwtHs256(token, secret)` and `authenticateToken(req, res, next)`
  - `tests/auth.test.js` → `createToken(payload, secret)` (tests `05`, `06`, `08`)
  - `tests/requestTracing.test.js`, `tests/redisDegradation.test.js`, `tests/pgResilience.test.js`, `tests/transfer.test.js` → `beforeEach` `createToken({ id: 1 })`
- **Actual Root Cause:** `verifyJwtHs256()` now throws `Error("Invalid token expiry")` when `typeof payload.exp !== "number" || !Number.isFinite(payload.exp)`, which `authenticateToken` maps to HTTP `401` `{ success: false, message: "Invalid or expired token" }`. All five suites constructed test tokens without `exp`.
- **Why Previous Behavior Was Incorrect:** Before `F-03`, `if (payload.exp !== undefined && Date.now() >= Number(payload.exp) * 1000)` silently skipped expiration validation whenever `exp` was omitted or evaluated `Date.now() >= NaN` (`false`) for non-numeric `exp` values, allowing non-expiring tokens.
- **Why New Implementation Is Correct:** `middleware/auth.middleware.js` enforces finite numeric `exp` unconditionally, while `tests/auth.test.js` (valid tokens + test `05`) and the four sibling suites now supply `exp: Math.floor(Date.now() / 1000) + 3600` for valid-expiry scenarios and dedicated negative tests verify rejection of missing/invalid `exp`.

### 2. `tests/metrics.middleware.test.js` (Test 5 Privacy Assertion)
- **Files & Functions:**
  - `middleware/metrics.middleware.js` → `resolveRouteTemplate(req)`
  - `utils/metrics.js` → `normalizeRouteTemplate(route)`, `getRouteMetrics()`, `getSnapshot()`
  - `tests/metrics.middleware.test.js` → Test 5 (`Integrates with Express, mounted routers, 4xx/5xx responses, and requestTracing without double decrement`)
- **Actual Root Cause:** Confirmed **false positive in the test assertion**, not a privacy leak in application code.
  - `resolveRouteTemplate(req)` resolves `/api/v1/transactions/:accountId` from `req.baseUrl + req.route.path` and `"UNMATCHED"` when `!req.route`, never storing `req.params`, `req.query`, `req.headers`, or `req.body`.
  - `normalizeRouteTemplate(route)` strips query/hash fragments and collapses dynamic raw values (`:id`, `:uuid`, `:email`) if ever passed directly.
  - However, `snapshot` includes `timestamp` (ISO string with milliseconds), `system.node.memory` byte counts (`rss`, `heapUsed`, `heapTotal`, `external`), and computed latency/rate floats—any of which can legitimately contain `"123"`.
- **Why New Test Is Correct:** Instead of checking for a short 3-digit integer `"123"`, test 5 now uses non-colliding sensitive sentinels (9-digit account IDs `987654321` / `876543210`, email `alice.audit@finpay.test`, query secrets, JSON body password, `Authorization: Bearer <jwt>`, and `X-Request-Id`), explicitly asserts exact `Object.keys` and route template shapes in `snapshot.routes.entries`, and asserts none of the sensitive strings appear anywhere in the serialized snapshot.

---

## C. Files Modified

| File | Reason for Modification |
| --- | --- |
| `tests/auth.test.js` | Added `exp: Math.floor(Date.now() / 1000) + 3600` to tests `03`, `05`, `06`, `07`, `08`; added tests `09`–`13` for missing `exp`, string `exp`, `null` `exp`, `Infinity` (`1e309`) `exp`, and unsupported `alg: "none"`. |
| `tests/requestTracing.test.js` | Added `exp: Math.floor(Date.now() / 1000) + 3600` to `beforeEach` test JWT payload. |
| `tests/redisDegradation.test.js` | Added `exp: Math.floor(Date.now() / 1000) + 3600` to `beforeEach` test JWT payload. |
| `tests/pgResilience.test.js` | Added `exp: Math.floor(Date.now() / 1000) + 3600` to `beforeEach` test JWT payload. |
| `tests/transfer.test.js` | Added `exp: Math.floor(Date.now() / 1000) + 3600` to `beforeEach` test JWT payload. |
| `tests/metrics.middleware.test.js` | Replaced collision-prone `"123"` substring assertion with deterministic route-template shape checks and sensitive-sentinel privacy checks (account IDs, email, query params, body password, Bearer JWT, request ID). |

*(No application source files were modified in this remediation pass; `app.js`, `middleware/auth.middleware.js`, `middleware/authorization.middleware.js`, `routes/user.routes.js`, `middleware/metrics.middleware.js`, and `utils/metrics.js` remain as reviewed.)*

---

## D. Security Verification

| Security scenario | Expected result | Actual result | Status |
| --- | --- | --- | --- |
| Missing `exp` claim (`tests/auth.test.js` #09) | HTTP `401` (`Invalid or expired token`) | HTTP `401` (`Invalid or expired token`) | **PASS** |
| String `exp` claim (`tests/auth.test.js` #10) | HTTP `401` (`Invalid or expired token`) | HTTP `401` (`Invalid or expired token`) | **PASS** |
| `null` `exp` claim (`tests/auth.test.js` #11) | HTTP `401` (`Invalid or expired token`) | HTTP `401` (`Invalid or expired token`) | **PASS** |
| Non-finite `exp` (`1e309` → `Infinity`, `tests/auth.test.js` #12) | HTTP `401` (`Invalid or expired token`) | HTTP `401` (`Invalid or expired token`) | **PASS** |
| Expired JWT (`exp` in past, `tests/auth.test.js` #04) | HTTP `401` (`Token expired`) | HTTP `401` (`Token expired`) | **PASS** |
| Valid future `exp` (`tests/auth.test.js` #06, #08) | Passes `authenticateToken` | Reached handler (`404` missing account / `403` wrong owner) | **PASS** |
| Invalid JWT signature (`tests/auth.test.js` #03) | HTTP `401` (`Invalid or expired token`) | HTTP `401` (`Invalid or expired token`) | **PASS** |
| Unsupported JWT algorithm (`alg: "none"`, `tests/auth.test.js` #13) | HTTP `401` (`Invalid or expired token`) | HTTP `401` (`Invalid or expired token`) | **PASS** |
| Invalid user ID (`id: 0` with valid `exp`, `tests/auth.test.js` #05) | HTTP `401` (`Invalid token payload`) | HTTP `401` (`Invalid token payload`) | **PASS** |
| Role-based authorization (`authorizeRoles("admin")`, `tests/authorization.test.js`) | `200`/next for `admin`; `403` for `customer` or missing role/user | Passed all 3 unit checks | **PASS** |
| Owner-or-admin authorization (`authorizeSelfOrAdmin`, `tests/authorization.test.js`) | Next for owner/admin; `403` for other customer; `401` if unauthenticated | Passed all 4 unit checks | **PASS** |
| User routes middleware wiring (`routes/user.routes.js`) | `GET /` uses `authenticateToken` + `authorizeRoles("admin")`; `GET /:id` uses `authenticateToken` + `authorizeSelfOrAdmin` | Verified in `routes/user.routes.js` (L16–30) *(no HTTP route integration test in Jest yet)* | **PASS (Code Inspection)** |
| CORS `allowedHeaders` & preflight (`app.js`, `tests/requestTracing.test.js` #11) | `allowedHeaders` includes `Idempotency-Key` & `X-Request-Id`; `OPTIONS` returns `204` with allow/expose headers | `app.js` L35–40 includes `Idempotency-Key`; test #11 passed (`204`); Day 30 manual preflight confirmed `Idempotency-Key` | **PASS** |
| Metrics sensitive-data privacy (`tests/metrics.middleware.test.js` #5) | Route labels normalized (`:accountId`, `UNMATCHED`); no IDs, emails, passwords, JWTs, query params, or trace IDs in snapshot | Passed all assertions | **PASS** |

---

## E. Regression Test Results

| Command | Scope | Passed | Failed | Total | Duration |
| --- | --- | ---: | ---: | ---: | ---: |
| `npm test -- --runInBand tests/auth.test.js` | Authentication & JWT expiry security | 13 | 0 | 13 | 1.774 s |
| `npm test -- --runInBand tests/metrics.middleware.test.js` | Metrics middleware & privacy verification | 5 | 0 | 5 | 1.146 s |
| `npm test -- --runInBand tests/authorization.test.js` | RBAC & self/admin authorization middleware | 7 | 0 | 7 | 0.497 s |
| `npm test -- --runInBand` | Complete Jest suite (all 11 suites) | **88** | **0** | **88** | **4.526 s** |

**All 11 suites passing in the final full run:**
`tests/requestTracing.test.js`, `tests/redisDegradation.test.js`, `tests/transfer.test.js`, `tests/pgResilience.test.js`, `tests/metrics.middleware.test.js`, `tests/auth.test.js`, `tests/health.test.js`, `tests/circuitBreaker.test.js`, `tests/retry.test.js`, `tests/resilienceIntegration.test.js`, `tests/authorization.test.js`.

---

## F. Remaining Issues

### Confirmed Vulnerabilities / Gaps (Out of Current Remediation Scope, Tracked from Day 30 Audit)
- **Rolled-back concurrent idempotency `500` (`routes/transferRoutes.js` L78–92):** If Request A rolls back after reserving `idempotency_records`, a concurrent Request B waiting on `SELECT ... FOR UPDATE` receives `0` rows and returns `500 Transfer failed`. Also, `idempotency_records` has no TTL cleanup.
- **Missing `trust proxy` & IP-only login limiter (`app.js`, `middleware/rateLimiter.js`):** Behind a reverse proxy/load balancer, `req.ip` collapses to the proxy IP; `loginLimiter` does not include email in the key; `POST /api/v1/users` runs cost-12 `bcrypt.hash` without strict rate limiting or automatic `accounts` creation.
- **PostgreSQL TLS verification disabled (`config/db.js` L7–9):** `ssl: { rejectUnauthorized: false }` skips server certificate validation.
- **Demo/Swagger routes & `/metrics` production policy (`app.js`):** `/api/v1/demo-error` and `/api/v1/demo-*` remain active in `NODE_ENV=production`; `/metrics` is disabled in production and `defaultGetCircuitBreaker()` returns `null`.
- **Worker/Queue shutdown & stub (`jobs/notification.worker.js`, `server.js`):** Worker lacks `SIGINT`/`SIGTERM` `worker.close()`, `server.js` `shutdown()` does not close `notificationQueue`, and `processNotificationJob` is a 2s stub.

### Potential Vulnerabilities / Coverage Gaps
- `tests/authorization.test.js` unit-tests `authorizeRoles` and `authorizeSelfOrAdmin` with mock objects, but there is no Supertest HTTP integration test yet exercising `GET /api/v1/users`, `GET /api/v1/users/:id`, `POST /api/v1/users`, or `POST /api/v1/auth/login` end-to-end through `app.js`.
- `utils/metrics.js` does not yet have a dedicated unit test suite covering circular-buffer wraparounds, `reset()` generation safety, and `maxRoutes` overflow directly.
- `transactions` table has single-column indexes (`idx_transactions_sender`, `idx_transactions_receiver`) without composite `(account, id DESC)` indexes for `OR` + `OFFSET` pagination at high scale.

### Environment-Related Problems
- `config/redis.js` hardcodes `tls: {}`, which works for Upstash TLS but fails if pointed at a plain non-TLS local Redis server.
- `package.json` `"main": "index.js"` references a non-existent file (`server.js` is the real entrypoint).

### Items Requiring Live Infrastructure Testing
- All 11 Jest suites execute against mocked `config/db`, `config/redisClient`, and `jobs/notification.queue`.
- Live Neon PostgreSQL row-lock contention (`FOR UPDATE`), `SET LOCAL statement_timeout` cancellation, live Upstash Redis Lua rate-limit enforcement under concurrency, live BullMQ worker job processing, and real browser CORS preflight against `POST /api/v1/transfers` require testing against running infrastructure.

---

## G. Final Verdict

**PASS — all scoped remediation and tests verified.**

**Evidence:**
- `F-01` (user route authorization), `F-02` (CORS `Idempotency-Key`), and `F-03` (mandatory finite numeric `exp` validation) are all intact and unmodified in production code.
- Legacy test JWT regressions across all 5 affected suites were resolved by adding valid future `exp` claims (`+3600s`) without relaxing `verifyJwtHs256()`.
- Five new security tests in `tests/auth.test.js` explicitly prove rejection of missing, string, `null`, and non-finite (`Infinity`) `exp` values as well as unsupported `alg: "none"`.
- The `tests/metrics.middleware.test.js` privacy false positive was diagnosed and replaced with reliable sentinel-based privacy and route-template assertions.
- The complete Jest regression suite passes cleanly (`11/11` suites, `88/88` tests in `4.526 s`).
