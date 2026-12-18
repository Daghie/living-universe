"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

// Fresh-world first save ("LU is NOT SAVING" false alarm, diag 15 Dec 2026, fix A).
// A fresh world has no stored manifest, so its first write is a "migration" (writeState answers migration:true). That used to force
// an inline SYNCHRONOUS 5 s fence (caller lu.migration-flush) INSIDE the start-up's queued fence; the 53.7 MB first save needs 19-35 s,
// so the fence timed out and HEALTH raised ERROR although the batch committed later. Now a queued caller owns the migration flush.
//   mode "slow":  a synchronous fence times out (busy), a queued one is handed to the worker and answers pending (the real worker, ack late)
//   mode "error": the store really fails (sync and queued alike): NOT SAVING must still be raised

function fixture({ mode = "slow", manifestValid = false } = {}) {
  const errors = [], infos = [], flushes = [], writes = [];
  let epoch = 10;
  let valid = manifestValid;
  const ctl = { syncOk: false, queued: "pending", blocked: [] };
  const api = createLivingUniverseRuntime({
    config: require("../src/config"),
    blockedTables: () => ctl.blocked,
    log: { info: l => infos.push(String(l)), warn() {}, debug() {}, error: l => errors.push(String(l)) },
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => null, getNpcLoadout: () => null },
    livingEconomyRuntime: {
      getStatus: () => ({ enabled: false }), shouldHoldReplacementFlight: () => false, auditReplacementCoverage: () => ({}),
      auditReplacementActor: () => null, foldReplacementCoverage: () => ({}), getRoleWorkEvidence: () => null,
    },
    livingStateStore: {
      buildDefaultState: () => world.buildUniverseState({ actors: [] }),
      writeState: (_state, batch) => {
        writes.push(batch);
        const migration = !valid;
        if (mode !== "error") valid = true;
        return { success: true, migration };
      },
      journalEpoch: () => epoch,
      journalMark: () => epoch,
      flushDurably: (options = {}) => {
        flushes.push({ ...options });
        if (mode === "error") return { success: false, errorMsg: "SQLITE_FULL" };
        if (options.queue === true && ctl.queued === "ok") return { success: true };
        if (options.queue === true && ctl.queued === "busy") return { success: false, busy: true, timedOut: true, errorMsg: "LIVING_UNIVERSE_FLUSH_BUSY" };
        if (options.queue === true) return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch, completion: Promise.resolve() };
        return mode === "ok" || ctl.syncOk ? { success: true }
          : { success: false, busy: true, timedOut: true, errorMsg: "LIVING_UNIVERSE_FLUSH_BUSY" };
      },
    },
  });
  world.installUniverse({ runtime: api, actors: [world.actor("a-1")] });
  api._testing.markActorDirtyForTest("a-1");
  return { api, errors, infos, flushes, writes, ctl, ack: () => { epoch += 1; } };
}
const notSaving = f => f.api.getStatus(0).persistence.notSaving;
const startup = (f, now, opts = { label: "startup", fullRewrite: true }) => f.api._testing.persistStartupDurablyForTest(now, opts);

test("row1 fresh-world start-up with a slow worker: no NOT SAVING alarm, no failed save", () => {
  const f = fixture();
  assert.equal(startup(f, 1000), false, "pending, not durable yet");
  assert.equal(notSaving(f), null);
  assert.equal(f.errors.filter(l => /NOT SAVING/.test(l)).length, 0);
  assert.equal(f.api.getStatus(1000).persistence.failedSaves || 0, 0);
});

test("row2 no synchronous lu.migration-flush fence while the start-up fence is queued", () => {
  const f = fixture();
  startup(f, 1000);
  assert.deepEqual(f.flushes.filter(o => o.queue !== true), [], "no synchronous fence on the game thread");
  assert.equal(f.flushes.filter(o => o.queue === true).length, 1, "one queued hand-off to the worker");
});

test("row3 durability kept: never durable before the journal epoch passes the staged mark", () => {
  const f = fixture();
  assert.equal(startup(f, 1000), false);
  for (let i = 0; i < 4; i += 1) assert.equal(startup(f, 1001 + i), false, "still waiting for the acknowledgement");
});

