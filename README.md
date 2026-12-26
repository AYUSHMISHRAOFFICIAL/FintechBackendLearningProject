# FinPay — Resilient FinTech Backend API

> Building a production-oriented financial backend with Node.js, Express, PostgreSQL, Redis, authentication, transaction processing, performance optimization, and distributed-systems resilience.

**Project:** FinPay  
**Focus:** Backend Engineering · FinTech · Distributed Systems · Database Performance · Reliability Engineering  
**Development approach:** Day-based engineering streak  
**Current documented milestone:** Day 26

---

## 1. Project Overview

FinPay is a backend-focused FinTech application designed to explore the engineering challenges involved in building reliable financial services.

The project goes beyond basic CRUD APIs. It focuses on the underlying systems that make a financial backend dependable:

- Secure user authentication and authorization.
- PostgreSQL-backed financial data management.
- Transaction processing and database consistency.
- Idempotent API operations.
- Redis-powered caching and rate limiting.
- Database connection pooling and query optimization.
- Retry mechanisms and circuit breakers.
- Graceful degradation when infrastructure dependencies fail.
- Structured logging, monitoring, and API testing.

The primary engineering objective is to understand not just how to build backend functionality, but how to make it behave correctly under failures, concurrency, and changing infrastructure conditions.

---

## 2. Technology Stack

| Technology | Purpose |
|---|---|
| Node.js | Backend runtime |
| Express.js | REST API framework |
| PostgreSQL | Relational database |
| Neon | Managed PostgreSQL infrastructure |
| Redis | Caching, rate limiting, resilience |
| Upstash Redis | Managed Redis infrastructure |
| ioredis | Redis client |
| JSON Web Tokens | Authentication |
| bcrypt | Password hashing |
| pg | PostgreSQL client and connection pooling |
| Jest | Automated testing |
| Postman | API and runtime verification |
| Git & GitHub | Version control |

---

## 3. System Architecture

FinPay follows a modular backend architecture in which different components handle authentication, financial operations, persistence, caching, and resilience.

### High-level architecture

```text
                    CLIENT
                      |
                      v
                EXPRESS SERVER
                      |
              MIDDLEWARE LAYER
                      |
        +-------------+-------------+
        |             |             |
        v             v             v
   Authentication  Rate Limiter   Validation
        |             |             |
        +-------------+-------------+
                      |
                      v
                 API ROUTES
                      |
        +-------------+-------------+
        |             |             |
        v             v             v
    Auth APIs    Transfer APIs   Transaction APIs
        |             |             |
        v             v             v
      USERS       POSTGRESQL      CACHE LAYER
                      |             |
                      |             v
                      |           REDIS
                      |             |
                      +-------------+
                            |
                            v
                     API RESPONSE
```

### Infrastructure responsibilities

**PostgreSQL**
- Persistent user and account information.
- Transaction records.
- Financial data consistency.
- Read-only transaction-history queries.

**Redis**
- Transaction-history caching.
- API rate limiting.
- Cache invalidation.
- Circuit-breaker-protected optional cache operations.

**Express**
- HTTP request handling.
- Authentication middleware.
- Validation and authorization.
- Error handling and API responses.

---

## 4. Backend Features Implemented

### 4.1 Authentication and Authorization

Implemented JWT-based authentication.

Key functionality:
- User login through REST APIs.
- Password verification using bcrypt.
- JWT generation.
- Bearer-token authentication middleware.
- Protected endpoints.
- Authentication-aware account ownership checks.

**Login endpoint**

```http
POST /api/v1/auth/login
```

Example request:

```json
{
  "email": "your-test-user-email",
  "password": "your-test-password"
}
```

Authentication uses:

```http
Authorization: Bearer <JWT_TOKEN>
```

The application also implements login rate limiting.

Previously verified configuration:

| Parameter | Value |
|---|---:|
| Login rate limit | 5 requests |
| Time window | 60 seconds |
| JWT expiry | 3600 seconds |

A previously tested login flow successfully generated a JWT with a 3600-second expiry.

---

### 4.2 Financial Transfer Processing

Implemented a transaction-processing flow using PostgreSQL transactions.

Key mechanisms:

