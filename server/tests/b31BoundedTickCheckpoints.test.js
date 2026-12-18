"use strict";

// #430 (b31) fix 2: two resumable tick-path checkpoints held the game thread up to 5 s per wait
// (owner b29 log: economy.checkpoint-438 5000 ms "gave up", then achievements and stock.custody
// behind it). They now wait from the shared #430a tick budget (250 ms). A wait that runs out
// DEFERS: the answer is pending, the batch stays queued in the worker and commits later, the
// rows stay in the store (no drop, no rollback, nothing acknowledged early), and the caller's
// next pass lands it. Custody ports and every other caller keep the 5 s fence.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");

const A = path.join(__dirname, "../src/space/npc/ambientTraffic/");
const TABLE = "npcRuntimeState";

// A worker that never finishes inside the wait it is given (never sleeps 5 s in a test).
function heldWorker(t) {
  const waits = [];
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  t.mock.method(worker, "waitDirect", (_seq, ms, caller) => {
    Atomics.wait(sleeper, 0, 0, Number.isFinite(ms) ? Math.min(ms, 50) : 0);
    waits.push({ ms, caller });
    return { durable: false, timedOut: true, error: "held worker" };
  });
  return waits;
}

test("a bounded LU checkpoint that runs out defers: pending within 250 ms, rows kept, the batch lands later (#430)", async t => {
  await delay(1100);                                   // a clean shared wait budget
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  const lu = require(A + "livingUniverseState");
  assert.equal(store.write(TABLE, "/b31-430-bounded", { step: "intent" }).success, true);
  // The worker still holds an earlier batch: the handoff is blocked, so the fence must wait.
  const handoff = t.mock.method(store, "flushTableAsync", () => ({ success: true, blocked: true }));
  const waits = heldWorker(t);
  const result = lu.flushDurably({ caller: "lu.checkpoint-bounded", syncWaitMs: 250 });
  handoff.mock.restore();
  t.mock.restoreAll();
  t.diagnostic(JSON.stringify({ waits, result }));
  assert.ok(waits.length >= 1, "the fence reached the worker wait");
  assert.ok(waits.every(row => Number.isFinite(row.ms) && row.ms <= 250), `bounded wait: ${JSON.stringify(waits)}`);
  assert.ok(waits.some(row => row.caller === "lu.checkpoint-bounded"), "the caller label reaches the WARN");
  assert.equal(result.success, false, "a held worker is never durable");
  assert.equal(result.pending, true, `a wait that ran out is pending (deferred), not a failure: ${JSON.stringify(result)}`);
  assert.deepEqual(store.read(TABLE, "/b31-430-bounded").data, { step: "intent" }, "the staged row is kept, not rolled back");
  // The next pass: the queued batch commits and the same checkpoint is durable.
  await store.waitForTableFlush(TABLE);
  const again = lu.flushDurably({ caller: "lu.checkpoint-bounded", syncWaitMs: 250 });
  assert.equal(again.success, true, JSON.stringify(again));
  assert.deepEqual(store.read(TABLE, "/b31-430-bounded").data, { step: "intent" });
});

test("the retirement port: bounded asks the shared budget; the default and the rollback switch keep 5 s (#430)", t => {
  const { createRetirementRuntime } = require(A + "livingRetirementRuntime");
  const options = [];
  const retirement = createRetirementRuntime({ persistState: () => true, log: { warn() {} },
    livingStateStore: { flushDurably(value) {
      options.push(value); return { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };
    } } });
  assert.equal(retirement.persistStateDurably(100, { bounded: true }), false, "a pending fence is not durable: the caller retries");
  assert.equal(retirement.persistStateDurably(100), false);
  process.env.EVEJS_LU_BOUNDED_CHECKPOINT = "0";
  t.after(() => { delete process.env.EVEJS_LU_BOUNDED_CHECKPOINT; });
  assert.equal(retirement.persistStateDurably(100, { bounded: true }), false);
  assert.deepEqual(options, [{ caller: "lu.checkpoint-bounded", syncWaitMs: 250 }, { caller: "lu.checkpoint" },
    { caller: "lu.checkpoint" }], "bounded only when asked, and off with the switch");
});

test("the faction freight fence waits inside the tick budget; the rollback switch restores its one 5 s deadline (#430)", async t => {
  await delay(1100);
  store.ensureTable(TABLE);
  assert.equal(store.write(TABLE, "/b31-430-freight", { at: Date.now() }).success, true);
  const waits = heldWorker(t);
  const { createLivingEconomyRuntime } = require(A + "livingEconomyRuntime");
  const runtime = createLivingEconomyRuntime({ isShutdownInProgress: () => false });
  assert.equal(runtime._testing.fenceEconomyState({ boundedWait: true, caller: "economy.faction-freight" }), false);
  const bounded = waits.splice(0);
  assert.ok(bounded.length >= 1 && bounded.every(row => Number.isFinite(row.ms) && row.ms <= 250), JSON.stringify(bounded));
  assert.ok(bounded.some(row => row.caller === "economy.faction-freight"));
  process.env.EVEJS_ECONOMY_BOUNDED_FENCE = "0";
  t.after(() => { delete process.env.EVEJS_ECONOMY_BOUNDED_FENCE; });
  assert.equal(store.write(TABLE, "/b31-430-freight-off", { at: Date.now() }).success, true);
  assert.equal(runtime._testing.fenceEconomyState({ boundedWait: true, caller: "economy.faction-freight" }), false);
  // The old fence: ONE 5 s deadline shared by both waits (b25 allow-list), not 5 s per wait.
  assert.ok(waits.length >= 1 && waits.every(row => Number.isFinite(row.ms) && row.ms > 250 && row.ms <= 5000),
    `rollback keeps the one deadline: ${JSON.stringify(waits)}`);
  t.after(() => store.waitForTableFlush(TABLE));
});

