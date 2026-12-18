"use strict";
// Shared harness for the b35 mining-hold rows (miningHoldClamp / miningHoldClampWorld): a two-pilot mining
// flight whose virtual duty returns frozen allocations of `quantity` units, run through the real runtime.
const fitted = require("../../src/space/npc/governance/fittedShipProfile");
const world = require("./livingWorld");
const { createLivingUniverseRuntime } = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createVirtualMiningTransactionService } = require("../../src/services/mining/virtualMiningTransactions");
const clone = value => structuredClone(value);
const SYSTEM = 30000001, BELT = 40000001;

function build(t, { quantity, profile = {}, shipTypeID = 17478, realProfile = false, resolverThrows = false }) {
  // A real hull is resolved from its ship type alone: no NPC profile, so no doctrine loadout lookup.
  const profileID = realProfile ? null : "test_miner";
  t.mock.method(fitted, "resolveActorSkillMap", () => new Map());
  // REAL profiles through the real capacity rule (no haulCapacityForTypeM3 stub): the clamp and the cycle share it.
  if (resolverThrows) t.mock.method(fitted, "resolveActorFittedProfile", () => { throw new Error('no published item named "Cormorant" in regional combat hull'); });
  else if (!realProfile) t.mock.method(fitted, "resolveActorFittedProfile", () => profile);
  const pilots = ["m1", "m2"].map(id => world.actor(id, { shipTypeID, profileID, currentSystemID: SYSTEM }));
  const flight = world.flight("miners", pilots, { currentSystemID: SYSTEM, routeID: "r", miningManifest: {
    cycleID: "clamp-cycle", activityTimeMultiplier: 1, startedAtMs: 1000, systemID: SYSTEM, beltID: BELT, resourceFamily: "ore", ore: [] } });
  const state = world.buildUniverseState({ actors: pilots, flights: [flight] });
  let source = { entities: { 91: { entityID: 91, beltID: BELT, yieldTypeID: 1230, yieldKind: "ore",
    unitVolume: 0.1, remainingQuantity: 5_000_000, revision: 0 } } };
  const sourceOwner = createVirtualMiningTransactionService({ tableName: "miningRuntimeState", repository: {
    read: () => ({ success: true, data: source }),
    write: (_table, _path, value) => { source = clone(value); return { success: true }; },
    flushTableAsync: () => ({ success: true, handedOff: true }),
    flushTableSync: () => ({ success: true }),
  } });
  const stateStore = { writeState() { return { success: true }; }, flushDurably() { return { success: true }; } };
  const seen = { capacities: [] };
  const cycles = {
    listOffGridMineables: () => [{ ...source.entities[91], remainingQuantity: 5_000_000 }],
    buildOffGridYieldSnapshots: () => [{ durationMs: 1000 }],
    runOffGridMiningCycles({ mineables, capacityM3 }) { seen.capacities.push(capacityM3); return { mineables, cyclesRun: 1,
      allocations: [{ entityID: 91, yieldTypeID: 1230, unitVolume: 0.1,
        requestedQuantity: quantity, transferredQuantity: quantity, wastedQuantity: 0 }] }; },
  };
  const warns = [];
  const options = { livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, getFlightCargo: () => [], getActorCargo: () => [] }, spaceRuntime: { scenes: new Map() },
    miningRuntimeState: sourceOwner, miningOffGridCycleService: cycles,
    livingStateStore: stateStore, npcData: { getNpcProfile: () => ({}), getNpcLoadout: () => ({}) },
    itemTypeRegistry: { resolveItemByTypeID: () => ({ name: "Veldspar", volume: 0.1 }) },
    log: { info() {}, warn: line => warns.push(String(line)), debug() {} } };
  const route = { routeID: "r", systemID: SYSTEM, dutyAnchorID: BELT, resourceFamily: "ore" };
  const runtime = createLivingUniverseRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, 1000);
  return { runtime, state, route, options, warns, seen };
}
const volumeOf = actor => actor.miningHold.ore.reduce((sum, row) => sum + row.quantity * row.volume, 0);
module.exports = { build, volumeOf, SYSTEM, world, fitted };
