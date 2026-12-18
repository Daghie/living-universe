"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const conflict = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingConflictRuntime"));
const world = require("./helpers/livingWorld");

const SYSTEM = 30001446;
const HOME = 30000140;
const NOW = 1800000000000;

function fixture({ encounter = false, dead = true, confirmed = true, hot = true, expired = false, supplyHold = false, roamingKernel } = {}) {
  const entities = new Map([7001, 7002].map(itemID => [itemID, {
    itemID, lockedTargets: new Map(hot ? [[9001, {}]] : []),
    activeModuleEffects: new Map(), damageState: { shield: 0.4 },
  }]));
  if (dead) entities.delete(7002);
  const removed = [], demands = [];
  const scene = {
    systemID: SYSTEM, sessions: new Map([[1, {}]]),
    getEntityByID: id => entities.get(id),
    removeDynamicEntity: id => { removed.push(id); entities.delete(id); },
  };
  const space = { scenes: new Map([[SYSTEM, scene]]) };
  const rows = {}, receipts = new Map();
  const storage = {
    list: collection => structuredClone(rows[collection] || {}),
    get: (collection, id) => structuredClone(rows[collection]?.[id] || null),
    put(collection, id, row) {
      (rows[collection] ||= {})[id] = structuredClone(row);
      return structuredClone(row);
    },
  };
  const runtime = createLivingUniverseRuntime({
    config: {}, spaceRuntime: space,
    livingRoamingKernel: roamingKernel,
    livingConflictRuntime: { ...conflict, tick: (state, now, adapters) => conflict.tick(state, now, {
      ...adapters, config: { livingConflictEnabled: true }, allowLegacyScheduling: false,
      activateDistress: undefined, dispatchResponse: undefined,
    }) },
    npcService: {
      getControllerByEntityID: id => entities.has(id) ? {} : null,
      destroyNpcControllerByEntityID: id => { removed.push(id); entities.delete(id); },
    },
    nativeNpcStore: { getNativeEntity: () => null,
      listNativeModulesForEntity: () => [], listNativeCargoForEntity: () => [] },
    npcData: { getNpcProfile: () => ({ shipTypeID: 50 }), getNpcLoadout: () => ({ modules: [], cargo: [] }) },
    livingStateStore: { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) },
    capsuleerStorage: storage,
    worldData: { ...require("../src/space/worldData"),
      getStationByID: id => id === 100 ? { stationID: 100, solarSystemID: HOME } : null,
      getSolarSystemByID: () => ({ security: 0.8 }),
      getStaticSceneForSystem: () => [], getStargatesForSystem: () => [],
    },
    corporationStockLedger: { deployments: {
      lose(details) { receipts.set(details.operationID, structuredClone(details)); return { success: true }; },
    } },
    livingEconomyRuntime: {
      registerReplacementLoss: demand => { demands.push(demand); return ["replacement-demand"]; },
      registerSalvageOpportunity: () => {}, shouldHoldReplacementFlight: () => supplyHold && demands.length > 0,
    },
  });
  const actors = [7001, 7002].map(id => world.actor(`actor-${id}`, {
    liveEntityID: id, flightID: encounter && id === 7002 ? "opponent" : "flight",
    currentSystemID: SYSTEM, role: "police", corporationID: 999,
    homeStationID: 100, homeSystemID: HOME, pilot: { characterID: id + 100 },
    shipTypeID: 50, stockDrawn: true, stockReservationID: `issued-${id}`, stockGeneration: 0,
  }));
  const flight = world.flight("flight", encounter ? [actors[0]] : actors, {
    currentSystemID: SYSTEM, family: "police", materialized: true,
    entityIDs: encounter ? [7001] : [7001, 7002], phase: "gate_dwell",
    nextTransitionAtMs: NOW + 999999, routeID: "route",
    encounterID: encounter ? "encounter" : null,
    homeStationID: 100, homeSystemID: HOME,
  });
  const opponent = world.flight("opponent", [actors[1]], {
    currentSystemID: SYSTEM, materialized: true, entityIDs: [7002], encounterID: "encounter",
    homeStationID: 100, homeSystemID: HOME,
  });
  const battle = {
    encounterID: "encounter", phase: "active", materialized: true, observed: true,
    targetSystemID: SYSTEM, attackerFlightID: "flight", defenderFlightID: "opponent",
    attackerActorIDs: ["actor-7001"], defenderActorIDs: ["actor-7002"], victimActorIDs: [],
    startsAtMs: NOW - 40000, endsAtMs: expired ? NOW - 1 : NOW + 300000,
    scheduledAtMs: NOW - 40000,
  };
  const { state } = world.installUniverse({ runtime, actors,
    flights: encounter ? [flight, opponent] : [flight],
    encounters: encounter ? { encounter: battle } : {}, nextConflictAtMs: NOW + 999999,
  });
  const route = { routeID: "route", systemIDs: [SYSTEM], kind: "network", endpointStationIDs: [100, 100] };
  runtime._testing.setRouteDefinitionsForTest([route]);
  function destroy(entityID, now = NOW) {
    const actor = actors.find(row => row.liveEntityID === entityID);
    const pilot = { ownerKind: "livingUniverse", worldCreatedAtMs: state.createdAtMs,
      pilotID: actor.actorID, characterID: actor.pilot.characterID,
      issueToken: actor.stockReservationID, generation: actor.stockGeneration,
      cloneHome: { stationID: 100, systemID: HOME }, lossesBefore: actor.losses || 0,
      replacementsBefore: actor.replacementCount || 0 };
    const id = require("../src/_secondary/capsuleerRecovery/outcomes").outcomeKey(entityID, pilot);
    // Fixture represents confirmed native destruction, not merely an absent
    // projection. The production confirmed-outcome gate stays enabled.
    storage.put("outcomes", id, { id, version: 1, phase: "confirmed", pilot,
      sourceEntityID: entityID, systemID: SYSTEM, preparedAtMs: now, confirmedAtMs: now,
      removalConfirmed: true, nextWakeAtMs: now, evidence: { wreckID: entityID + 1000 } });
    runtime.capsuleerOutcomes.clear();
    entities.delete(entityID);
  }
  if (dead && confirmed) destroy(7002);
  const tick = (now = NOW) => encounter
    ? runtime.pass.dispatchConflict(space, now)
    : runtime.machines.tickPhysical(space, route, flight, now);
  return { actors, battle, demands, destroy, entities, flight, receipts, removed, route, runtime, scene, space, state, tick };
}

