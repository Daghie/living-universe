"use strict";

// Port 261115.2: stock's handler entry budget in the durable scheduler, with LU's b23 L3
// TickGap timing kept inside it. A burst of due jobs used to run every handler's
// synchronous part as one block. Handlers now start inline while the current event-loop
// turn has spent less than the budget on them; the rest start in order in later turns.
// A lone job is never delayed, and a slow handler is still named in the TickGap ledger,
// also when it was deferred.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const ledger = require("../src/utils/mainThreadBlockLedger");

function spin(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) { /* hold the thread, as a heavy handler does */ }
}

// A scheduler whose helper process is a fake: due events are pushed by the test, and
// every command answers at once.
function fakeScheduler(options = {}) {
  const calls = [];
  let onEvent = null;
  const scheduler = createDurableScheduler({
    ...options,
    orderedProcessClientFactory(clientOptions) {
      onEvent = clientOptions.onEvent;
      return {
        start: async () => ({ ok: true }),
        call: async (command, payload) => { calls.push({ command, payload }); return { state: "done" }; },
        getStats: () => ({ processExits: 0 }),
        shutdown: async () => ({ ok: true }),
      };
    },
  });
  const due = (jobID, type) => onEvent({ topic: "scheduler.due", payload: { jobID, type, leaseToken: `t-${jobID}`, attempt: 1, dueAtMs: 0 } });
  return { scheduler, calls, due };
}

async function until(predicate, message) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail(message);
}

test("a burst of due jobs is spread over turns once the entry budget is spent", async () => {
  const { scheduler, calls, due } = fakeScheduler({ handlerEntryBudgetMs: 5 });
  await scheduler.start();
  const started = [];
  scheduler.register("burst", (job) => { started.push(job.jobID); spin(10); });
  for (const jobID of ["j1", "j2", "j3"]) due(jobID, "burst");
  await until(() => calls.filter((call) => call.command === "ack").length === 3, "every job was acknowledged");
  assert.deepEqual(started, ["j1", "j2", "j3"], "due order is kept");
  assert.equal(scheduler.getStats().entries.deferred, 2, "the jobs after the first waited for a later turn");
  assert.equal(scheduler.getStats().entries.queued, 0);
  await scheduler.shutdown();
});

test("a lone due job is never delayed", async () => {
  const { scheduler, calls, due } = fakeScheduler({ handlerEntryBudgetMs: 5 });
  await scheduler.start();
  scheduler.register("lone", () => { spin(10); });
  due("only", "lone");
  await until(() => calls.some((call) => call.command === "ack"), "the job was acknowledged");
  assert.equal(scheduler.getStats().entries.deferred, 0);
  await scheduler.shutdown();
});

test("b23 L3: a slow handler is named in the TickGap ledger, inline or deferred", async (t) => {
  const noted = [];
  t.mock.method(ledger, "noteTimerRun", (label, startedAt, durationMs) => { noted.push({ label, durationMs }); });
  const realSlow = ledger.SLOW_TIMER_MS;
  ledger.SLOW_TIMER_MS = 5;
  try {
    const { scheduler, calls, due } = fakeScheduler({ handlerEntryBudgetMs: 5 });
    await scheduler.start();
    scheduler.register("slowJob", () => { spin(10); });
    due("s1", "slowJob");
    due("s2", "slowJob");
    await until(() => calls.filter((call) => call.command === "ack").length === 2, "both jobs were acknowledged");
    assert.equal(scheduler.getStats().entries.deferred, 1, "the second job was deferred");
    assert.deepEqual(noted.map((entry) => entry.label), ["scheduler.job:slowJob", "scheduler.job:slowJob"]);
    assert.ok(noted.every((entry) => entry.durationMs >= 5), "each timing is the handler's own run");
    await scheduler.shutdown();
  } finally {
    ledger.SLOW_TIMER_MS = realSlow;
  }
});