- Database transaction boundaries.
- Explicit transaction commit and rollback.
- Row-level locking using `FOR UPDATE`.
- Financial input validation.
- Idempotency-key enforcement.
- Request-payload hashing.
- Duplicate-operation protection.
- Post-commit Redis cache invalidation.

**Transfer endpoint**

```http
POST /api/v1/transfers
```

Important implementation principles:

1. Validate sender, receiver, and amount.
2. Require an idempotency key.
3. Verify the request payload.
4. Lock relevant account rows.
5. Execute financial database operations within a transaction.
6. Commit only when the operation succeeds.
7. Roll back on failure.
8. Perform cache invalidation after successful commit.

**Idempotency behavior**

The implementation uses an idempotency key to prevent accidental duplicate financial operations.

A request using the same key with a different payload is rejected with HTTP 409.

**Important reliability decision:**

Financial transfers are deliberately excluded from automatic retry mechanisms.

Retrying a financial write without carefully designed transaction semantics can result in duplicate operations or inconsistent financial state.

For this reason, automatic retry is restricted to safe read-only database operations and appropriate infrastructure checks.

---

### 4.3 Transaction History API

Implemented paginated transaction-history retrieval with account ownership verification.

**Endpoint**

```http
GET /api/v1/transactions/:accountId?page=1&limit=10
```

Example:

```http
GET /api/v1/transactions/5?page=1&limit=10
```

The route performs:

1. JWT authentication.
2. Account ownership verification.
3. Redis cache lookup.
4. PostgreSQL fallback when the cache is unavailable.
5. Pagination and transaction retrieval.
6. Appropriate cache response headers.

Previously verified transaction-history result:

```json
{
  "success": true,
  "page": 1,
  "limit": 10,
  "count": 1,
  "transactions": [
    {
      "id": 3,
      "amount": "100.00",
      "status": "SUCCESS",
      "sender_account_id": 5,
      "receiver_account_id": 1,
      "sender_user_id": 12,
      "receiver_user_id": 1
    }
  ]
}
```

This confirmed successful retrieval of an existing ₹100 transaction from account 5 to account 1.

---

## 5. PostgreSQL Engineering

### 5.1 Connection Pooling

Implemented PostgreSQL connection pooling using `pg.Pool`.

The configuration uses:

- Environment-based database connection.
- SSL configuration.
- Reusable database connections.
- Pool statistics.
- Connection lifecycle management.

Pool monitoring exposes:

- Total connections.
- Idle connections.
- Waiting requests.

**Previously observed pool metrics:**

| Scenario | Total connections | Idle connections |
|---|---:|---:|
| Initial database check | 1 | 1 |
| 20 concurrent queries | 10 | 10 |

The concurrent-query experiment demonstrated the pool expanding to 10 connections under load.

### 5.2 Database Performance Optimization

Investigated PostgreSQL query execution plans using `EXPLAIN ANALYZE`.

A demonstration dataset containing 100,000 rows was used to study sequential scans and index scans.

**Problem:**

The query planner initially selected a sequential scan for the tested query.

**Optimization:**

Introduced an index:

```sql
CREATE INDEX idx_demo_sender_history
ON demo(sender_account_id, id DESC);
```

This enabled an index-scan execution plan for the tested query.

**Measured results:**

| Metric | Before | After |
|---|---:|---:|
| Planning time | 1.28 ms | 0.116 ms |
| Execution time | 0.074 ms | 0.049 ms |

<sub>Measurements are from the recorded demonstration query and should not be interpreted as a universal performance improvement for every query.</sub>

### 5.3 Database Query Timeouts

Explored query timeout handling at both driver and PostgreSQL transaction levels.

Implemented and tested:

- Driver-side `query_timeout: 12000`.
- Transaction-local PostgreSQL statement timeout:

```sql
SET LOCAL statement_timeout = '10s';
```

A controlled `pg_sleep(15)` experiment produced PostgreSQL error code:

```text
57014
```

This demonstrated statement cancellation when the configured timeout was exceeded.

A configuration issue was also encountered: applying startup `statement_timeout` through pool connection options caused problems with the Neon pooled connection.