test("a missing projection without confirmed destruction preserves its fit and cannot book a loss", () => {
  const f = fixture({ confirmed: false });
  f.tick(); f.tick(NOW + 1000);
  assert.equal(f.flight.lastError, "PHYSICAL_LOSS_EVIDENCE_PENDING");
  assert.equal(f.state.metrics.shipLosses, 0);
  assert.equal(f.receipts.size, 0); assert.equal(f.demands.length, 0);
  assert.equal(f.actors[1].stockDrawn, true);
  assert.equal(f.actors[1].liveEntityID, 7002);
});

test("defeating the opposing fleet does not remove a survivor fighting the player", () => {
  const f = fixture({ encounter: true });
  const hull = f.entities.get(7001);
  f.actors[0].liveDroneEntityIDs = [8001];
  const drone = { itemID: 8001 };
  f.entities.set(8001, drone);
  f.tick();
  f.tick(NOW + 1000);
  assert.equal(f.entities.get(7001), hull);
  assert.equal(f.entities.get(8001), drone);
  assert.deepEqual(hull.damageState, { shield: 0.4 });
  assert.deepEqual(f.removed, []);
  assert.equal(f.battle.phase, "active");
  assert.deepEqual(f.battle.victimActorIDs, ["actor-7002"]);
});

test("roaming group synchronization cannot remove a fighting flight before its scheduled tick", () => {
  const kernel = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingRoamingKernel"));
  const f = fixture({ supplyHold: true, roamingKernel: {
    ...kernel,
    tick(state, now, adapters) {
      state.groups.group.phase = "transit";
      adapters.onTransition({ group: state.groups.group, kind: "departed" });
      return { changed: true, processed: 1, intersections: [] };
    },
  } });
  f.runtime._testing.setRouteDefinitionsForTest([f.route]);
  f.flight.roamingGroupID = "group";
  f.state.roamingConflict = { groups: { group: {
    groupID: "group", phase: "camping", currentSystemID: SYSTEM,
    memberFlightIDs: ["flight"], nextActionAtMs: NOW + 999999,
  } } };
  for (const now of [NOW, NOW + 1000]) f.runtime.machines.tickRoamingConflict(f.space, now);
  assert.equal(f.entities.has(7001), true);
  assert.equal(f.flight.currentSystemID, SYSTEM);
  assert.equal(f.state.metrics.shipLosses, 1);
  assert.equal(f.demands.length, 1);
});

test("an expired combat window cannot clear fleets still fighting", () => {
  const f = fixture({ encounter: true, dead: false, expired: true });
  f.tick();
  assert.deepEqual([...f.entities.keys()], [7001, 7002]);
  assert.equal(f.battle.phase, "active");
});