test("row3b the population is staged ONCE and the retries before the acknowledgement stage nothing", () => {
  const f = fixture();
  for (let i = 0; i < 5; i += 1) startup(f, 1000 + i);
  assert.equal(f.writes.length, 1);
});

test("row4 a kill before the acknowledgement claims nothing; the restarted runtime stages the fresh world again", () => {
  const first = fixture();
  assert.equal(startup(first, 1000), false);
  const restarted = fixture();
  assert.equal(startup(restarted, 1000), false);
  assert.ok(restarted.writes.length >= 1);
  assert.equal(restarted.writes[0].fullRewrite, true);
});

test("row5 negative control: a REAL store failure on the first save still raises the NOT SAVING health error", () => {
  const f = fixture({ mode: "error" });
  assert.equal(startup(f, 1000), false);
  assert.ok(notSaving(f), "notSaving is set");
  assert.match(notSaving(f).lastError, /SQLITE_FULL|MIGRATION_FLUSH_FAILED/);
  assert.equal(f.errors.filter(l => /HEALTH: LU is NOT SAVING/.test(l)).length, 1);
});

test("row6 a played world's layout upgrade through a plain (non-queued) checkpoint still flushes synchronously with lu.migration-flush, and a failing one is reported", () => {
  const f = fixture({ mode: "ok" });
  assert.equal(f.api.persistence.checkpoint(1000), true);
  assert.deepEqual(f.flushes.map(o => [o.caller, o.queue === true]), [["lu.migration-flush", false], ["lu.persistence-port", false]]);
  const bad = fixture({ mode: "slow" });
  assert.equal(bad.api.persistence.checkpoint(1000), false);
  assert.ok(notSaving(bad));
});

test("row7 a stop inside the window loses nothing: rows staged once, the synchronous flush at stop is durable", () => {
  const f = fixture();
  assert.equal(startup(f, 1000), false);
  f.ctl.syncOk = true;                       // the worker has caught up by the time the stop flush runs
  assert.equal(f.api.persistence.checkpoint(2000), true, "the stop flush answers durable");
  assert.equal(f.writes.length, 1, "no second staging, nothing dropped");
  assert.equal(notSaving(f), null);
});

test("row8 played-world upgrade via the start-up fence: deferred, durable only after the epoch (one txn, queued)", () => {
  const f = fixture();                       // migration:true = a layout upgrade / first write of any world
  assert.equal(startup(f, 1000), false, "written (staged) but NOT durable before the epoch");
  assert.equal(f.writes.length, 1, "the upgrade is written (staged) exactly once");
  assert.deepEqual(f.flushes.filter(o => o.queue !== true), [], "no synchronous migration fence");
  assert.equal(startup(f, 1001), false, "still not durable: the epoch has not passed");
  f.ack(); f.ctl.queued = "ok";
  assert.equal(startup(f, 1002), true, "durable once the epoch passed (same single transaction)");
  assert.equal(f.writes.length, 1, "never a second write");
  assert.equal(notSaving(f), null);
});

test("row9 F2 a later queued fence with nothing staged and a non-pending busy answer stays WARN, not NOT SAVING", () => {
  const f = fixture();
  assert.equal(startup(f, 1000), false);     // the deferred first save, pending
  f.ack(); f.ctl.queued = "busy";
  assert.equal(startup(f, 1001), false);
  assert.equal(notSaving(f), null, "a stale deferred flag must not turn a busy WARN into NOT SAVING");
  assert.equal(f.errors.filter(l => /NOT SAVING/.test(l)).length, 0);
});

test("row10 F3 an ASYNC worker failure of the deferred first save raises HEALTH NOT SAVING", () => {
  const f = fixture();
  assert.equal(startup(f, 1000), false);
  assert.equal(notSaving(f), null, "pending: no alarm while the worker is slow");
  f.ctl.blocked = [require("../src/space/npc/ambientTraffic/livingUniverseStorage").TABLE_NAME];   // the worker refused the batch
  assert.equal(startup(f, 1001), false);
  assert.ok(notSaving(f), "notSaving is set");
  assert.equal(f.errors.filter(l => /HEALTH: LU is NOT SAVING/.test(l)).length, 1);
});