**Resolution:** Move the transaction-specific timeout into `SET LOCAL`, keeping the timeout scoped to the transaction.

---

## 6. Redis Engineering

Redis is used for caching and rate limiting.

### 6.1 Transaction-history caching

Implemented cache-aside behavior.

Expected request flow:

```text
Incoming Request
       |
       v
   Redis GET
       |
   +---+---+
   |       |
  HIT     MISS
   |       |
   v       v
Return   PostgreSQL
Cache    Query
           |
           v
       Redis SETEX
           |
           v
       API Response
```

The API exposes cache status through:

```http
X-Cache: MISS
X-Cache: HIT
X-Cache: BYPASS
```

Live Postman testing verified:

```text
MISS -> HIT
```

This confirmed that the first request populated the cache and the subsequent identical request used the cached result.

### 6.2 Redis Rate Limiting

Implemented Redis-backed rate limiting.

Previously tested limits:

| Limiter | Limit | Window |
|---|---:|---:|
| General API | 100 requests | 15 minutes |
| Login | 5 requests | 1 minute |

The implementation uses Redis operations for shared rate-limit state.

An important architectural consideration:

The global API rate limiter fails closed when Redis is completely unavailable.

Therefore, transaction-cache degradation must be tested independently of global Redis availability.

This distinction influenced the fault-injection design.

---

## 7. Resilience Engineering — Day 26

One of the most important milestones in the project was introducing resilience patterns.

The objective was to ensure that failures in optional dependencies do not unnecessarily bring down the application.

### 7.1 Retry Mechanism

Implemented and strengthened:

`utils/retry.js`

Capabilities include:

- Transient and permanent error classification.
- Exponential backoff.
- Random jitter.
- Maximum retry attempts.
- Maximum delay limits.
- Retry-After header support.
- Maximum elapsed-time budget.
- Structured retry logging.
- Injectable delay function for deterministic testing.
- Callback error handling.
- Retry classifier validation.

Example backoff progression:

```text
Attempt 1
   |
   v
100 ms delay
   |
Attempt 2
   |
   v
200 ms delay
   |
Attempt 3
   |
   v
400 ms delay
```

The implementation also distinguishes permanent failures from retryable failures.

For example, PostgreSQL error `57014` is treated as non-transient.

### 7.2 Circuit Breaker Pattern

Implemented:

`utils/circuitBreaker.js`

Three states:

**CLOSED**
- Normal operation.
- Requests are permitted.
- Failures are counted.

**OPEN**
- Circuit is tripped.
- Protected dependency operations are rejected.
- The application can execute fallback behavior.

**HALF_OPEN**
- Limited recovery probes are allowed.
- Successful probes can close the circuit.
- Failed probes can reopen it.

Implemented capabilities:

- Configurable failure threshold.
- Cooldown period.
- Success threshold.
- HALF_OPEN concurrency limits.
- Rolling failure windows.
- State-transition callbacks.
- Metrics collection.
- Manual reset.
- Protection against stale concurrent probes.
- Callback error handling.

Configured transaction-cache breaker:

| Parameter | Value |
|---|---:|
| Failure threshold | 3 |
| Cooldown | 15,000 ms |
| HALF_OPEN maximum concurrent probes | 1 |
| Success threshold | 1 |

### 7.3 PostgreSQL and Redis Resilience Strategy

The application deliberately uses different failure strategies depending on the operation.

| Operation | Strategy |
|---|---|
| Startup database readiness query | Bounded retry |
| Read-only database queries | Controlled retry |
| Optional Redis cache reads | Circuit breaker and fallback |
| Optional Redis cache writes | Circuit breaker and fallback |
| Financial transfers | No automatic retry |
| Redis cache invalidation after commit | Best-effort operation |

This separation is important because not all backend operations are safe to retry.

---

## 8. Controlled Fault Injection — Live Redis Degradation Test

### Objective

Verify that the transaction-history API continues functioning when Redis cache operations fail.

Instead of shutting down the entire Redis connection, a temporary development-only fault injector was introduced specifically inside the transaction-history cache operations.

### Safety design

The temporary mechanism:

