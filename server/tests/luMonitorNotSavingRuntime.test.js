"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
require("./helpers/testEnv")({ livingUniverse: true,
  luMonitorBridgeHandshake: path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-notsaving-")), "bridge.json") });
const test = require("node:test");
const assert = require("node:assert/strict");

// b29 save health, end to end on the REAL Living Universe runtime (R11 MUST 2, coord NOTSAVING RULING v1):
// a save streak the store refuses (heal included) sets getStatus().persistence.notSaving; the Monitor's
// collectUniverse -> mergeUniverse carries { notSaving, failedSaves, rolledBackSaves } to the page, and
// sinceMs is wall-clock epoch ms -- the clock the Monitor measures "ago" against (serverTime = Date.now()).
// Runtime fixture as server/tests/livingUniversePersistFailure.test.js (Disk Saves 7). The save-health change is
// on this stack, so a runtime without persistence.notSaving fails here instead of skipping (R12: no silent skip).
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const monitor = require("../src/_secondary/luMonitor/server").__testing;
const { mergeUniverse } = require("../../tools/lu-monitor/universe.js");
monitor.useLogger({ debug() {}, warn() {}, err() {} });

function fixture(answers, blockedTables) {
  const api = createLivingUniverseRuntime({
    config: require("../src/config"),
    ...(blockedTables ? { blockedTables } : {}),
    log: { info() {}, warn() {}, debug() {}, error() {} },
    spaceRuntime: { scenes: new Map() },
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
      writeState: () => answers.shift() || { success: true },
      flushDurably: () => ({ success: true }),
    },
  });
  world.installUniverse({ runtime: api, actors: [world.actor("a-1")] });
  return api;
}
const refused = () => ({ success: false, errorMsg: "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID", rolledBack: true,
  error: new Error("snapshot failed validation") });
const offline = () => ({ nowMs: Date.now(), available: false, message: "no snapshot", snapshot: {},
  population: { pilots: 0, presence: {}, activities: {}, families: {}, phases: {} }, encounters: [] });

test("real runtime: a refused save streak reaches the Monitor page as persistence.notSaving, on the wall clock", () => {
  const api = fixture([refused(), refused(), refused()]);
  assert.ok(Object.hasOwn(api.getStatus(Date.now()).persistence || {}, "notSaving"),
    "the runtime reports persistence.notSaving (a rename must fail here, not skip)");
  const seams = { config: {}, livingUniverse: api };
  monitor.invalidateUniverseCache();
  const fine = monitor.collectUniverse(seams, Date.now());
  assert.equal(fine.running, true, `the Monitor reads a running Living Universe: ${JSON.stringify(fine).slice(0, 200)}`);
  assert.equal(mergeUniverse(fine, offline()).persistence.notSaving, null, "saving fine: notSaving null on the page");
  api._testing.markActorDirtyForTest("a-1");
  const before = Date.now();
  // LU clock values far from the wall clock: the stamp must not come from them.
  assert.equal(api.persistence.checkpoint(1000), false);
  assert.equal(api.persistence.checkpoint(2000), false, "the heal fails too: LU is not saving");
  const after = Date.now();
  monitor.invalidateUniverseCache();
  const page = mergeUniverse(monitor.collectUniverse(seams, Date.now()), offline()).persistence;
  assert.equal(page.notSaving.failedSaves, 2);
  assert.equal(page.notSaving.lastError, "LIVING_UNIVERSE_STORAGE_SNAPSHOT_INVALID - saves blocked for npcRuntimeState");
  assert.ok(page.notSaving.sinceMs >= before && page.notSaving.sinceMs <= after,
    `sinceMs is wall-clock epoch ms (${page.notSaving.sinceMs} not in ${before}..${after})`);
  assert.equal(page.failedSaves, 2, "the since-boot counter rides along");
  assert.ok(Number.isFinite(page.rolledBackSaves));
  assert.deepEqual(Object.keys(page).sort(), ["failedSaves", "notSaving", "rolledBackSaves"],
    "nothing else from status.persistence reaches the page");
});

// R23 28 Nov: a table other than the population one held as refused by the gameStore (e.g. a corp table) must
// reach the same NOT SAVING field, and clear when the gameStore no longer holds it.
test("real runtime: a refused non-population table (playerCorpMembers) is named on the NOT SAVING field and clears", () => {
  let held = ["playerCorpMembers"];
  const api = fixture([], () => held);
  const seams = { config: {}, livingUniverse: api };
  monitor.invalidateUniverseCache();
  const page = mergeUniverse(monitor.collectUniverse(seams, Date.now()), offline()).persistence;
  assert.ok(page.notSaving, "a held table alone makes LU report NOT SAVING");
  assert.match(page.notSaving.lastError, /saves blocked for playerCorpMembers/);
  held = [];
  monitor.invalidateUniverseCache();
  assert.equal(mergeUniverse(monitor.collectUniverse(seams, Date.now()), offline()).persistence.notSaving, null);
});

// R23 28 Nov: the DEFAULT source (no options.blockedTables): the real gameStore holds a refused LU-lane table
// (its own direct-lane failure handler), the runtime names it, and the store's next ack for that table clears it.
// Mutant: gameStore.getBlockedTables -> [] turns this row red (the injected-source row above cannot).
test("real runtime + real gameStore: a refused playerCorpMembers batch is named by the default blocked-tables source and clears on ack", () => {
  const store = require("../src/gameStore");
  const api = fixture([]);
  const seams = { config: {}, livingUniverse: api };
  store._handleDirectLaneFailureForTests({ table: "playerCorpMembers", operationId: 1,
    error: 'save refused upsert of playerCorpMembers row "member:1": CHECK constraint failed' });
  try {
    monitor.invalidateUniverseCache();
    const page = mergeUniverse(monitor.collectUniverse(seams, Date.now()), offline()).persistence;
    assert.ok(page.notSaving, "a held table reaches NOT SAVING through the default source");
    assert.match(page.notSaving.lastError, /saves blocked for playerCorpMembers/);
  } finally {
    store._handleAcknowledgedForTests({ table: "playerCorpMembers", operationId: 0 });
  }
  monitor.invalidateUniverseCache();
  assert.equal(mergeUniverse(monitor.collectUniverse(seams, Date.now()), offline()).persistence.notSaving, null);
});

// PF16: ONE source for "not saving". A held table with a population save that LANDS: the signal read through
// persistence.getNotSaving() (what a tool outside the Monitor reads) equals the status one, and clears with the hold.
// (The metric-object half of the fix is bitten by the next row: a failed streak inside the hold keeps its sinceMs.)
test("PF16 one not-saving signal: held table + landed save, tool read equals status read, both clear with the hold", () => {
  let held = ["playerCorpMembers"];
  const api = fixture([{ success: true }], () => held);
  api._testing.markActorDirtyForTest("a-1");
  assert.equal(api.persistence.checkpoint(1000), true, "the population save itself lands");
  const tool = api.persistence.getNotSaving();
  assert.ok(tool, "a tool reading the one signal sees NOT SAVING while a table is held");
  assert.match(tool.lastError, /^DIRECT_WRITE_REFUSED - saves blocked for playerCorpMembers/);
  assert.deepEqual(tool, api.getStatus(Date.now()).persistence.notSaving, "tool read and status read agree");
  held = [];
  assert.equal(api.persistence.getNotSaving(), null, "clears with the hold");
  assert.equal(api.getStatus(Date.now()).persistence.notSaving, null);
});

// PF16 metric-object half: the hold is stored in persistenceMetrics.notSaving once the save lands, so a streak of
// failed saves that starts while the hold is up keeps the hold's own sinceMs (one NOT SAVING episode, one start).
// Mutants: success-branch `currentNotSaving();` removed, or the getter's metric store removed -> the failure
// stamps a fresh sinceMs and this row goes red.
test("PF16 a failed-save streak inside a table hold keeps the hold's sinceMs (one episode, one start)", () => {
  const api = fixture([{ success: true }, refused(), refused(), refused()], () => ["playerCorpMembers"]);
  api._testing.markActorDirtyForTest("a-1");
  assert.equal(api.persistence.checkpoint(1000), true);
  // Nobody reads the signal here: only the save's own call may have stamped the hold.
  const landedAt = Date.now();
  const spinUntil = landedAt + 5;
  while (Date.now() < spinUntil) { /* the wall clock must move so a fresh stamp differs */ }
  api._testing.markActorDirtyForTest("a-1");
  api.persistence.checkpoint(2000);
  api.persistence.checkpoint(3000);
  const status = api.getStatus(Date.now()).persistence.notSaving;
  assert.ok(status.failedSaves > 0, "the failed streak is now the reported cause");
  assert.ok(status.sinceMs <= landedAt, `the episode keeps the start the landed save stamped (${status.sinceMs} > ${landedAt})`);
  assert.deepEqual(api.persistence.getNotSaving(), status, "tool read and status read still agree");
});
