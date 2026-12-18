"use strict";

// A three-system trip (A -> B -> C) with a player in B, for the real-presence tests. The runtime
// is the real one; the scene, the NPC service and the warp ingress are fixtures that record what
// the runtime asks of them. Require AFTER helpers/testEnv.

const path = require("node:path");
const world = require("./livingWorld");

const A = 30001044, B = 30001045, C = 30001046;
const GATE_A_TO_B = 50000001;   // in A, leads to B
const GATE_B_FROM_A = 50002839; // in B, leads back to A: the INCOMING gate of an A -> B trip
const GATE_B_TO_C = 50002840;   // in B, leads to C: the OUTGOING gate
const GATE_C_FROM_B = 50002841;
const STATION_A = 60009001, STATION_C = 60009003;
const NOW = 1_800_000_000_000;
const AU = 149_597_870_700;
const PLAYER = 5000;

const GATES = {
  [GATE_B_FROM_A]: { itemID: GATE_B_FROM_A, kind: "stargate", destinationSolarSystemID: A, radius: 15_000,
    position: { x: 20 * AU, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } },
  [GATE_B_TO_C]: { itemID: GATE_B_TO_C, kind: "stargate", destinationSolarSystemID: C, radius: 15_000,
    position: { x: -20 * AU, y: 0, z: 0 }, direction: { x: -1, y: 0, z: 0 } },
};