- Is disabled by default.
- Uses `FINPAY_INJECT_TX_CACHE_FAULT`.
- Refuses to activate in production.
- Injects simulated `ECONNREFUSED` errors before cache operations.
- Does not modify actual Redis keys.
- Does not change Redis credentials.
- Does not affect Redis rate-limiter operations.
- Does not expose a public HTTP fault-injection endpoint.

The fault injection was scoped to:

```text
transactionRoutes.js
```

The associated automated tests were added to:

```text
tests/redisDegradation.test.js
```

### Live test procedure

The test was performed with:

```powershell
$env:NODE_ENV = "development"
$env:FINPAY_INJECT_TX_CACHE_FAULT = "true"
npm start
```

Postman request:

```http
GET http://localhost:3000/api/v1/transactions/5?page=1&limit=10
```

Authorization:

```http
Authorization: Bearer <VALID_JWT>
```

No request body was required.

### Observed behavior

The first three cache-read failures triggered the circuit breaker.

The third failure opened the circuit.

Subsequent requests bypassed Redis and continued using PostgreSQL.

### Runtime log evidence

The following event timeline was extracted from the observed terminal output:

| Timestamp | Observed event |
|---|---|
| 15:50:44 | First simulated Redis cache-read failure |
| 15:51:08 | Second simulated Redis cache-read failure |
| 15:51:10 | Third failure and circuit opening |
| 15:51:12 | Cache circuit already OPEN; PostgreSQL fallback |
| 15:51:14 | Cache circuit OPEN; PostgreSQL fallback |
| 15:51:16 | Cache circuit OPEN; PostgreSQL fallback |

Observed transition:

```text
CLOSED -> OPEN
```

Observed transition metadata:

```text
reason: failure_threshold_reached
failureCount: 3
```

Observed error classification:

```text
ECONNREFUSED
```

Observed application events included:

```text
cache_read_failed
circuit_breaker_transition
cache_fallback_circuit_open
```

### Verified runtime outcome

| Metric | Observed result |
|---|---|
| Consecutive cache failures to open circuit | 3 |
| Circuit cooldown | 15 seconds |
| Requests observed after opening | 3 |
| Cache response header | BYPASS |
| API response | HTTP 200 |
| Data source | PostgreSQL fallback |
| Transaction data | Successfully returned |

The API continued returning transaction history even after the cache circuit entered the OPEN state.

**Key engineering takeaway:**

Redis is an optimization for transaction-history retrieval, not a hard dependency for retrieving the underlying financial data.

A failure in the cache layer should not automatically become an application-level outage.

---

## 9. Health Checks and Observability

Implemented health-related endpoints.

| Endpoint | Purpose |
|---|---|
| `GET /` | Basic application response |
| `GET /health` | Process liveness |
| `GET /health/ready` | Dependency readiness |
| `GET /debug/db-pool` | Database connectivity and pool statistics |

### Health-check behavior

`/health` reports process-level information.

`/health/ready` checks database connectivity and reports cache circuit status.

The readiness implementation distinguishes:

- Ready.
- Degraded.
- Unavailable.

A cache circuit in OPEN state can result in a degraded readiness status while the database remains available.

### Structured logging

Resilience-related logs are used to trace:

- Retry attempts.
- Retry exhaustion.
- Database failures.
- Cache-read failures.
- Circuit-breaker transitions.
- Cache fallback behavior.
- Dependency recovery.

The project also uses a combined log file:

```text
logs/combined.log
```

Reading and interpreting these logs was an important part of runtime testing, particularly when verifying that the circuit breaker transitioned correctly.

---

## 10. Major Problems Encountered and Engineering Solutions

This section documents the engineering challenges encountered during development.

