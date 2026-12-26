const assert = require("assert");

const {
    retry,
    calculateBackoffDelay,
    isTransientError
} = require("./utils/retry");

async function runTests() {

    // TEST 1: Temporary failure followed by success
    console.log("\nTEST 1: Retry recovery");

    let attempts = 0;

    const result = await retry(
        async () => {
            attempts++;

            if (attempts < 3) {
                const error = new Error("Temporary failure");
                error.code = "ECONNRESET";
                throw error;
            }

            return "SUCCESS";
        },
        {
            maxAttempts: 3,
            initialDelayMs: 10,
            maxDelayMs: 50,
            jitter: false,
            delayFn: async () => {}
        }
    );

    assert.strictEqual(result, "SUCCESS");
    assert.strictEqual(attempts, 3);

    console.log("Attempts:", attempts);
    console.log("Result:", result);


    // TEST 2: Maximum attempts
    console.log("\nTEST 2: Maximum retry limit");

    let failedAttempts = 0;

    try {
        await retry(
            async () => {
                failedAttempts++;

                const error = new Error("Service unavailable");
                error.code = "ECONNRESET";
                throw error;
            },
            {
                maxAttempts: 3,
                initialDelayMs: 10,
                jitter: false,
                delayFn: async () => {}
            }
        );

        assert.fail("Expected retry operation to fail");

    } catch (error) {
        assert.strictEqual(error.message, "Service unavailable");
    }

    assert.strictEqual(failedAttempts, 3);

    console.log("Total attempts:", failedAttempts);


    // TEST 3: Permanent error must not retry
    console.log("\nTEST 3: Permanent error classification");

    let permanentAttempts = 0;

    try {
        await retry(
            async () => {
                permanentAttempts++;

                const error = new Error("Invalid request");
                error.statusCode = 400;

                throw error;
            },
            {
                maxAttempts: 3,
                delayFn: async () => {}
            }
        );

        assert.fail("Expected permanent error");

    } catch (error) {
        assert.strictEqual(error.statusCode, 400);
    }

    assert.strictEqual(permanentAttempts, 1);

    console.log("Attempts:", permanentAttempts);


    // TEST 4: PostgreSQL statement timeout
    console.log("\nTEST 4: PostgreSQL timeout classification");

    const timeoutError = {
        code: "57014",
        message: "canceling statement due to statement timeout"
    };

    assert.strictEqual(isTransientError(timeoutError), false);

    console.log("57014 retryable:", isTransientError(timeoutError));


    // TEST 5: Backoff calculation
    console.log("\nTEST 5: Exponential backoff");

    const delays = [0, 1, 2, 3].map(attempt =>
        calculateBackoffDelay({
            attempt,
            initialDelayMs: 100,
            maxDelayMs: 1000,
            jitter: false
        })
    );

    console.log("Backoff delays:", delays);

    assert.deepStrictEqual(delays, [100, 200, 400, 800]);


    // TEST 6: Maximum delay cap
    console.log("\nTEST 6: Maximum delay cap");

    const cappedDelay = calculateBackoffDelay({
        attempt: 10,
        initialDelayMs: 100,
        maxDelayMs: 1000,
        jitter: false
    });

    assert.strictEqual(cappedDelay, 1000);

    console.log("Capped delay:", cappedDelay);


    console.log("\nALL RETRY TESTS PASSED!");
}

runTests().catch(error => {
    console.error("TEST FAILED:", error);
    process.exitCode = 1;
});