test("encounter cleanup resumes once the remaining fleet disengages", () => {
  const f = fixture({ encounter: true });
  f.tick();
  assert.equal(f.entities.has(7001), true);
  f.entities.get(7001).lockedTargets.clear();
  f.tick(NOW + 1000);
  f.tick(NOW + 2000);
  assert.equal(f.battle.phase, "resolved");
  assert.equal(f.state.metrics.shipLosses, 1);
  assert.equal(f.state.metrics.replacements, 1);
  assert.equal(f.demands.length, 1);
});

test("a roaming casualty preserves its wingmate and books the loss only once", () => {
  const f = fixture();
  const hull = f.entities.get(7001);
  for (const now of [NOW, NOW + 1000, NOW + 700000]) f.tick(now);
  assert.equal(f.entities.get(7001), hull);
  assert.deepEqual(f.removed, []);
  assert.equal(f.state.metrics.shipLosses, 1);
  assert.equal(f.state.metrics.replacements, 1);
  assert.equal(f.demands.length, 1);
  assert.equal(f.actors[1].losses, 1);
});

test("tackle alone preserves a survivor after its wingmate dies", () => {
  const f = fixture({ hot: false });
  f.entities.get(7001).passiveDerivedState = { attributes: { 104: 2 } };
  f.tick();
  assert.equal(f.entities.has(7001), true);
});

test("a surviving roaming flight with enough crew continues after combat without recounting its casualty", () => {
  const f = fixture();
  f.tick();
  assert.equal(f.entities.has(7001), true);
  f.entities.get(7001).lockedTargets.clear();
  f.tick(NOW + 1000);
  // internal-docs/DECISIONS-queue-20261002.md, Capsuleer respawn design,
  // owner 3 October 2026, item 4: sufficient survivors continue in place.
  assert.equal(f.flight.materialized, true);
  assert.equal(f.flight.currentSystemID, SYSTEM);
  assert.equal(f.entities.has(7001), true);
  assert.equal(f.actors[0].stockReservationID, "issued-7001");
  assert.equal(f.actors[1].currentSystemID, HOME);
  assert.equal(f.actors[1].stockDrawn, false, "a clone is not a newly granted ship");
  assert.ok(f.flight.nextTransitionAtMs > NOW + 1000);
  assert.equal(f.state.metrics.shipLosses, 1);
  assert.equal(f.demands.length, 1);
});

test("the last surviving hull dying records a second loss and releases the flight", () => {
  const f = fixture();
  f.tick();
  assert.equal(f.entities.has(7001), true);
  f.destroy(7001, NOW + 1000);
  f.tick(NOW + 1000);
  assert.equal(f.flight.materialized, false);
  // The same owner item 4 gives the crew controller the station wait; physical
  // loss intake must not itself teleport a surviving hull or issue a new fit.
  assert.equal(f.flight.capsuleerGroupRecovery.phase, "fallback");
  f.runtime.capsuleerGroups.tick(NOW + 1000);
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.flight.capsuleerGroupRecovery.phase, "waiting");
  assert.equal(f.flight.capsuleerGroupRecovery.cancelAtMs, NOW + 1000 + 3600000);
  assert.equal(f.state.metrics.shipLosses, 2);
  assert.equal(f.state.metrics.replacements, 2);
  assert.equal(f.demands.length, 2);
  assert.equal(f.receipts.size, 2);
});

test("an intact flight still uses its existing combat hold", () => {
  const f = fixture({ dead: false });
  f.tick();
  assert.deepEqual([...f.entities.keys()], [7001, 7002]);
  assert.equal(f.flight.lastTransitionReason, "held-in-combat");
  assert.equal(f.state.metrics.shipLosses, 0);
});

for (const supplyHold of [false, true]) test(`roaming transitions preserve survivors, supply hold=${supplyHold}`, () => {
  const f = fixture({ supplyHold });
  f.runtime._testing.setRouteDefinitionsForTest([f.route]);
  f.flight.roamingGroupID = "group";
  f.state.roamingConflict = { groups: { group: {
    groupID: "group", phase: "camping", currentSystemID: SYSTEM,
    memberFlightIDs: ["flight"], nextActionAtMs: NOW + 999999,
  } } };
  f.runtime.machines.runScheduledFlights(f.space, NOW);
  assert.equal(f.entities.has(7001), true);
  f.state.roamingConflict.groups.group.phase = "transit";
  f.runtime.machines.runScheduledFlights(f.space, NOW + 1000);
  assert.equal(f.entities.has(7001), true);
  assert.equal(f.state.metrics.shipLosses, 1);
  f.scene.sessions.clear();
  f.runtime.machines.runScheduledFlights(f.space, NOW + 2000);
  assert.equal(f.flight.materialized, false, "unobserved groups can return to virtual simulation");
  assert.equal(f.state.metrics.shipLosses, 1);
});
