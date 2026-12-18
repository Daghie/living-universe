"use strict";

// b23 L2. In a four-day run a slow, locked disk made one save of scheduledJobs
// fail. The helper threw that failure out of its wake timer and exited; its
// restarts hit the same lock, the parent stopped after three, and the server
// ran the rest of the time with no scheduler: no bills, expiry, timed jobs or
// global sites.
//
//   1. A failed save must not end the helper. Jobs stay queued, the save is
//      retried with back-off, and each job still runs exactly once.
//   2. A command whose save failed must not leave its change unsaved until some
//      later command happens to save: the back-off lands it.
//   3. Past the fast restart budget the parent keeps trying, slowly.

const isolation = require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { fork } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { createOrderedProcessClient } = require("../src/services/_shared/orderedProcessClient");

async function until(predicate, message) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) { if (await predicate()) return; await delay(20); }
  assert.fail(message);
}

function schedulerWithFailingSaves(name, logs) {
  const controlPath = path.join(isolation.storeRoot, `${name}-control.json`);
  const statusPath = path.join(isolation.storeRoot, `${name}-status.json`);
  const scheduler = createDurableScheduler({
    restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 3000, retryBaseMs: 10,
    logger: { info() {}, warn: line => logs.push(line), error: line => logs.push(line) },
    env: {
      EVEJS_TEST_SCHEDULER_COMMIT_CONTROL: controlPath,
      EVEJS_TEST_SCHEDULER_COMMIT_STATUS: statusPath,
      EVEJS_SCHEDULER_COMMIT_RETRY_BASE_MS: "20",
      EVEJS_SCHEDULER_COMMIT_RETRY_MAX_MS: "80",
    },
    orderedProcessClientFactory(settings) {
      return createOrderedProcessClient({ ...settings, forkProcess(modulePath, args, forkOptions) {
        return fork(modulePath, args, { ...forkOptions, execArgv: ["--max-old-space-size=256",
          "--require", require.resolve("./fixtures/schedulerCommitFailure")] });
      } });
    },
  });
  return {
    scheduler,
    failNextSaves: (fail, token) => fs.writeFileSync(controlPath, JSON.stringify({ fail, token })),
    status() {
      try { return JSON.parse(fs.readFileSync(statusPath, "utf8")); }
      catch { return { failed: 0, savedAfterFailure: 0 }; }
    },
  };
}

test("a save that fails four times leaves the helper alive and runs each job exactly once",
  { timeout: 30_000 }, async t => {
    const logs = [];
    const { scheduler, failNextSaves, status } = schedulerWithFailingSaves("dispatch", logs);
    t.after(() => scheduler.shutdown());
    const runs = new Map();
    scheduler.register("commit-retry", job => { runs.set(job.jobID, (runs.get(job.jobID) || 0) + 1); });
    await scheduler.start();
    const helperPID = scheduler.getStats().pid;
    const dueAtMs = Date.now() + 400;
    for (const jobID of ["bill", "expiry", "site"]) {
      await scheduler.schedule({ jobID, type: "commit-retry", dueAtMs, payload: { jobID } });
    }
    // Every save from here fails until four have: the dispatch pass and its retries.
    failNextSaves(4, "dispatch");
    await until(() => runs.size === 3, `jobs did not run after the save recovered: ${logs.join(" | ")}`);
    await until(async () => (await scheduler.list()).length === 0, "finished jobs were not removed");
    await delay(300);
    assert.deepEqual([...runs.entries()].sort(), [["bill", 1], ["expiry", 1], ["site", 1]]);
    assert.equal(status().failed, 4, "every injected failure was met by the helper");
    assert.equal(scheduler.getStats().processExits, 0, "the helper must not exit on a failed save");
    assert.equal(scheduler.getStats().pid, helperPID);
    assert.equal(scheduler.getStats().supervisor.restartCount, 0);
  });

test("a finished job whose removal could not be saved is saved by the back-off, and does not run again",
  { timeout: 30_000 }, async t => {
    const logs = [];
    const { scheduler, failNextSaves, status } = schedulerWithFailingSaves("ack", logs);
    t.after(() => scheduler.shutdown());
    let runs = 0;
    // The handler has run; the save that records it as done is the one that fails.
    scheduler.register("commit-retry", () => { runs += 1; failNextSaves(1, "ack"); });
    await scheduler.start();
    await scheduler.schedule({ jobID: "paid-once", type: "commit-retry", dueAtMs: Date.now() + 100, payload: {} });
    await until(() => status().failed === 1, "the removal save was not made to fail");
    // No command follows. Only the helper's own retry can land the removal.
    await until(() => status().savedAfterFailure >= 1,
      "the unsaved removal was never saved: a crash now would run the job a second time");
    await delay(300);
    assert.equal(runs, 1);
    assert.deepEqual(await scheduler.list(), []);
    assert.equal(scheduler.getStats().processExits, 0);
  });