| Problem | Root cause / observation | Solution |
|---|---|---|
| Database connection instability | Dependency availability cannot be assumed | Connection pooling, readiness checks and bounded retry |
| PostgreSQL timeout behavior | Long-running queries need controlled termination | Driver timeout and transaction-local `SET LOCAL statement_timeout` |
| Neon pooled connection configuration issue | Startup-level statement-timeout configuration caused compatibility problems | Scoped timeout to individual transactions |
| Slow query execution | Sequential scan on demonstration dataset | Composite index and `EXPLAIN ANALYZE` |
| JWT expiry during testing | Tokens expire after configured lifetime | Generate a fresh JWT before protected API tests |
| Invalid transaction-history request | Placeholder or incorrect account details | Use a real account ID and verify account ownership |
| Cache inconsistency risk | Cached transaction history can become stale after writes | Post-commit cache invalidation |
| Redis dependency failure | Shared Redis is also used by rate limiting | Isolate cache failure from rate-limiter operations |
| Unsafe financial retries | Retrying financial writes can create duplicate operations | Exclude financial transfers from automatic retries |
| Circuit-breaker concurrency risk | Stale concurrent HALF_OPEN probes can affect state transitions | Introduce probe-epoch isolation and concurrency limits |
| Retry callback failures | Observability callbacks must not silently interrupt retry execution | Controlled callback exception handling |
| Excessive retry duration | Repeated attempts can exceed useful operation time | Maximum elapsed-time budget |

### Additional engineering decisions

- Preserve the existing project architecture instead of rebuilding working components.
- Keep dependencies minimal.
- Avoid automatic retries around non-idempotent financial operations.
- Distinguish cache failures from database failures.
- Use controlled fault injection instead of disrupting shared infrastructure.
- Separate automated test success from live infrastructure verification.

---

## 11. Automated Testing Results

### Day 26 automated verification

The latest reported Jest execution completed successfully.

**61/61 tests passed across 8 test suites.**

| Test suite | Tests passed |
|---|---:|
| retry.test.js | 13 |
| circuitBreaker.test.js | 13 |
| resilienceIntegration.test.js | 2 |
| pgResilience.test.js | 6 |
| redisDegradation.test.js | 9 |
| auth.test.js | 8 |
| health.test.js | 5 |
| transfer.test.js | 5 |
| **Total** | **61** |

Additional standalone verification:

```text
node test-retry.js
```

Result:

```text
ALL RETRY TESTS PASSED!
```

**6/6 standalone retry checks passed.**

Syntax verification was also reported successful across JavaScript files.

### Important testing distinction

The Jest results primarily validate implementation behavior through automated tests and mocks.

The live Postman tests separately validate actual application behavior against the running local backend and connected infrastructure.

These are complementary forms of verification, not interchangeable claims.

---

## 12. Live Postman Verification

The following runtime checks have been reported successful.

| Test | Result |
|---|---|
| `GET /health` | 200 OK |
| `GET /health/ready` | 200 OK |
| `GET /debug/db-pool` | 200 OK |
| User login | Successful |
| JWT-protected transaction history | Successful |
| Transaction retrieval | 1 record returned |
| Redis cache MISS | Verified |
| Redis cache HIT | Verified |
| Redis cache failure fallback | Verified |
| Circuit CLOSED → OPEN | Verified |
| PostgreSQL fallback while cache circuit OPEN | Verified |
| `X-Cache: BYPASS` | Verified |

### Cache behavior demonstrated

```text
Normal operation:

MISS -> HIT
```

```text
Cache degradation:

Redis failure
      |
      v
Failure threshold reached
      |
      v
CLOSED -> OPEN
      |
      v
PostgreSQL fallback
      |
      v
X-Cache: BYPASS
      |
      v
HTTP 200
```

---

## 13. Project Structure

The following files and directories are documented from the implementation and testing work.

```text
FinPay/
│
├── app.js
├── server.js
├── package.json
├── requirements.txt
│
├── config/
│   ├── db.js
│   ├── redis.js
│   └── redisClient.js
│
├── middleware/
│   ├── auth.middleware.js
│   └── rateLimiter.middleware.js
│
├── routes/
│   ├── transactionRoutes.js
│   ├── transferRoutes.js
│   └── auth.routes.js
│
├── utils/
│   ├── retry.js
│   ├── circuitBreaker.js
│   └── dbResilience.js
│
├── tests/
│   ├── retry.test.js
│   ├── circuitBreaker.test.js
│   ├── resilienceIntegration.test.js
│   ├── pgResilience.test.js
│   ├── redisDegradation.test.js
│   ├── auth.test.js
│   ├── health.test.js
│   └── transfer.test.js
│
├── logs/
│   └── combined.log
│
└── test-retry.js
```

