"use strict";
// LU Fights open item: the kill of a DETACHED reserve tackler is booked once, to the parent's actor, through the production kill proof
// (confirmed capsuleer outcome) - not merely "pending". Fixture: the survivors-style fake world; the chaser's record is registered by hand
// (the spawn path is covered in pirateGangsWorld).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime"));
const world = require("./helpers/livingWorld");

const SYSTEM = 30001446, FAR = 30001447, HOME = 30000140, NOW = 1800000000000;

function fixture({ confirmed }) {
  const entities = new Map([[7001, { itemID: 7001, lockedTargets: new Map(), activeModuleEffects: new Map() }]]);   // 7002 (the chaser) is dead
  const mk = (id) => ({ systemID: id, sessions: new Map([[1, {}]]), getEntityByID: i => (id === SYSTEM ? entities.get(i) : null),
    removeDynamicEntity() {} });
  const space = { scenes: new Map([[SYSTEM, mk(SYSTEM)], [FAR, mk(FAR)]]) };
  const rows = {}, receipts = new Map(), demands = [];
  const storage = { list: c => structuredClone(rows[c] || {}), get: (c, id) => structuredClone(rows[c]?.[id] || null),
    put(c, id, row) { (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row); } };
  const runtime = createLivingUniverseRuntime({ config: {}, spaceRuntime: space,
    npcService: { getControllerByEntityID: () => ({}), destroyNpcControllerByEntityID: id => entities.delete(id) },
    nativeNpcStore: { getNativeEntity: () => null, listNativeModulesForEntity: () => [], listNativeCargoForEntity: () => [] },
    npcData: { getNpcProfile: () => ({ shipTypeID: 50 }), getNpcLoadout: () => ({ modules: [], cargo: [] }) },
    livingStateStore: { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) },
    capsuleerStorage: storage,
    worldData: { ...require("../src/space/worldData"), getStationByID: id => id === 100 ? { stationID: 100, solarSystemID: HOME } : null,
      getSolarSystemByID: () => ({ security: 0.8 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
    corporationStockLedger: { deployments: { lose(d) { receipts.set(d.operationID, structuredClone(d)); return { success: true }; } } },
    livingEconomyRuntime: { registerReplacementLoss: d => { demands.push(d); return ["replacement-demand"]; },
      registerSalvageOpportunity: () => {}, shouldHoldReplacementFlight: () => false } });
  const actors = [7001, 7002].map(id => world.actor(`actor-${id}`, { liveEntityID: id, flightID: "flight", currentSystemID: SYSTEM, role: "police",
    corporationID: 999, homeStationID: 100, homeSystemID: HOME, pilot: { characterID: id + 100 }, shipTypeID: 50, stockDrawn: true,
    stockReservationID: `issued-${id}`, stockGeneration: 0 }));
  const flight = world.flight("flight", actors, { currentSystemID: SYSTEM, family: "police", materialized: true, entityIDs: [7001], phase: "gate_dwell",
    nextTransitionAtMs: NOW + 999999, routeID: "route", homeStationID: 100, homeSystemID: HOME });
  const { state } = world.installUniverse({ runtime, actors, flights: [flight], nowMs: NOW });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "route", systemIDs: [SYSTEM], kind: "network", endpointStationIDs: [100, 100] }]);
  if (confirmed) {
    const pilot = { ownerKind: "livingUniverse", worldCreatedAtMs: state.createdAtMs, pilotID: actors[1].actorID, characterID: actors[1].pilot.characterID,
      issueToken: actors[1].stockReservationID, generation: actors[1].stockGeneration, cloneHome: { stationID: 100, systemID: HOME },
      lossesBefore: 0, replacementsBefore: 0 };
    const id = require("../src/_secondary/capsuleerRecovery/outcomes").outcomeKey(7002, pilot);
    storage.put("outcomes", id, { id, version: 1, phase: "confirmed", pilot, sourceEntityID: 7002, systemID: FAR, preparedAtMs: NOW, confirmedAtMs: NOW,
      removalConfirmed: true, nextWakeAtMs: NOW, evidence: { wreckID: 8002 } });
    runtime.capsuleerOutcomes.clear();
  }
  const registry = runtime._testing.detachedChasersForTest();
  registry.add({ chaseID: "chase_1", actorID: "actor-7002", parentFlightID: "flight", pseudoID: "flight~chase_1", fromSystemID: SYSTEM, systemID: FAR,
    startedAtMs: NOW, entityID: 7002 });
  return { runtime, space, flight, actors, state, receipts, demands, registry,
    tick: (n = 1) => runtime._testing.tickChasersForTest(space, flight, NOW + n * 1000) };
}

test("a detached reserve KILLED in the far system (confirmed destruction) is booked ONCE as a loss of the parent's actor; the parent is untouched", () => {
  const f = fixture({ confirmed: true });
  const hullsBefore = JSON.stringify([f.flight.entityIDs, f.flight.currentSystemID]);
  f.tick(1); f.tick(2); f.tick(3);
  assert.equal(f.state.metrics.shipLosses, 1, "exactly one loss in the ledger");
  assert.equal(f.receipts.size, 1, "one stock receipt");
  assert.equal(f.demands.length, 1, "one replacement demand");
  assert.equal(f.actors[1].lastRecordedLossEntityID, 7002);
  assert.equal(f.registry.size(), 0, "the chase record is gone: no ghost, no second booking");
  assert.equal(JSON.stringify([f.flight.entityIDs, f.flight.currentSystemID]), hullsBefore, "the parent's own hulls and system never moved");
  assert.equal(f.actors[0].losses || 0, 0, "the wingmate is not charged");
});

test("without the confirmed kill proof nothing is booked and the record waits (no loss by disappearance)", () => {
  const f = fixture({ confirmed: false });
  f.tick(1); f.tick(2);
  assert.equal(f.state.metrics.shipLosses, 0);
  assert.equal(f.receipts.size, 0);
  assert.equal(f.registry.size(), 1);
});
