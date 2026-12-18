"use strict";

// b31 R-P1 X2 (R18 pick A): the scheduler helper retries a COMMAND write the store refused (owner lease expired, database
// busy: PERSISTENCE_OWNER_UNREACHABLE) itself, inside one bounded wait, instead of handing the refusal to ~50 callers that
// log and drop it. Same row every retry (keyed by jobID); the helper's serial lane keeps the per-job order; past the cap
// the caller gets the typed ambiguous refusal as before.
//   A4.1 refused for 1.5 s, then recovered -> schedule() succeeds, exactly one job row with the same payload
//   A4.2 schedule + cancel issued inside the window -> job absent afterwards (cancel never lands first)
//   A4.3 refusal longer than the cap -> typed SCHEDULED_JOB_COMMIT_AMBIGUOUS rejection, and the helper is alive
const isolation = require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { fork } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { createOrderedProcessClient } = require("../src/services/_shared/orderedProcessClient");

function schedulerWithRefusingStore(name, extraEnv = {}) {
  const controlPath = path.join(isolation.storeRoot, `${name}-unreachable-control.json`);
  const statusPath = path.join(isolation.storeRoot, `${name}-unreachable-status.json`);
  const scheduler = createDurableScheduler({
    restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 8000, retryBaseMs: 10,
    logger: { info() {}, warn() {}, error() {} },
    env: {
      EVEJS_TEST_SCHEDULER_UNREACHABLE_CONTROL: controlPath,
      EVEJS_TEST_SCHEDULER_UNREACHABLE_STATUS: statusPath,
      EVEJS_SCHEDULER_COMMIT_RETRY_BASE_MS: "20",
      EVEJS_SCHEDULER_COMMIT_RETRY_MAX_MS: "80",
      ...extraEnv,
    },
    orderedProcessClientFactory(settings) {
      return createOrderedProcessClient({ ...settings, forkProcess(modulePath, args, forkOptions) {
        return fork(modulePath, args, { ...forkOptions, execArgv: ["--max-old-space-size=256",
          "--require", require.resolve("./fixtures/schedulerOwnerUnreachable")] });
      } });
    },
  });
  let tokens = 0;
  return {
    scheduler,
    control: settings => fs.writeFileSync(controlPath, JSON.stringify({ ...settings, token: `${name}-${++tokens}` })),
    status() {
      try { return JSON.parse(fs.readFileSync(statusPath, "utf8")); }
      catch { return { failedWrites: 0, failedFlushes: 0, writes: 0 }; }
    },
  };
}

test("A4.1 a schedule refused for 1.5 s lands by itself: one job row, same payload", { timeout: 30_000 }, async t => {
  const { scheduler, control, status } = schedulerWithRefusingStore("a41");
  t.after(() => scheduler.shutdown());
  await scheduler.start();
  const dueAtMs = Date.now() + 600_000;
  control({ failUntilMs: Date.now() + 1500 });
  const started = Date.now();
  const job = await scheduler.schedule({ jobID: "retry-me", type: "held", dueAtMs, payload: { n: 7 } });
  assert.ok(Date.now() - started >= 1000, "the command waited out the refusal inside the helper");
  assert.ok(status().failedWrites >= 1, "the store did refuse the write");
  assert.equal(job.jobID, "retry-me");
  const rows = (await scheduler.list()).filter(row => row.jobID === "retry-me");
  assert.equal(rows.length, 1, "exactly one row");
  assert.deepEqual(rows[0].payload, { n: 7 });
  assert.equal(rows[0].dueAtMs, dueAtMs);
  assert.equal(scheduler.getStats().processExits, 0);
});

test("A4.2 schedule then cancel inside the window: the job is absent, cancel never lands first", { timeout: 30_000 }, async t => {
  const { scheduler, control } = schedulerWithRefusingStore("a42");
  t.after(() => scheduler.shutdown());
  await scheduler.start();
  control({ failUntilMs: Date.now() + 1200 });
  const scheduled = scheduler.schedule({ jobID: "gone", type: "held", dueAtMs: Date.now() + 600_000, payload: {} });
  const cancelled = scheduler.cancel("gone");
  await Promise.all([scheduled, cancelled]);
  const rows = (await scheduler.list()).filter(row => row.jobID === "gone");
  assert.equal(rows.length, 0, `cancel after schedule must win: ${JSON.stringify(rows)}`);
});

test("A4.3 a refusal longer than the cap ends in the typed rejection, helper alive", { timeout: 30_000 }, async t => {
  const { scheduler, control } = schedulerWithRefusingStore("a43", { EVEJS_SCHEDULER_COMMAND_RETRY_MS: "300" });
  t.after(() => scheduler.shutdown());
  await scheduler.start();
  control({ failUntilMs: Date.now() + 5000 });
  const started = Date.now();
  await assert.rejects(
    scheduler.schedule({ jobID: "too-long", type: "held", dueAtMs: Date.now() + 600_000, payload: {} }),
    { code: "SCHEDULED_JOB_COMMIT_AMBIGUOUS" },
  );
  assert.ok(Date.now() - started < 3000, "bounded by the cap, not by the refusal");
  assert.equal(scheduler.getStats().processExits, 0);
});