test("hauler home-work release: a pending last checkpoint still frees the flight, then passes the wait on (#430)", () => {
  const { createWaitRelease } = require("../src/_secondary/haulerWaitWork");
  const calls = { checkpoints: 0, completes: 0, closed: 0, marked: 0 };
  const pending = () => Object.assign(Error("FACTION_FREIGHT_CHECKPOINT_PENDING"), { pending: true, timedOut: true });
  const release = createWaitRelease({
    checkpoint: () => { calls.checkpoints++; if (calls.checkpoints === 2) throw pending(); },
    complete: job => { calls.completes++; job.factionSettledAtMs = 5; },
    closePickup: () => { calls.closed++; }, mark: () => { calls.marked++; },
    job: () => null,
  });
  const job = { jobID: "j1" };
  const flight = { flightID: "f1", freightReposition: { id: 1 }, shipmentEscort: { id: 2 }, securityStatus: "escort" };
  release.prepare(flight, 5, job);
  assert.throws(() => release.finish(flight, job, 5), error => error.pending === true, "the wait is passed on");
  assert.equal(calls.completes, 1); assert.equal(job.factionSettledAtMs, 5, "the job is settled (reconcile skips it from now on)");
  assert.equal(calls.closed, 1, "the pickup is closed"); assert.equal(calls.marked, 1);
  assert.equal(flight.securityStatus, "home-work-available", "the flight is free again");
  assert.equal(flight.shipmentEscort, undefined);
  // A real failure still stops before the flight is touched.
  const flight2 = { flightID: "f2", securityStatus: "escort" };
  const failing = createWaitRelease({ checkpoint: () => { throw Error("FACTION_FREIGHT_CHECKPOINT_FAILED"); },
    complete() {}, closePickup() {}, mark() {}, job: () => null });
  assert.throws(() => failing.finish(flight2, { jobID: "j2", homeWorkReleasedAtMs: 1 }, 5), /CHECKPOINT_FAILED/);
  assert.equal(flight2.securityStatus, "escort");
});

test("census: only the resumable lowsec site ledgers and the faction freight checkpoint are bounded (#430)", () => {
  const runtime = fs.readFileSync(A + "livingUniverseRuntime.js", "utf8");
  const retirement = fs.readFileSync(A + "livingRetirementRuntime.js", "utf8");
  const freight = fs.readFileSync(A + "livingFactionLogistics.js", "utf8");
  // Curse refills + pirate home deposits (one checkpoint port): checkpointPending, retried next pass.
  // R14 (#430 delta): a bounded fence that ran out reaches the ledgers as a pending-typed error (a wait).
  assert.match(runtime, /const result = checkpointBounded\(now\);/);
  assert.match(runtime, /Object\.assign\(new Error\("PIRATE_HOME_DEPOSIT_CHECKPOINT_PENDING"\), \{ pending: true \}\)/);
  // b31 ice: the ice-expedition module is the named second caller (resumable boundaries only; see iceCheckpointPolicy).
  assert.match(runtime, /return checkpointBounded\(now, "ice-expedition"\)\.success === true;/);
  // 1 definition + 3 callers: lowsec ledgers, ice-expedition, and the owner-hitches budget port (b35, budget.collections; b35BudgetPortsBounded MB3 pins it).
  assert.equal((runtime.match(/checkpointBounded\(/g) || []).length, 4, "one definition, three callers: lowsec ledgers + ice-expedition + budget port");
  // W2 (853267ef7) split the one-liner into a block (tri-state answer): a non-bounded port saves with persistStateDurably, a bounded port goes through checkpointBounded, true only on success.
  assert.match(runtime, /\.isBoundedPort\(port\)\) return persistStateDurably\(nowMs, port \? `budget\.\$\{port\}` : "budget"\);\s+const result = checkpointBounded\(nowMs, `budget\.\$\{port\}`\);/);
  assert.match(runtime, /return result\?\.success === true;\s+\}, log \}\);/);
  assert.match(runtime, /retirementCheckpoint\(now, \{ bounded: true, \.\.\.\(label \? \{ label \} : \{\}\) \}\)/);
  // The bounded fence: shared budget, own label, rollback switch; everyone else keeps lu.checkpoint (5 s).
  assert.match(retirement, /options\.bounded === true && process\.env\.EVEJS_LU_BOUNDED_CHECKPOINT !== "0"/);
  assert.match(retirement, /\{ caller: options\.label \? `lu\.checkpoint-bounded:\$\{options\.label\}` : "lu\.checkpoint-bounded", syncWaitMs: getSyncWaitMs\(\) \}/);
  // b31 P4a: the plain caller adds its module label; still no syncWaitMs (5 s fence).
  assert.match(retirement, /: \{ caller: options\.label \? `lu\.checkpoint:\$\{options\.label\}` : "lu\.checkpoint" \};/);
  // Faction freight: checkpointOrThrow turns a pending fence into a pending item, retried next pass.
  assert.match(freight, /checkpointOrThrow\(nowMs, \{ durable: true, boundedWait: true, caller: "economy\.faction-freight" \}/);
});
