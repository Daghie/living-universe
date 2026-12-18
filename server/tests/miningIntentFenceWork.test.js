"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
// Deterministic work counts for the mining intent fence (model: territoryIndustryPerformance.test.js).
// A completed off-grid duty makes its frozen intent durable before the source debit. That runs once
// per duty, so it must cost one stored row, not a read and rewrite of the whole population snapshot
// (miningDutyStopWorld went 107 s -> 233 s when it did). Wall time is measured separately.
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("path");
const world = require("./helpers/livingWorld");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const { createSplitStorage } = require("../src/gameStore/splitStorage");
const { createFakePersistenceStore } = require("./helpers/fakePersistenceStore");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const clone = value => structuredClone(value);

const PATHS = { manifest: "/m", meta: "/meta", widgets: "/widgets" };
function build() {
  const database = createFakePersistenceStore();
  const storage = createSplitStorage({ database, tableName: "t", label: "T", errorNamespace: "T_STORAGE", batchTokenPrefix: "T",
    storageSchemaVersion: 2, rowKeySeparator: "|", paths: PATHS,
    collectionSpecs: [{ stateKey: "widgets", path: PATHS.widgets, idField: "widgetID" }],
    normalizeState: raw => ({ updatedAtMs: 0, widgets: {}, ...raw }), buildDefaultState: () => ({ updatedAtMs: 0, widgets: {} }),
    buildMeta: state => ({ updatedAtMs: state.updatedAtMs }) });
  return { database, storage };
}
function seeded(count) {
  const { database, storage } = build();
  const state = { updatedAtMs: 5, widgets: {} };
  for (let i = 0; i < count; i++) state.widgets["w" + i] = { widgetID: "w" + i, size: i };
  assert.equal(storage.writeState(state, {}, "/legacy").success, true);
  return { database, storage, state };
}

test("one stored row is restated with two reads and one write whatever the population size", () => {
  for (const population of [10, 2000]) {
    const { database, storage, state } = seeded(population);
    database.reads.length = 0; database.writes.length = 0;
    state.widgets.w3 = { widgetID: "w3", size: -1, intent: { cycle: 1 } };
    assert.deepEqual(storage.writeStoredEntityRow("widgets", "w3", state.widgets.w3), { success: true, unchanged: false });
    assert.deepEqual(database.reads.map(r => r.path), ["/m", "/widgets/w3"], "manifest and the one row, no collection read");
    assert.deepEqual(database.writes.map(w => w.path), ["/widgets/w3"], "no manifest, meta or sibling rewrite");
    assert.deepEqual(storage.writeStoredEntityRow("widgets", "w3", state.widgets.w3), { success: true, unchanged: true });
    assert.equal(database.writes.length, 1, "an unchanged row is not rewritten");
    // The snapshot stays valid and the next whole save sees the row as already stored.
    assert.equal(storage.inspectSnapshot({ includeState: false, validateRecords: false, validateCounts: true }).valid, true);
    database.writes.length = 0;
    assert.equal(storage.writeState(state, { dirtyWidgetIDs: ["w3"] }, "/legacy").stats.collections.widgets.upserts, 0);
  }
});

test("a row that is not stored, a wrong id or an unfinished manifest is left to the whole save", () => {
  const { database, storage, state } = seeded(5);
  database.writes.length = 0;
  assert.equal(storage.writeStoredEntityRow("widgets", "new", { widgetID: "new" }).success, false);
  assert.equal(storage.writeStoredEntityRow("widgets", "w1", { widgetID: "other" }).success, false);
  assert.equal(storage.writeStoredEntityRow("nope", "w1", state.widgets.w1).success, false);
  database.write("t", "/m", { ...database.dump().t.m, status: "building" });
  database.writes.length = 0;
  assert.equal(storage.writeStoredEntityRow("widgets", "w1", { widgetID: "w1", size: 99 }).success, false);
  assert.equal(database.writes.length, 0);
});

function harness(storedFlight) {
  const SYSTEM = 30000001, BELT = 40000001;
  const pilots = ["m1"].map(id => world.actor(id, { shipTypeID: 17478, currentSystemID: SYSTEM }));
  const flight = world.flight("miners", pilots, { currentSystemID: SYSTEM, routeID: "r", miningManifest: {
    cycleID: "c", activityTimeMultiplier: 1, startedAtMs: 1000, systemID: SYSTEM, beltID: BELT, resourceFamily: "ore", ore: [] } });
  const state = world.buildUniverseState({ actors: pilots, flights: [flight] });
  const calls = { writeState: 0, writeStoredFlight: 0, flush: 0 };
  let source = { entities: { 91: { entityID: 91, beltID: BELT, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 50, revision: 0 } } };
  const sourceOwner = createVirtualMiningTransactionService({ tableName: "miningRuntimeState", repository: {
    read: () => ({ success: true, data: source }), write: (_t, _p, v) => { source = clone(v); return { success: true }; },
    flushTableAsync: () => ({ success: true, handedOff: true }), flushTableSync: () => ({ success: true }) } });
  const options = { livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, getFlightCargo: () => [], getActorCargo: () => [] }, spaceRuntime: { scenes: new Map() },
    miningRuntimeState: { applyPersistedMiningBatch: (request, o) => sourceOwner.applyPersistedMiningBatch(request, o) },
    miningOffGridCycleService: {
      listOffGridMineables: () => [{ ...source.entities[91] }],
      buildOffGridYieldSnapshots: () => [{ durationMs: 1000 }],
      runOffGridMiningCycles: ({ mineables }) => ({ mineables, cyclesRun: 1, allocations: [{ entityID: 91, yieldTypeID: 1230,
        unitVolume: 0.1, requestedQuantity: 5, transferredQuantity: 5, wastedQuantity: 0 }] }) },
    livingStateStore: { writeState() { calls.writeState++; return { success: true }; },
      ...(storedFlight ? { writeStoredFlight(f) { calls.writeStoredFlight++; return storedFlight(f); } } : {}),
      flushDurably() { calls.flush++; return { success: true }; } },
    npcData: { getNpcProfile: () => ({}), getNpcLoadout: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ name: "Veldspar", volume: 0.1 }) },
    log: { info() {}, warn() {}, debug() {} } };
  const route = { routeID: "r", systemID: SYSTEM, dutyAnchorID: BELT, resourceFamily: "ore" };
  const runtime = createLivingUniverseRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, 1000);
  return { runtime, options, route, flight: state.flights.miners, calls };
}

test("a duty fences its intent with one stored row and no whole-population save", t => {
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  t.mock.method(fitted, "resolveActorFittedProfile", () => ({}));
  t.mock.method(fitted, "haulCapacityForTypeM3", () => 1000);
  const run = harness(() => ({ success: true }));
  run.runtime.machines.completeVirtualMiningDuty(run.options.spaceRuntime, run.route, run.flight, 2000);
  assert.deepEqual(run.calls, { writeState: 0, writeStoredFlight: 1, flush: 1 });
});

test("a flight the snapshot does not hold yet falls back to the whole save, once", t => {
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  t.mock.method(fitted, "resolveActorFittedProfile", () => ({}));
  t.mock.method(fitted, "haulCapacityForTypeM3", () => 1000);
  const run = harness(() => ({ success: false, errorMsg: "ROW_NOT_STORED" }));
  run.runtime.machines.completeVirtualMiningDuty(run.options.spaceRuntime, run.route, run.flight, 2000);
  assert.deepEqual(run.calls, { writeState: 1, writeStoredFlight: 1, flush: 1 });
});