*This is a documented project structure based on the files referenced during development; verify the actual repository tree before treating it as an exhaustive file inventory.*

---

## 14. Engineering Concepts Learned

The development process has involved practical implementation and testing of the following concepts:

### Backend fundamentals
- REST API design.
- Middleware architecture.
- Authentication and authorization.
- Request validation.
- Error handling.
- Pagination.

### Database engineering
- PostgreSQL connection pooling.
- Transactions and rollback.
- Row-level locking.
- Query execution plans.
- Indexing strategies.
- Statement timeouts.
- Data consistency.

### Distributed systems
- Redis caching.
- Rate limiting.
- Cache invalidation.
- Retry strategies.
- Exponential backoff.
- Circuit breakers.
- Failure isolation.
- Graceful degradation.

### Reliability engineering
- Controlled fault injection.
- Dependency health checks.
- Structured logging.
- Failure classification.
- Safe retry boundaries.
- Runtime API verification.
- Automated regression testing.

### Engineering workflow
- Inspecting an existing codebase before changing it.
- Debugging using application logs.
- Reproducing errors through Postman.
- Verifying fixes through repeatable tests.
- Measuring query performance.
- Separating verified behavior from assumptions.

---

## 15. Current Verification Status and Remaining Work

FinPay has achieved substantial backend functionality and resilience verification. However, some live failure scenarios remain to be tested.

| Area | Status |
|---|---|
| Authentication and protected APIs | Verified |
| Financial transaction implementation | Implemented and automated tests passed |
| Transaction-history API | Live verified |
| PostgreSQL query optimization | Measured |
| Redis caching | Live verified |
| Redis cache degradation | Live verified |
| Retry mechanism | Automated verified |
| Circuit breaker | Automated verified; live OPEN transition verified |
| Database readiness | Live baseline verified |
| Graceful shutdown with SIGINT | Pending |
| Graceful shutdown with SIGTERM | Pending |
| Actual database startup retry under failure | Pending |
| Live database timeout and recovery | Pending |
| Live HALF_OPEN recovery after Redis fault injection | Pending |

**Note:** The live cache-degradation test verified the OPEN state and fallback. A separate live recovery test is still required to claim complete CLOSED → OPEN → HALF_OPEN → CLOSED recovery against the running infrastructure.

The temporary fault-injection mechanism should also be disabled after testing and removed or retained only as a strictly development-only testing utility.

---

## 16. Key Project Metrics

| Metric | Recorded value |
|---|---:|
| Automated Jest tests | 61 |
| Jest test suites | 8 |
| Jest pass rate | 100% |
| Standalone retry checks | 6/6 |
| Demonstration database rows | 100,000 |
| Concurrent database queries in pool experiment | 20 |
| Observed maximum pool connections | 10 |
| Retry default maximum attempts | 3 |
| Cache circuit failure threshold | 3 |
| Cache circuit cooldown | 15 seconds |
| Login rate limit | 5/minute |
| General API rate limit | 100/15 minutes |
| JWT expiry | 3,600 seconds |
| Verified cache modes | MISS, HIT, BYPASS |

---

## 17. Final Engineering Takeaway

FinPay started as a backend development project and evolved into an exploration of financial transaction safety, database performance, distributed-system behavior, and resilience engineering.

The most valuable lesson has been that a backend is not reliable simply because its APIs return successful responses under normal conditions.

Reliability comes from understanding failure boundaries, controlling retries, protecting critical writes, monitoring infrastructure, and providing safe fallback behavior.

One of the most important practical demonstrations was deliberately causing Redis cache failures, observing the circuit breaker transition from CLOSED to OPEN, and verifying that PostgreSQL continued serving transaction history with HTTP 200 and `X-Cache: BYPASS`.

**The goal is not merely to build an API that works. It is to engineer a system that behaves predictably when things go wrong.**

---

### Project Development Philosophy

- Build incrementally.
- Understand before modifying.
- Measure before optimizing.
- Test before claiming.
- Never compromise financial consistency for availability.
- Treat failures as engineering scenarios, not unexpected exceptions.

**FinPay — Learning to engineer reliable financial backend systems, one milestone at a time.**
