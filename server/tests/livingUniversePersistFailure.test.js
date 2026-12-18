"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

// b29 asm #1 (MJW:473): a save the store refused was retried on every tick (~95 refusals a second), its
// warn carried only the error code (finding the reason took a bisect), and nothing counted it. Now:
//   * the warn names the reason, says when the store rolled the write back, and prints once per reason;
//   * the rows the save meant to write stay pending for the next save (nothing is dropped);
//   * failed and rolled-back saves are counted on the status the Monitor reads;
//   * a save that succeeds clears the failure, so a new failure is reported again.

function fixture(answers) {
  const warns = [], writes = [], errors = [];
  const api = createLivingUniverseRuntime({
    config: require("../src/config"),
    // Only the save warn is collected: the fixture's route graph also warns "Invalid route edge" for
    // every jump of its pilots, as a unit test loads no stargate reference data.
    log: { info() {}, warn: line => { if (String(line).includes("State persistence failed")) warns.push(String(line)); },
      debug() {}, error: line => errors.push(String(line)) },
    spaceRuntime: { scenes: new Map() },
    // getStatus audits replacement coverage through the NPC catalog; the real catalog needs item
    // reference data a unit test does not load (ITEM_NOT_FOUND), so both are stubbed.
    npcData: { getNpcProfile: () => null, getNpcLoadout: () => null },
    livingEconomyRuntime: {
      getStatus: () => ({ enabled: false }),
      shouldHoldReplacementFlight: () => false,
      auditReplacementCoverage: () => ({}),
      auditReplacementActor: () => null,
      foldReplacementCoverage: () => ({}),
      getRoleWorkEvidence: () => null,
    },
    livingStateStore: {
      buildDefaultState: () => world.buildUniverseState({ actors: [] }),
      writeState: (_state, batch) => { writes.push(batch); return answers.shift() || { success: true }; },
      flushDurably: () => ({ success: true }),
    },
  });
  world.installUniverse({ runtime: api, actors: [world.actor("a-1")] });
  return { api, warns, writes, errors };
}

const refused = () => ({ success: false, errorMsg: "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID", rolledBack: true,
  error: new Error("Living Universe V2 snapshot failed validation: actors.a-1 currentSystemID mirrors flights.f, which is not saved") });

test("a refused save keeps its rows pending, names its reason once, and is counted", () => {
  const f = fixture([refused(), refused()]);
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(1000), false);
  assert.equal(f.warns.length, 1);
  assert.match(f.warns[0], /SNAPSHOT_INVALID \(.*actors\.a-1 currentSystemID mirrors flights\.f, which is not saved\)/);
  assert.match(f.warns[0], /rolled back and the previous save stands/);
  assert.deepEqual(f.api._testing.persistenceBatchForTest().dirtyActorIDs, ["a-1"], "the row is still pending");

  assert.equal(f.api.persistence.checkpoint(2000), false);
  assert.equal(f.warns.length, 1, "the same reason is not printed again");
  let persistence = f.api.getStatus(2000).persistence;
  assert.equal(persistence.failedSaves, 2);
  assert.equal(persistence.rolledBackSaves, 2);

  assert.equal(f.api.persistence.checkpoint(3000), true, "the next save lands");
  assert.deepEqual(f.writes.at(-1).dirtyActorIDs, ["a-1"], "with the rows the refused saves carried");
  persistence = f.api.getStatus(3000).persistence;
  assert.equal(persistence.checkpoints, 1);
  assert.equal(persistence.failedSaves, 2, "the count stays for the operator");
});

test("after a save lands, the same failure is reported again", () => {
  const f = fixture([refused(), { success: true }, refused()]);
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(1000), false);
  assert.equal(f.api.persistence.checkpoint(2000), true);
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(3000), false);
  assert.equal(f.warns.length, 2);
});

// TORN RULING v3: after a rolled-back delta the first retry restates every row from memory, once per
// failure streak. That heals a store a delta could not (MJW:473: a full rewrite writes every flight row).
const notSaving = f => f.api.getStatus(0).persistence.notSaving;
test("the first retry after a rolled-back delta is a full rewrite, and a landed one clears the streak", () => {
  const f = fixture([refused(), { success: true }, refused(), { success: true }]);
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(1000), false);
  assert.equal(f.writes[0].fullRewrite, false, "the refused save was a delta");
  assert.equal(f.api.persistence.checkpoint(2000), true);
  assert.equal(f.writes[1].fullRewrite, true, "the retry restates every row");
  assert.equal(notSaving(f), null, "no health alarm while the heal is pending or after it landed");
  assert.equal(f.api.getStatus(2000).persistence.healingFullRewrites, 1);
  // A new streak gets its own heal.
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(3000), false);
  assert.equal(f.api.persistence.checkpoint(4000), true);
  assert.equal(f.writes[3].fullRewrite, true);
  assert.deepEqual(f.errors, []);
});