test("past the fast restart budget the parent keeps retrying slowly and recovers", async t => {
  let settings, starts = 0;
  const lines = [];
  const scheduler = createDurableScheduler({
    restartDelayMs: 5, maxStartupRestartAttempts: 2, slowRestartDelayMs: 15,
    logger: { info: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line) },
    orderedProcessClientFactory(options) {
      settings = options;
      return {
        // "database is locked" at startup, six times; the seventh start finds the disk free.
        start: async () => {
          starts += 1;
          if (starts > 6) return {};
          queueMicrotask(() => settings.onExit({ unexpected: true, previousState: "starting", code: 1 }));
          throw Object.assign(Error("database is locked"), { code: "AUTHORITY_START_FAILED" });
        },
        shutdown: async () => ({}), getStats: () => ({}), call: async () => ({}),
      };
    },
  });
  t.after(() => scheduler.shutdown());
  await assert.rejects(scheduler.start(), { code: "AUTHORITY_START_FAILED" });
  await until(() => scheduler.getHealth().state === "started",
    `the scheduler stayed down after ${starts} starts (state=${scheduler.getHealth().state})`);
  assert.equal(starts, 7);
  assert.equal(scheduler.getHealth().slowRestartAttempts, 0, "the slow count resets on recovery");
  const slow = lines.filter(line => /startup restart limit reached.*slow retry \d+ in 15 ms/.test(line));
  assert.equal(slow.length, 4, "one line per slow attempt");
  assert.ok(lines.some(line => /recovered after 4 slow retries/.test(line)));
});

test("a slow retry does not fire once the scheduler is shut down", async () => {
  let settings, starts = 0;
  const scheduler = createDurableScheduler({
    restartDelayMs: 5, maxStartupRestartAttempts: 1, slowRestartDelayMs: 30,
    logger: { info() {}, warn() {}, error() {} },
    orderedProcessClientFactory(options) {
      settings = options;
      return {
        start: async () => {
          starts += 1;
          queueMicrotask(() => settings.onExit({ unexpected: true, previousState: "starting", code: 1 }));
          throw Object.assign(Error("database is locked"), { code: "AUTHORITY_START_FAILED" });
        },
        shutdown: async () => ({}), getStats: () => ({}), call: async () => ({}),
      };
    },
  });
  await assert.rejects(scheduler.start(), { code: "AUTHORITY_START_FAILED" });
  await until(() => scheduler.getHealth().slowRestartAttempts >= 1, "the slow retry was never armed");
  const startsAtShutdown = starts;
  await scheduler.shutdown();
  await delay(120);
  assert.equal(starts, startsAtShutdown);
});

test("a due job whose handler holds the game thread is named in the stall ledger by job type", async t => {
  const ledger = require("../src/utils/mainThreadBlockLedger");
  const { performance } = require("node:perf_hooks");
  ledger._testing.reset();
  let settings;
  const scheduler = createDurableScheduler({
    logger: { info() {}, warn() {}, error() {} },
    orderedProcessClientFactory(options) {
      settings = options;
      return { start: async () => ({}), shutdown: async () => ({}), getStats: () => ({}), call: async () => true };
    },
  });
  t.after(() => { ledger._testing.reset(); return scheduler.shutdown(); });
  let fastRuns = 0;
  scheduler.register("corp-bills", () => {
    const until = performance.now() + ledger.SLOW_TIMER_MS + 20;
    while (performance.now() < until) { /* a handler doing real work */ }
  });
  scheduler.register("quick", () => { fastRuns += 1; });
  await scheduler.start();
  settings.onEvent({ topic: "scheduler.due", payload: { jobID: "q", type: "quick", leaseToken: "a", attempt: 1 } });
  settings.onEvent({ topic: "scheduler.due", payload: { jobID: "b", type: "corp-bills", leaseToken: "b", attempt: 1 } });
  await until(() => ledger.summarize().slowTimers.length > 0 && fastRuns === 1, "the slow handler was not recorded");
  assert.deepEqual(ledger.summarize().slowTimers.map(row => [row.label, row.calls]), [["scheduler.job:corp-bills", 1]]);
});

test("a job that succeeds after logged failures says so once; first-try and quiet retries stay silent", async t => {
  const lines = [];
  let settings;
  const scheduler = createDurableScheduler({
    logger: { info: line => lines.push(line), warn: line => lines.push(line), error: line => lines.push(line) },
    orderedProcessClientFactory(options) {
      settings = options;
      return { start: async () => ({}), shutdown: async () => ({}), getStats: () => ({}), call: async () => true };
    },
  });
  t.after(() => scheduler.shutdown());
  let runs = 0;
  scheduler.register("global-site.lifecycle", () => { runs += 1; });
  await scheduler.start();
  for (const attempt of [1, 5, 6]) {
    settings.onEvent({ topic: "scheduler.due",
      payload: { jobID: `j${attempt}`, type: "global-site.lifecycle", leaseToken: "t", attempt } });
  }
  await until(() => runs === 3, "the jobs did not run");
  await delay(20);
  assert.deepEqual(lines, ["[DurableScheduler] job=j6 type=global-site.lifecycle settled at attempt=6 after earlier failures"]);
});
