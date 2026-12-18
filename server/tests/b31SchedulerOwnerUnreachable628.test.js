"use strict";

// #628 (b31 save-fence P1). Owner log 21:24:35 UTC at 10k: the scheduler helper's
// lease was expired, the database was busy, and the dispatch pass's
// writeJob(leased, { commit: false }) threw the store's refusal out of the wake
// timer -> uncaughtException -> helper exit. Only commitJobs() was guarded.
//
//   R1.3 a refusal on the 2nd leased job, then for ~3 passes (N1.1): no exit, nothing
//        published early, each job published exactly once with its attempt unspent
//   R1.4 a save the store refuses by throwing answers SCHEDULED_JOB_COMMIT_AMBIGUOUS
//        and the back-off lands it; a committed running lease survives a helper
//        crash and is not re-offered before it expires
//   R1.5 every write and save refused for 2 s while dispatch keeps retrying: no exit,
//        every job runs once, and none before the store answers again

const isolation = require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { fork } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { createOrderedProcessClient } = require("../src/services/_shared/orderedProcessClient");

async function until(predicate, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await delay(20); }
  assert.fail(message);
}

function schedulerWithRefusingStore(name, logs, extraEnv = {}) {
  const controlPath = path.join(isolation.storeRoot, `${name}-unreachable-control.json`);
  const statusPath = path.join(isolation.storeRoot, `${name}-unreachable-status.json`);
  const scheduler = createDurableScheduler({
    restartDelayMs: 5, startupTimeoutMs: 10_000, requestTimeoutMs: 3000, retryBaseMs: 10,
    logger: { info() {}, warn: line => logs.push(line), error: line => logs.push(line) },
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

test("R1.3 a refused lease write mid-pass defers dispatch: no exit, each job once, attempt unspent",
  { timeout: 30_000 }, async t => {
    const logs = [];
    const { scheduler, control, status } = schedulerWithRefusingStore("dispatch", logs);
    t.after(() => scheduler.shutdown());
    const runs = new Map();
    scheduler.register("owner-unreachable", job => {
      runs.set(job.jobID, [...(runs.get(job.jobID) || []), job.attempt]);
    });
    await scheduler.start();
    const helperPID = scheduler.getStats().pid;
    const dueAtMs = Date.now() + 400;
    for (const jobID of ["bill", "expiry", "site"]) {
      await scheduler.schedule({ jobID, type: "owner-unreachable", dueAtMs, payload: { jobID } });
    }
    // The pass leases "bill", then the store refuses "expiry", the put-back of
    // "bill", and the next passes, until five writes have been refused.
    control({ skipWrites: 1, failWrites: 5 });
    await until(() => runs.size === 3, `jobs did not run after the store answered again: ${logs.join(" | ")}`);
    await until(async () => (await scheduler.list()).length === 0, "finished jobs were not removed");
    await delay(300);
    assert.equal(status().failedWrites, 5, "every injected refusal was met by the helper");
    assert.equal(scheduler.getStats().processExits, 0, "a refused write must not end the helper");
    assert.equal(scheduler.getStats().pid, helperPID);
    assert.deepEqual([...runs.entries()].sort(), [["bill", [1]], ["expiry", [1]], ["site", [1]]],
      "published exactly once each, and a refused pass does not spend an attempt");
  });

test("R1.4 a thrown save refusal answers COMMIT_AMBIGUOUS and lands; a committed lease survives a crash",
  { timeout: 30_000 }, async t => {
    const logs = [];
    const { scheduler, control, status } = schedulerWithRefusingStore("restart", logs);
    t.after(() => scheduler.shutdown());
    let heldRuns = 0;
    scheduler.register("held", () => { heldRuns += 1; return new Promise(() => {}); });
    await scheduler.start();
    control({ failFlushes: 1 });
    await assert.rejects(
      scheduler.schedule({ jobID: "later", type: "held", dueAtMs: Date.now() + 600_000, payload: {} }),
      { code: "SCHEDULED_JOB_COMMIT_AMBIGUOUS" },
    );
    assert.equal(status().failedFlushes, 1);
    assert.equal(scheduler.getStats().processExits, 0);
    await scheduler.schedule({ jobID: "held", type: "held", dueAtMs: Date.now() + 50, payload: {} });
    await until(() => heldRuns === 1, "the held job never ran");
    const before = Object.fromEntries((await scheduler.list()).map(job => [job.jobID, job]));
    assert.equal(before.held.state, "running");
    assert.equal(before.later.state, "scheduled", "the refused save was landed by the back-off");
    process.kill(scheduler.getStats().pid, "SIGKILL");
    await until(() => scheduler.getStats().processExits === 1 && scheduler.getHealth().state === "started",
      "the helper did not come back after the crash");
    const after = Object.fromEntries((await scheduler.list()).map(job => [job.jobID, job]));
    assert.equal(after.later.state, "scheduled", "an answered save survives the crash");
    assert.equal(after.held.state, "running");
    assert.equal(after.held.leaseToken, before.held.leaseToken, "the committed lease is kept, not re-issued");
    assert.equal(after.held.attempt, 1);
    await delay(400);
    assert.equal(heldRuns, 1, "a committed lease is not re-offered before it expires");
  });

test("R1.5 every write and save refused for 2 s: dispatch keeps retrying, no exit, each job once after release",
  { timeout: 30_000 }, async t => {
    const logs = [];
    const { scheduler, control, status } = schedulerWithRefusingStore("window", logs);
    t.after(() => scheduler.shutdown());
    const runs = new Map();
    let firstRunAtMs = 0;
    scheduler.register("owner-unreachable", job => {
      firstRunAtMs ||= Date.now();
      runs.set(job.jobID, (runs.get(job.jobID) || 0) + 1);
    });
    await scheduler.start();
    // The jobs must be due AFTER the refusal is armed: six awaited schedules under load can take longer than 100 ms
    // (TO gate-7f499111: the jobs ran at 568 ms, before control() armed the refusal). The release is 2 s after the due time.
    const dueAtMs = Date.now() + 1500;
    for (let n = 0; n < 6; n++) {
      await scheduler.schedule({ jobID: `job-${n}`, type: "owner-unreachable", dueAtMs, payload: { n } });
    }
    const releaseAtMs = dueAtMs + 2000;
    control({ failUntilMs: releaseAtMs });
    await until(() => runs.size === 6, `jobs did not run after release: ${logs.join(" | ")}`, 15_000);
    await delay(300);
    assert.ok(status().failedWrites + status().failedFlushes > 3, "dispatch kept trying while refused");
    assert.ok(firstRunAtMs >= releaseAtMs, "nothing ran on a lease the store never saved");
    assert.equal(scheduler.getStats().processExits, 0);
    assert.deepEqual([...runs.values()], [1, 1, 1, 1, 1, 1]);
  });

// R17 M-P1: a refusal that never clears used to crash the helper (visible); deferred, it
// must stay visible. One WARN at the start of the chain, then one per warn interval
// (production about a minute) with the retry count, chain age, due jobs and the code;
// never one per pass.
test("M-P1 a long refused chain repeats its WARN at the warn interval, not per pass and not once",
  { timeout: 30_000 }, async t => {
    const logs = [];
    const { scheduler, control, status } = schedulerWithRefusingStore("visible", logs,
      { EVEJS_SCHEDULER_DISPATCH_WARN_MS: "400" });
    t.after(() => scheduler.shutdown());
    let runs = 0;
    scheduler.register("owner-unreachable", () => { runs += 1; });
    await scheduler.start();
    // Due after the refusal is armed (same race as R1.5: a 50 ms due time can pass before control() runs under load).
    const dueAtMs = Date.now() + 1000;
    await scheduler.schedule({ jobID: "stuck", type: "owner-unreachable", dueAtMs, payload: {} });
    const releaseAtMs = dueAtMs + 2500;
    control({ failUntilMs: releaseAtMs });
    await until(() => runs === 1, "the job did not run after release", 15_000);
    const deferred = status().warns.filter(line => line.includes("dispatch deferred"));
    const refused = status().failedWrites + status().failedFlushes;
    assert.ok(deferred.length >= 3, `the chain stays visible while refused (${deferred.length} WARN lines)`);
    assert.ok(deferred.length < refused, `not one WARN per refused pass (${deferred.length} lines, ${refused} refusals)`);
    for (const line of deferred.slice(1)) {
      assert.match(line, /retry \d+/);
      assert.match(line, /deferred for \d+ s/);
      assert.match(line, /\d+ due job/);
      assert.match(line, /PERSISTENCE_OWNER_UNREACHABLE/);
    }
    assert.equal(scheduler.getStats().processExits, 0);
  });

// R18 S1-A: at stop, a never-published lease goes back to its original only while
// the cache still holds that lease. A command that changed or removed the job since
// (here: cancel after the store recovered) wins, as in dispatchView.
async function refusedPassThenStop(name, afterRefusal) {
  const logs = [];
  const env = { EVEJS_SCHEDULER_COMMIT_RETRY_BASE_MS: "20000", EVEJS_SCHEDULER_COMMIT_RETRY_MAX_MS: "20000" };
  const first = schedulerWithRefusingStore(name, logs, env);
  await first.scheduler.start();
  const dueAtMs = Date.now() + 200;
  await first.scheduler.schedule({ jobID: "a", type: "owner-unreachable", dueAtMs, payload: {} });
  await first.scheduler.schedule({ jobID: "b", type: "owner-unreachable", dueAtMs, payload: {} });
  // Lease of a lands in the cache; lease of b and the put-back of a are refused.
  first.control({ skipWrites: 1, failWrites: 2 });
  await until(() => first.status().failedWrites === 2, "the pass was not refused");
  await afterRefusal(first.scheduler);
  await first.scheduler.shutdown();
  // Read back what the stop saved: a second helper whose writes are all refused
  // cannot lease anything, so list() shows the saved rows as they are.
  const second = schedulerWithRefusingStore(name, logs, env);
  second.control({ failUntilMs: Date.now() + 60_000 });
  await second.scheduler.start();
  const saved = Object.fromEntries((await second.scheduler.list()).map(job => [job.jobID, job]));
  await second.scheduler.shutdown();
  return saved;
}

test("S1-A a refused pass then stop saves the original job, attempt unspent", { timeout: 30_000 }, async () => {
  const saved = await refusedPassThenStop("stop-original", async () => {});
  assert.equal(saved.a && saved.a.state, "scheduled", JSON.stringify(saved.a));
  assert.equal(saved.a.attempt, 0);
  assert.equal(saved.a.leaseToken, null);
});

test("S1-A a job removed after the store recovered stays removed through the stop", { timeout: 30_000 }, async () => {
  const saved = await refusedPassThenStop("stop-removed", scheduler => scheduler.cancel("a"));
  assert.equal(saved.a, undefined, `the cancelled job was resurrected: ${JSON.stringify(saved.a)}`);
  assert.equal(saved.b && saved.b.state, "scheduled");
});
