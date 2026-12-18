"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const clone = value => structuredClone(value);
const SYSTEM = 30000001, BELT = 40000001;

test("the real off-grid caller fences frozen pilot allocations before source handoff and replays exact cargo after crash", t => {
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  t.mock.method(fitted, "resolveActorFittedProfile", () => ({}));
  t.mock.method(fitted, "haulCapacityForTypeM3", () => 1000);
  const pilots = ["m1", "m2"].map(id => world.actor(id, { shipTypeID: 17478, currentSystemID: SYSTEM }));
  const flight = world.flight("miners", pilots, { currentSystemID: SYSTEM, routeID: "r", miningManifest: {
    cycleID: "frozen-cycle", activityTimeMultiplier: 1, startedAtMs: 1000, systemID: SYSTEM, beltID: BELT, resourceFamily: "ore", ore: [] } });
  let state = world.buildUniverseState({ actors: pilots, flights: [flight] });
  let durableLU = clone(state), stagedLU = null, writes = 0, rolls = 0, blocked = true;
  let source = { entities: { 91: { entityID: 91, beltID: BELT, yieldTypeID: 1230, yieldKind: "ore",
    unitVolume: 0.1, remainingQuantity: 15, revision: 0 } } };
  let durableSource = clone(source);
  const sourceOwner = createVirtualMiningTransactionService({ tableName: "miningRuntimeState", repository: {
    read: () => ({ success: true, data: source }),
    write: (_table, _path, value) => { source = clone(value); return { success: true }; },
    flushTableAsync: () => blocked ? { success: true, blocked: true, pendingDirty: true }
      : (durableSource = clone(source), { success: true, handedOff: true }),
    flushTableSync: () => { throw Error("BLOCKING_SOURCE_FENCE"); },
  } });
  const stateStore = {
    writeState(snapshot) { writes++; stagedLU = clone(snapshot); return { success: true }; },
    flushDurably() { durableLU = clone(stagedLU); return { success: true }; },
  };
  const miningState = { applyPersistedMiningBatch(request, options) {
    const saved = durableLU.flights.miners.miningManifest;
    assert.ok(saved.pendingVirtualMining, "the recovery allocations must be durable before the debit");
    assert.equal(saved.simulatedDurationMs, 1000);
    return sourceOwner.applyPersistedMiningBatch(request, options);
  } };
  const cycles = {
    listOffGridMineables: () => [{ ...source.entities[91], remainingQuantity: 100 }],
    buildOffGridYieldSnapshots: () => [{ durationMs: 1000 }],
    runOffGridMiningCycles({ mineables }) { rolls++; return { mineables, cyclesRun: 1,
      allocations: [{ entityID: 91, yieldTypeID: 1230, unitVolume: 0.1,
        requestedQuantity: 11, transferredQuantity: 16, wastedQuantity: 2 }] }; },
  };
  const options = { livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, getFlightCargo: () => [], getActorCargo: () => [] }, spaceRuntime: { scenes: new Map() }, miningRuntimeState: miningState, miningOffGridCycleService: cycles,
    livingStateStore: stateStore, npcData: { getNpcProfile: () => ({}), getNpcLoadout: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ name: "Veldspar", volume: 0.1 }) },
    log: { info() {}, warn() {}, debug() {} } };
  const route = { routeID: "r", systemID: SYSTEM, dutyAnchorID: BELT, resourceFamily: "ore" };
  const make = () => { const runtime = createLivingUniverseRuntime(options); runtime._testing.setRuntimeStateForTest(state, 1000); return runtime; };
  let runtime = make();
  assert.equal(runtime.machines.completeVirtualMiningDuty(options.spaceRuntime, route, state.flights.miners, 2000), false);
  assert.equal(rolls, 2); assert.equal(writes, 1);
  assert.equal(state.actors.m1.miningHold.ore.length, 0);
  // Warm pending retries must not enumerate the unrelated population or re-roll.
  for (let i = 0; i < 5000; i++) state.actors["unrelated-" + i] = { actorID: "unrelated-" + i };
  state.actors = new Proxy(state.actors, { ownKeys() { throw Error("PENDING_POPULATION_SCAN"); } });
  for (let i = 0; i < 30; i++) assert.equal(runtime.machines.completeVirtualMiningDuty(options.spaceRuntime, route, state.flights.miners, 9000 + i), false);
  assert.equal(rolls, 2); assert.equal(writes, 1);
  // Crash after source journaling but before cargo publication. The saved LU
  // intent still owns the exact old duration and both pilots' random outcomes.
  blocked = false;
  sourceOwner.applyPersistedMiningBatch({ transactionID: "frozen-cycle:virtual:0:1000", eventID: "miners", systemID: SYSTEM,
    beltID: BELT, allocations: [{ entityID: 91, requestedQuantity: 22 }] }, { isSystemSceneLoaded: () => false, nowMs: 2000 });
  source = clone(durableSource); state = clone(durableLU); runtime = make();
  assert.equal(runtime.machines.completeVirtualMiningDuty(options.spaceRuntime, route, state.flights.miners, 12000), true);
  assert.equal(rolls, 2, "cold replay uses the frozen per-pilot allocations");
  assert.equal(source.entities[91].remainingQuantity, 0);
  const accounting = state.flights.miners.miningManifest.virtualMiningAccounting;
  assert.deepEqual([accounting.depletedUnits, accounting.transferredUnits, accounting.wastedUnits, accounting.criticalUnits], [15, 20, 4, 9]);
  assert.equal(state.actors.m1.miningHold.ore[0].quantity, 9);
  assert.equal(state.actors.m2.miningHold.ore[0].quantity, 11);
  assert.equal(runtime.machines.completeVirtualMiningDuty(options.spaceRuntime, route, state.flights.miners, 13000), true);
  assert.equal(state.actors.m1.miningHold.ore[0].quantity + state.actors.m2.miningHold.ore[0].quantity, 20);
});