test("a heal that fails too is not repeated in the streak, and LU reports it is not saving", t => {
  // sinceMs is wall-clock ms (the Monitor prints it against its own Date.now()); the checkpoint argument
  // is the LU clock, which can run offset: here it is 1,000,000 ms behind the wall clock.
  t.mock.timers.enable({ apis: ["Date"], now: 1_002_000 });
  const f = fixture([refused(), refused(), refused(), refused(), { success: true }]);
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(1000), false);
  assert.equal(f.api.persistence.checkpoint(2000), false);
  assert.equal(f.writes[1].fullRewrite, true, "the one heal of the streak");
  assert.deepEqual(notSaving(f), { sinceMs: 1_002_000, failedSaves: 2, lastError: "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID - saves blocked for npcRuntimeState" });
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0], /HEALTH: LU is NOT SAVING since 1970-01-01T00:16:42\.000Z \(2 failed saves in a row, last LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID - saves blocked for npcRuntimeState\)/);
  assert.equal(f.api.persistence.checkpoint(3000), false);
  assert.equal(f.writes[2].fullRewrite, false, "no second full rewrite in the streak");
  assert.equal(f.errors.length, 1, "the alarm repeats every 5 minutes, not every save");
  assert.equal(f.api.persistence.checkpoint(303000), false);
  assert.equal(f.errors.length, 2);
  assert.equal(notSaving(f).failedSaves, 4);
  assert.equal(notSaving(f).sinceMs, 1_002_000, "since the first failure that was not healed (wall clock)");
  assert.deepEqual(f.writes.at(-1).dirtyActorIDs, ["a-1"], "the pending rows are still carried");
  assert.equal(f.api.persistence.checkpoint(304000), true);
  assert.equal(notSaving(f), null, "a save that lands clears it");
});

// R11 MUST A: the heal asks for its full rewrite on its own flag. A markFullRewrite() that arrives
// while the heal is pending must survive the heal failing: the next save is still a full rewrite.
test("a full rewrite asked for during a streak survives a failed heal", () => {
  const f = fixture([refused(), refused(), refused(), { success: true }]);
  f.api._testing.markActorDirtyForTest("a-1");
  assert.equal(f.api.persistence.checkpoint(1000), false);
  assert.equal(f.api.getStatus(1000).persistence.pending.healRewritePending, true);
  f.api._testing.markFullRewriteForTest();
  assert.equal(f.api.persistence.checkpoint(2000), false);
  assert.equal(f.writes[1].fullRewrite, true, "the heal");
  assert.equal(f.api.getStatus(2000).persistence.pending.healRewritePending, false, "no second heal");
  assert.equal(f.api.getStatus(2000).persistence.pending.fullRewriteRequired, true, "the asked-for full rewrite is kept");
  assert.equal(f.api.persistence.checkpoint(3000), false);
  assert.equal(f.writes[2].fullRewrite, true, "still a full rewrite: markFullRewrite() asked for it");
  assert.equal(f.api.persistence.checkpoint(4000), true);
  assert.equal(f.writes[3].fullRewrite, true);
  assert.equal(f.api.getStatus(4000).persistence.pending.fullRewriteRequired, false, "cleared by the save that landed");
});

// Coord C4: a full rewrite that keeps failing costs seconds of tick time per try at 10k pilots, so its
// retry gap doubles from the persistence interval (5 s for this one-pilot world) up to 5 minutes; a
// delta failure keeps the plain interval, and a save that lands resets it.
test("a full rewrite that keeps failing is retried at a doubling gap, capped at 5 minutes", () => {
  const f = fixture([...Array.from({ length: 9 }, refused), { success: true }]);
  const gap = () => f.api.getStatus(0).persistence.pending.retryGapMs;
  f.api._testing.markFullRewriteForTest();
  let now = 0;
  const tryAt = ms => { now = ms; return f.api._testing.persistForTest(ms); };
  tryAt(10_000);
  assert.equal(f.writes.length, 1);
  assert.equal(gap(), 5_000, "after one failed full rewrite: the interval");
  tryAt(14_999); assert.equal(f.writes.length, 1, "inside the gap: no try");
  tryAt(15_000); assert.equal(f.writes.length, 2);
  assert.equal(gap(), 10_000);
  tryAt(24_999); assert.equal(f.writes.length, 2);
  tryAt(25_000); assert.equal(f.writes.length, 3);
  assert.equal(gap(), 20_000);
  for (let i = 0; i < 6; i += 1) tryAt(now + gap());
  assert.equal(f.writes.length, 9);
  assert.equal(gap(), 300_000, "capped at 5 minutes");
  assert.ok(f.writes.every(batch => batch.fullRewrite === true));
  tryAt(now + 300_000);
  assert.equal(f.writes.length, 10, "the save that lands");
  assert.equal(gap(), 5_000, "reset by a landed save");
});
