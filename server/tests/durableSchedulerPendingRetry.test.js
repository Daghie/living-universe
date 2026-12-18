"use strict";

// Port 261126.2 (r92 fill2, R32 option 1): a market-fill.recover job whose handler throws a PENDING error (a queued save not acknowledged
// yet) retries on a short FIXED delay (<= 5 s), so it meets the acknowledged save instead of waiting out the doubling backoff.
// Real errors keep the doubling backoff; every other job type is unchanged; after the first attempts the doubling takes over again.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { pendingError } = require("../src/_secondary/persistencePending");
const { DURABLE_FILL_RECOVERY_JOB_TYPE } = require(path.join(__dirname, "../src/services/market/marketProxyService"));

const RETRY_BASE_MS = 100;

async function retryDelayFor({ type, attempt, error, retryBaseMs = RETRY_BASE_MS }) {
  const calls = [];
  let onEvent = null;
  const scheduler = createDurableScheduler({
    retryBaseMs,
    logger: { info() {}, warn() {}, error() {} },
    orderedProcessClientFactory(clientOptions) {
      onEvent = clientOptions.onEvent;
      return {
        start: async () => ({ ok: true }),
        call: async (command, payload) => { calls.push({ command, payload }); return { state: "scheduled" }; },
        getStats: () => ({ processExits: 0 }),
        shutdown: async () => ({ ok: true }),
      };
    },
  });
  await scheduler.start();
  scheduler.register(type, () => { throw error; });
  const before = Date.now();
  onEvent({ topic: "scheduler.due", payload: { jobID: "j1", type, leaseToken: "t", attempt, dueAtMs: 0 } });
  const deadline = Date.now() + 5000;
  while (!calls.some(call => call.command === "retry") && Date.now() < deadline) await delay(5);
  const retry = calls.find(call => call.command === "retry");
  await scheduler.shutdown();
  assert.ok(retry, "the job was rescheduled with a retry");
  return retry.payload.dueAtMs - before;
}

const near = (value, expected) => value >= expected - 50 && value <= expected + 400;

test("the market fill recovery job type name is the one the scheduler rule keys on", () => {
  assert.equal(DURABLE_FILL_RECOVERY_JOB_TYPE, "market-fill.recover");
});

test("P-1 pending outcome of market-fill.recover -> next attempt on a fixed delay <= 5 s", async () => {
  const ms = await retryDelayFor({ type: "market-fill.recover", attempt: 1, error: pendingError({ timedOut: true }) });
  assert.ok(ms <= 5000, `delay ${ms} ms is <= 5 s`);
  assert.ok(near(ms, 2000), `delay ${ms} ms is the fixed pending delay (not the ${RETRY_BASE_MS} ms doubling base)`);
  const ms3 = await retryDelayFor({ type: "market-fill.recover", attempt: 3, error: pendingError({ timedOut: true }) });
  assert.ok(near(ms3, 2000), `attempt 3 still on the fixed delay (got ${ms3} ms; doubling would be ${RETRY_BASE_MS * 4})`);
});

test("P-2 a real error of market-fill.recover keeps the doubling backoff", async () => {
  const ms = await retryDelayFor({ type: "market-fill.recover", attempt: 3, error: new Error("daemon exploded") });
  assert.ok(near(ms, RETRY_BASE_MS * 4) && ms < 1500, `doubling at attempt 3 = ${RETRY_BASE_MS * 4} ms, got ${ms}`);
});

test("P-3 other job types are unchanged: a pending error still doubles", async () => {
  const ms = await retryDelayFor({ type: "some.other", attempt: 3, error: pendingError({ timedOut: true }) });
  assert.ok(near(ms, RETRY_BASE_MS * 4) && ms < 1500, `doubling at attempt 3 = ${RETRY_BASE_MS * 4} ms, got ${ms}`);
});

test("P-4 the fixed delay does not run out: a pending outcome at a high attempt number is still on the fixed delay", async () => {
  const ms = await retryDelayFor({ type: "market-fill.recover", attempt: 20, error: pendingError({ timedOut: true }) });
  assert.ok(near(ms, 2000), `attempt 20 pending stays on the fixed delay, got ${ms} ms`);
});

test("P-4b only the exact pending class gets the fast path (busy / timedOut flags alone, or a message, do not)", async () => {
  for (const error of [Object.assign(new Error("x"), { busy: true }), Object.assign(new Error("x"), { timedOut: true }),
    new Error("DURABLE_FLUSH_PENDING")]) {
    const ms = await retryDelayFor({ type: "market-fill.recover", attempt: 3, error });
    assert.ok(near(ms, RETRY_BASE_MS * 4) && ms < 1500, `no fast path for ${JSON.stringify(Object.keys(error))}: ${ms} ms`);
  }
});

test("P-5 a 3-pending-then-ok recovery settles within 15 s at the production retry base (1 s), and within 6.5 s of scheduled delay", async () => {
  // Simulated clock: the sum of the delays the scheduler books between attempts 1, 2, 3 (each pending); attempt 4 is the ok one.
  let total = 0;
  for (const attempt of [1, 2, 3]) {
    total += await retryDelayFor({ type: "market-fill.recover", attempt, error: pendingError({ timedOut: true }), retryBaseMs: 1000 });
  }
  assert.ok(total <= 15_000, `3 pending attempts book ${total} ms of delay (<= 15 s)`);
  // Today's doubling books 1 s + 2 s + 4 s = 7 s for the same three attempts; the fixed delay is 3 x 2 s = 6 s.
  assert.ok(total <= 6_500, `3 pending attempts book ${total} ms (fixed 3 x 2 s; today's doubling is 7 s)`);
});

// P-6 (R32 must-have): the REAL helper worker. Pending outcomes must not consume the dead-letter attempt budget; a real error still does.
test("P-6 30 consecutive pending outcomes do not dead-letter (ceiling 3 here); then real errors do reach the normal ceiling", { timeout: 60_000 }, async () => {
  const scheduler = createDurableScheduler({
    retryBaseMs: 10, restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 5000,
    pendingRetryTypes: { "market-fill.recover": { delayMs: 15 } },
    logger: { info() {}, warn() {}, error() {} },
    env: { EVEJS_SCHEDULER_DEAD_LETTER_ATTEMPTS: "3" },
  });
  await scheduler.start();
  try {
    let runs = 0, mode = "pending";
    scheduler.register("market-fill.recover", () => {
      runs += 1;
      throw mode === "pending" ? pendingError({ timedOut: true }) : new Error("real failure");
    });
    const until = async (check, what) => {
      const deadline = Date.now() + 30_000;
      while (!check()) { if (Date.now() > deadline) assert.fail(what); await delay(10); }
    };
    try {
      await scheduler.schedule({ jobID: "fill-1", type: "market-fill.recover", dueAtMs: Date.now() + 10, payload: {} });
      await until(() => runs >= 30, "30 pending outcomes happened");
      const job = (await scheduler.list()).find(row => row.jobID === "fill-1");
      assert.ok(job && job.state !== "dead-letter", `still retrying after ${runs} pending outcomes, state=${job && job.state}`);
      assert.ok(Number(job.attempt) <= 1, `pending outcomes did not consume the attempt budget (attempt=${job.attempt})`);
      mode = "error";
    } finally { /* the error phase is polled next */ }
    let state = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      state = (await scheduler.list()).find(row => row.jobID === "fill-1")?.state;
      if (state === "dead-letter") break;
      await delay(20);
    }
    assert.equal(state, "dead-letter", "real errors still reach the normal dead-letter ceiling");
  } finally { await scheduler.shutdown(); }
});