function createPresenceWorld(t, options = {}) {
  const { createLivingUniverseRuntime } = require(path.join(
    __dirname, "../../src/space/npc/ambientTraffic/livingUniverseRuntime",
  ));
  const catalog = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const npcData = require("../../src/space/npc/npcData");
  const profileName = options.profile || "jita_hauler_standard_tayra_v1";
  const profileID = catalog.getLivingProfileID(profileName);
  const profile = npcData.getNpcProfile(profileID);

  let nextEntityID = 980_050_000_000;
  const entities = new Map();
  const spawns = [], ingresses = [], warps = [], removed = [], broadcasts = [];
  const player = { itemID: PLAYER, kind: "ship", session: { characterID: 92_000_101, _space: { shipID: PLAYER } }, systemID: B,
    position: options.playerPosition || { x: 20 * AU + 200_000, y: 0, z: 0 }, lockedTargets: new Map() };
  entities.set(PLAYER, player);
  const station = { itemID: STATION_C, kind: "station", radius: 20_000, position: { x: 0, y: 1.5 * AU, z: 0 },
    direction: { x: 0, y: 1, z: 0 } };
  // EveJS 261028.1: a warp order waits in the scene's movement queue until the next Destiny tick; this
  // fixture never runs one, so an order stays queued (a warp ordered that has not started).
  const queuedWarps = new Set();
  const scene = {
    systemID: B, sessions: new Map([[1, player.session]]), staticEntities: [...Object.values(GATES)],
    queuedWarps,
    hasQueuedWarpOrder: (entity) => queuedWarps.has(entity),
    getCurrentSimTimeMs: () => NOW,
    getEntityByID: (id) => entities.get(id) || null,
    removeDynamicEntity: (id) => { removed.push(id); entities.delete(id); },
    broadcastAddBalls: (list) => { broadcasts.push(list.map((e) => e.itemID)); },
    getSortedPendingTargetLocks: () => [],
  };
  if (options.atStation) scene.staticEntities.push(station);
  const space = {
    scenes: new Map([[B, scene]]),
    startSessionlessWarpIngress(systemID, entityID, point, ingressOptions) {
      const entity = entities.get(entityID);
      const record = { systemID, entityID, point, options: ingressOptions, from: { ...entity.position } };
      ingresses.push(record);
      entity.sessionlessWarpIngress = { completeAtMs: NOW + 3_500 };
      entity.mode = "WARP";
      return { success: true, data: { ingressCompleteAtMs: NOW + 3_500 } };
    },
    // base-fix5: the gate staging puts each parked hull on its own point (tests that need a different move replace this).
    teleportDynamicEntityToPoint(systemID, entityID, point) {
      const entity = entities.get(entityID);
      if (!entity) return { success: false, errorMsg: "DYNAMIC_ENTITY_NOT_FOUND" };
      entity.position = { ...point };
      entity.mode = "STOP";
      return { success: true };
    },
    warpDynamicEntityToPoint(systemID, entityID, point, warpOptions) {
      const entity = entities.get(entityID);
      warps.push({ entityID, point, targetEntityID: warpOptions && warpOptions.targetEntityID });
      if (entity) queuedWarps.add(entity);
      return { success: true };
    },
  };
  const npcService = {
    getControllerByEntityID: (id) => (options.controllerFor ? options.controllerFor(id) : null) || (options.controllers && options.controllers.get(id)) || null,
    setBehaviorOverrides: () => ({ success: true }),
    destroyNpcControllerByEntityID: (id) => { removed.push(id); entities.delete(id); },
    spawnNpcGroupInSystem(systemID, spawnOptions) {
      spawns.push({ systemID, anchor: spawnOptions.anchorEntity, count: spawnOptions.shipLimit });
      const ships = [];
      for (let index = 0; index < spawnOptions.shipLimit; index += 1) {
        const anchorPosition = spawnOptions.anchorEntity.position;
        const ship = { itemID: nextEntityID += 1, kind: "ship", nativeNpc: true, systemID,
          typeID: profile.shipTypeID, radius: 100, mode: "STOP",
          position: { x: anchorPosition.x + (options.spawnOutsideRadius ? (Number(spawnOptions.anchorEntity.radius) || 0) + Number(spawnOptions.distanceFromSurfaceMeters || 0) : 2_000) + index * 1_200, y: anchorPosition.y, z: anchorPosition.z },
          direction: { x: 1, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 } };
        entities.set(ship.itemID, ship);
        ships.push({ entity: ship });
      }
      return { success: true, data: { spawned: ships } };
    },
  };
  const worldData = { ...require("../../src/space/worldData"),
    getStargateByID: (id) => GATES[id] || (id === GATE_A_TO_B ? { itemID: id, kind: "stargate",
      position: { x: 0, y: 0, z: 0 }, radius: 15_000 } : null),
    getStationByID: (id) => id === STATION_C ? { ...station, stationID: STATION_C, solarSystemID: C }
      : id === STATION_A ? { itemID: id, stationID: id, solarSystemID: A, radius: 20_000, position: { x: 0, y: 0, z: 0 } } : null,
    getSolarSystemByID: () => ({ security: 0.3 }),
    getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] };
  // The real jump-in (livingGateTravel, BASE gates) needs a real scene; this one places hulls the
  // same way (12 km + radii off the gate, stopped) and records the cloak it was asked for.
  const jumpIns = [], stateWrites = [], breaks = [];
  const gateTravel = {
    jumpIn({ scene: sceneArg, entityIDs, gate, cloakMs, nowMs }) {
      const placed = [];
      const cloakUntilMs = nowMs + Math.min(5_000, Math.max(2_000, cloakMs));
      entityIDs.forEach((id, index) => {
        const entity = sceneArg.getEntityByID(id);
        const dir = gate.direction || { x: 1, y: 0, z: 0 };
        entity.position = { x: gate.position.x + dir.x * (12_000 + gate.radius + index * 400),
          y: gate.position.y + dir.y * (12_000 + gate.radius), z: gate.position.z + dir.z * (12_000 + gate.radius) };
        entity.mode = "STOP";
        entity.jumpCloakUntilMs = cloakUntilMs;
        placed.push({ entityID: id, position: { ...entity.position } });
      });
      jumpIns.push({ entityIDs: [...entityIDs], gateID: gate.itemID, cloakMs, nowMs });
      return { placed, cloakUntilMs };
    },
    breakCloak({ scene: sceneArg, entityID, reason }) { breaks.push({ entityID, reason }); delete sceneArg.getEntityByID(entityID).jumpCloakUntilMs; return { success: true }; },
  };
  const runtime = createLivingUniverseRuntime({
    livingGateTravel: options.livingGateTravel || gateTravel,
    config: { livingUniverseCorporationStockEnabled: false, livingConflictEnabled: false, ...(options.config || {}) },
    log: { warn() {}, info: (line) => (options.logs || []).push(line), error() {}, debug() {} },
    spaceRuntime: space, npcService, worldData,
    nativeNpcStore: { getNativeEntity: () => null, listNativeModulesForEntity: () => [], listNativeCargoForEntity: () => [] },
    livingStateStore: { writeState: (...args) => { stateWrites.push(args); return { success: true }; }, flushDurably: () => ({ success: true }) },
    livingEconomyRuntime: { registerReplacementLoss: () => [], registerSalvageOpportunity: () => {},
      shouldHoldReplacementFlight: () => false, notifyStationArrival: () => {}, getFlightCargo: () => [],
      isFlightCargoHull: () => false, shouldHoldFreightFlight: () => false, shouldHoldMiningFlight: () => false },
  });
  const route = { routeID: "route", kind: "network", systemIDs: [A, B, C], endpointStationIDs: [STATION_A, STATION_C],
    edges: [
      { sourceSystemID: A, destinationSystemID: B, sourceGateID: GATE_A_TO_B, destinationGateID: GATE_B_FROM_A },
      { sourceSystemID: B, destinationSystemID: C, sourceGateID: GATE_B_TO_C, destinationGateID: GATE_C_FROM_B },
    ] };
  const actors = [], flights = [];
  const makeFlight = (id, overrides = {}) => {
    const wingActors = Array.from({ length: overrides.ships || 2 }, (_unused, index) => world.actor(`${id}-a${index}`, {
      role: "hauler", profileID, shipTypeID: profile.shipTypeID, corporationID: 1000135, factionID: 500011,
      homeStationID: STATION_A, homeSystemID: A, currentSystemID: overrides.currentSystemID || A,
      pilot: { characterID: 91_000_000 + actors.length + index } }));
    actors.push(...wingActors);
    const flight = world.flight(id, wingActors, { family: "hauler", routeID: route.routeID,
      currentSystemID: A, currentNodeIndex: 0, direction: 1, phase: "virtual_departure", materialized: false,
      entityIDs: [], homeCorporationID: 1000135, homeStationID: STATION_A, homeSystemID: A, ...overrides });
    delete flight.ships;
    flights.push(flight);
    return flight;
  };
  return { runtime, space, scene, route, entities, spawns, ingresses, warps, removed, broadcasts, player, makeFlight, jumpIns, breaks, stateWrites,
    actors, flights, profileID, install() {
      const { state } = world.installUniverse({ runtime, actors, flights, nowMs: NOW });
      runtime._testing.setRouteDefinitionsForTest([route]);
      return state;
    } };
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

module.exports = { createPresenceWorld, distance, A, B, C, GATES, GATE_B_FROM_A, GATE_B_TO_C, GATE_A_TO_B,
  STATION_A, STATION_C, NOW, AU, PLAYER };

// The virtualTravel of a crossing leg that started `elapsedMs` ago, priced the way the runtime
// prices it: ingress + align + the real warp time for this hull between the two gates.
function crossingTravel(f, flight, elapsedMs) {
  const npcData = require("../../src/space/npc/npcData");
  const fitted = require("../../src/space/npc/governance/fittedShipProfile");
  const profile = fitted.resolveActorFittedProfile(f.actors[0], { npcData });
  const distanceMeters = distance(GATES[GATE_B_FROM_A].position, GATES[GATE_B_TO_C].position);
  const warpMs = Math.ceil(fitted.estimateWarpDurationMs(distanceMeters, profile));
  const ingressMs = 11_500, alignMs = 8_000, destinationDwellMs = 8_000;
  const totalMs = ingressMs + alignMs + warpMs + destinationDwellMs;
  return { phase: "virtual_crossing", startedAtMs: NOW - elapsedMs, arrivesAtMs: NOW - elapsedMs + totalMs,
    durationMs: totalMs, baseDurationMs: totalMs, totalMs, poweredUndockMs: 0, ingressMs, alignMs, warpMs,
    destinationDwellMs, distanceMeters };
}
module.exports.crossingTravel = crossingTravel;

// Put a flight on the grid by hand, as if the runtime had spawned it, at `position` (the lead; the
// others trail it by 1.2 km), in the given physical phase.
function placePhysical(f, flight, { phase, position, nextTransitionAtMs, mode = "STOP", warpPlan = null, pendingWarp = false }) {
  flight.entityIDs = [];
  flight.actorIDs.forEach((actorID, index) => {
    const actor = f.runtime._testing.getRuntimeStateForTest().actors[actorID];
    const id = 980_070_000_000 + Math.floor(Math.random() * 1e6) * 10 + index;
    const hull = { itemID: id, kind: "ship", nativeNpc: true, systemID: flight.currentSystemID, typeID: 653,
      radius: 100, mode, livingUniverseFlightID: flight.flightID, livingUniverseActorID: actorID, npcRole: "hauler",
      position: { x: position.x + index * 1_200, y: position.y, z: position.z }, direction: { x: 1, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 }, lockedTargets: new Map(), activeModuleEffects: new Map() };
    if (pendingWarp) f.scene.queuedWarps.add(hull);
    f.entities.set(id, hull);
    actor.liveEntityID = id;
    actor.state = "materialized";
    flight.entityIDs.push(id);
  });
  flight.leadEntityID = flight.entityIDs[0];
  flight.materialized = true;
  flight.phase = phase;
  flight.nextTransitionAtMs = nextTransitionAtMs;
  flight.warpPlan = warpPlan;
  flight.virtualTravel = null;
  return flight.entityIDs.map((id) => f.entities.get(id));
}
module.exports.placePhysical = placePhysical;

// Run passes at ONE clock reading until the observed lane has nothing carried over (or `maxPasses`), and
// say how many it took. perf18's observed lane is time-budgeted (livingUniverseObservedFlightBudgetMs,
// default 10 ms): a pass ticks the first flight and then stops once the budget is spent, and carries the rest
// to lead the next pass, so presence rows that used to see a whole crowd placed in ONE pass see it placed over
// several, against the SHIPPED default. The bound a row passes is the pass-count the lane promises: every pass
// ticks at least one flight and carried flights lead their class, oldest first, so a crowd of N candidates is
// fully served within N passes (docs/changelog/observed-flight-budget.md; the starvation bound beside
// observedCarryOver in livingUniverseRuntime.js). Each pass is a fresh tick: the per-tick materialization batch
// is reset between them, as the real tick does.
function runPassesUntilSettled(f, nowMs, maxPasses) {
  let passes = 0;
  do {
    f.runtime._testing.resetMaterializationBudget();
    f.runtime.machines.runScheduledFlights(f.space, nowMs);
    passes += 1;
  } while (f.runtime.getSchedulerStatus(nowMs).observedCarryOver > 0 && passes < maxPasses);
  return { passes, carried: f.runtime.getSchedulerStatus(nowMs).observedCarryOver };
}
module.exports.runPassesUntilSettled = runPassesUntilSettled;
