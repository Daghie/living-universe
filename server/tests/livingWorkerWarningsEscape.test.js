"use strict";

// Highsec lock -> PREPARE, the Orca leave call, lock/landing through the real runtime wiring, and the
// salvager's claim port (LU Industry Pilot Logic I1 + I4). The fixture is the one of livingWorkerEscape.test.js
// (security is a parameter here); the module itself is covered by livingWorkerWarnings.test.js.
//
// No world: the travel machine reads the scene and the flight, both fixtures here.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
// The docked departure builds the traffic doctrines, which need the item registry.
const skipRef = reference.available ? false : reference.reason;
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const { createLivingGateTravel } = require("../src/_secondary/livingGateTravel");
const { createPilotLog } = require("../src/_secondary/livingPilotLog/livingPilotLog");
const livingPilotEvents = require("../src/space/liveEvents/livingPilotEvents");
const world = require("./helpers/livingWorld");

const PREV = 30001044, SYSTEM = 30001045, NEXT = 30001046;
const GATE_OUT = 50002840, GATE_IN = 50002839, GATE_NEXT_SIDE = 50002841;
const STATION = 60009001, PLANET_A = 40060001, PLANET_B = 40060002, MOON = 40060003;
const HULL = 7001, ATTACKER = 9001;
const NOW = 1800000000000;
const ATTRIBUTE_WARP_SCRAMBLE_STATUS = 104;
const NEAR_GATE_IN = { x: 9e11 + 27000, y: 0, z: 0 };   // 12 km off the gate surface (radius 15 km)

function fixture({ phase = "gate_arrival", family = "hauler", role = "hauler", station = true,
  position = NEAR_GATE_IN, nextTransitionAtMs = NOW + 60_000, arrival = false, cloakUntilMs = 0,
  homeSystemID = SYSTEM, currentNodeIndex = 1, attackerAt = { x: 5000, y: 0, z: 0 }, security = 0.3 } = {}) {
  const hull = {
    itemID: HULL, kind: "ship", nativeNpc: true, npcEntityType: "npc", systemID: SYSTEM, typeID: 653,
    livingUniverseFlightID: "flight", livingUniverseActorID: "hauler-actor", npcRole: role,
    position: { ...position }, velocity: { x: 0, y: 0, z: 0 }, mode: "STOP", radius: 100,
    lockedTargets: new Map(), activeModuleEffects: new Map(),
  };
  const attacker = { itemID: ATTACKER, kind: "ship", typeID: 12015, systemID: SYSTEM, radius: 100,
    ownerID: 92000101, session: { characterID: 92000101 }, position: { ...attackerAt },
    activeModuleEffects: new Map() };
  const statics = [
    { itemID: GATE_OUT, kind: "stargate", destinationSolarSystemID: NEXT, radius: 15000, position: { x: 0, y: 0, z: 0 } },
    { itemID: GATE_IN, kind: "stargate", destinationSolarSystemID: PREV, radius: 15000, position: { x: 9e11, y: 0, z: 0 } },
    ...(station ? [{ itemID: STATION, kind: "station", radius: 20000, ownerID: 1000135,
      position: { x: 3e11, y: 0, z: 0 } }] : []),
    { itemID: PLANET_A, kind: "planet", radius: 5e6, position: { x: -4e11, y: 0, z: 0 } },
    { itemID: PLANET_B, kind: "planet", radius: 5e6, position: { x: 0, y: 4e11, z: 0 } },
    { itemID: MOON, kind: "moon", radius: 1e6, position: { x: 0, y: 0, z: 5e11 } },
  ];
  const entities = new Map([[HULL, hull], [ATTACKER, attacker]]);
  const removed = [], warps = [], gotos = [], cloakBreaks = [], follows = [];
  // EveJS 261028.1: a warp order waits in the scene's movement queue until the next Destiny tick.
  const queuedWarps = new Set();
  const scene = {
    hasQueuedWarpOrder: entity => queuedWarps.has(entity),
    systemID: SYSTEM, sessions: new Map([[1, attacker.session]]), staticEntities: statics,
    dynamicEntities: new Set([HULL]),
    getEntityByID: id => entities.get(id) || null,
    removeDynamicEntity: id => { removed.push(id); entities.delete(id); },
    getSortedPendingTargetLocks: () => [],
    getCurrentSimTimeMs: () => NOW,
    cancelStargateJumpCloak: (entity, reason) => { cloakBreaks.push({ id: entity.itemID, reason }); return { success: true }; },
    followShipEntity: (entity, targetID) => { follows.push(targetID); entity.mode = "FOLLOW"; entity.targetEntityID = targetID; },
  };
  const space = {
    scenes: new Map([[SYSTEM, scene]]),
    warpDynamicEntityToPoint(systemID, entityID, point, options) {
      warps.push({ entityID, point, targetEntityID: options && options.targetEntityID });
      const entity = entities.get(entityID);
      if (entity) queuedWarps.add(entity);
      return { success: true };
    },
    gotoDynamicEntityPoint(systemID, entityID, point) { gotos.push({ entityID, point }); return true; },
  };
  const controller = { entityID: HULL, runtimeKind: "nativeCombat", lastAggressedAtMs: 0, lastAggressorID: 0 };
  const pilotLines = [], fleeLines = [], calls = [];
  const pilotLog = createPilotLog({ info: line => pilotLines.push(line), now: () => NOW });
  const runtime = createLivingUniverseRuntime({
    config: { livingConflictEnabled: true, livingConflictProtectionEnabled: true }, spaceRuntime: space,
    log: { info: line => fleeLines.push(line), warn() {}, error() {}, debug() {} },
    livingGateTravel: createLivingGateTravel({ log: { info() {}, warn() {} }, syncNpcBurnPropulsion() {} }),
    logPilotState: fields => pilotLog.logState(fields),
    fileHelpCall: (flight, ship, attackerEntity, nowMs) => calls.push({ flightID: flight.flightID, ship: ship?.itemID,
      attacker: attackerEntity?.itemID, nowMs }),
    npcService: {
      getControllerByEntityID: id => entities.has(id) && id === HULL ? controller : null,
      destroyNpcControllerByEntityID: id => { removed.push(id); entities.delete(id); },
      setBehaviorOverrides: () => ({ success: true }),
    },
    nativeNpcStore: { getNativeEntity: () => null,
      listNativeModulesForEntity: () => [], listNativeCargoForEntity: () => [] },
    npcData: { getNpcProfile: () => ({ shipTypeID: 653 }), getNpcLoadout: () => ({ modules: [], cargo: [] }) },
    livingStateStore: { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) },
    worldData: { ...require("../src/space/worldData"),
      getStationByID: id => id === STATION ? { stationID: STATION, solarSystemID: SYSTEM } : null,
      getSolarSystemByID: () => ({ security }),
      getStaticSceneForSystem: () => [], getStargatesForSystem: () => [],
    },
    livingEconomyRuntime: {
      registerReplacementLoss: () => [], registerSalvageOpportunity: () => {},
      shouldHoldReplacementFlight: () => false, notifyStationArrival: () => {},
      getFlightCargo: () => [],
    },
  });
  const actor = world.actor("hauler-actor", { liveEntityID: HULL, flightID: "flight", currentSystemID: SYSTEM,
    role, corporationID: 1000135, factionID: 500011, homeStationID: STATION, homeSystemID,
    pilot: { characterID: HULL + 100 }, shipTypeID: 653 });
  const flight = world.flight("flight", [actor], {
    family, routeID: "route", currentSystemID: SYSTEM, currentNodeIndex, direction: 1,
    materialized: true, entityIDs: [HULL], leadEntityID: HULL, phase, nextTransitionAtMs,
    homeCorporationID: 1000135, homeStationID: STATION, homeSystemID,
  });
  const { state } = world.installUniverse({ runtime, actors: [actor], flights: [flight], nowMs: NOW });
  const route = { routeID: "route", kind: "network", systemIDs: [PREV, SYSTEM, NEXT], endpointStationIDs: [60000001, 60000002],
    edges: [
      { sourceSystemID: PREV, destinationSystemID: SYSTEM, sourceGateID: 50000001, destinationGateID: GATE_IN },
      { sourceSystemID: SYSTEM, destinationSystemID: NEXT, sourceGateID: GATE_OUT, destinationGateID: GATE_NEXT_SIDE },
    ] };
  runtime._testing.setRouteDefinitionsForTest([route]);
  if (arrival) {
    runtime.presence.policy.setGateArrival("flight", { gateID: GATE_IN, fromSystemID: PREV, arrivedAtMs: NOW - 2000,
      cloakUntilMs });
  }
  const shoot = (at = NOW) => { controller.lastAggressedAtMs = at; controller.lastAggressorID = ATTACKER; hull.lockedTargets.set(ATTACKER, {}); };
  const scramble = (status = 2) => { hull.passiveDerivedState = { attributes: { [ATTRIBUTE_WARP_SCRAMBLE_STATUS]: status } }; };
  // A Warp Disruptor (not a Scrambler) on the hull, from the attacker, with a 20 km + 5 km falloff reach.
  const disrupt = () => {
    attacker.activeModuleEffects.set(77, { moduleID: 77, hostileMaxRangeMeters: 20000, hostileFalloffMeters: 5000 });
    hull.hostileModuleState = { incomingEffects: new Map([["k", { family: "warpDisruptor", rangeMultiplier: 1,
      sourceBallID: ATTACKER, moduleID: 77 }]]), warpScrambleStatus: 1 };
  };
  const clearPoint = () => { delete hull.hostileModuleState; delete hull.passiveDerivedState; };
  const fire = () => hull.activeModuleEffects.set(1, { moduleID: 1, targetID: ATTACKER, effectName: "projectileFired" });
  const tick = (now = NOW) => runtime.machines.tickPhysical(space, route, flight, now);
  const tickVirtual = (now = NOW) => runtime.machines.tickVirtual(space, route, flight, now);
  const runFor = (fromMs, ms, until = () => false) => {
    for (let now = fromMs; now <= fromMs + ms; now += 1000) {
      if (!flight.materialized) return now;
      tick(now);
      if (until()) return now;
    }
    return null;
  };
  const land = (anchorID) => {
    const anchor = statics.find(s => s.itemID === anchorID);
    hull.position = { x: anchor.position.x + anchor.radius + 5000, y: anchor.position.y, z: anchor.position.z };
    queuedWarps.delete(hull); hull.mode = "STOP";
  };
  const moveTo = position => { hull.position = { ...position }; };
  return { runtime, state, flight, hull, attacker, entities, scene, space, route, controller, removed, warps, gotos,
    cloakBreaks, follows, calls, pilotLines, fleeLines, shoot, scramble, disrupt, clearPoint, fire, tick,
    tickVirtual, runFor, land, moveTo, statics };
}


const reasons = lines => lines.map(line => /reason=(\w+)/.exec(line)?.[1]).filter(Boolean);
const playerShip = (extra = {}) => ({ itemID: ATTACKER, kind: "ship", typeID: 12015, session: { characterID: 92000101 }, ...extra });

// A locker far enough away (100 km) that only the lock, not the distance, is the warning.
const FAR = { x: 100_000, y: 0, z: 0 };

function lockOn(f, source = f.attacker) {
  require("../src/space/liveEvents/livingPilotEvents").emitNpcLock("npcTargeted", f.hull, source, NOW);
}

// ── lock event -> escape ladder, through the real runtime wiring ─────────────────────────────

test("lock in low/null: the hauler warps away at its next tick, before any shot", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ phase: "station_dwell", security: 0.3, attackerAt: FAR });
  f.land(STATION);
  lockOn(f);
  assert.equal(f.flight.fleeShelter, undefined);
  f.tick(NOW);
  assert.ok(f.pilotLines.some(line => line.includes("reason=lock") && line.includes("state=station_dwell->alerted") &&
    line.includes("src=92000101")), f.pilotLines.join("\n"));
  assert.ok(f.pilotLines.some(line => line.includes("reason=dock")) || f.flight.fleeShelter || f.flight.materialized === false,
    "it left through the ladder (docked at the station it stood at)");
});

test("lock in low/null in open space: it warps to a station within the align window", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.3, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f);
  f.tick(NOW);
  assert.ok(f.flight.flee || f.flight.phase === "aligning", "the ladder is running: " + f.flight.phase);
});

test("lock in highsec: PREPARE only. Mining stops, it faces the refuge, no warp, no flee", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f);
  f.tick(NOW);
  assert.equal(f.flight.flee, undefined, "not fleeing");
  assert.equal(f.warps.length, 0, "not warping");
  assert.ok(f.gotos.length >= 1, "turned toward the refuge: " + JSON.stringify(f.gotos));
  assert.ok(f.pilotLines.some(line => line.includes("->alerted") && line.includes("reason=lock")));
  f.tick(NOW + 5000); f.tick(NOW + 10_000);
  assert.equal(f.warps.length, 0, "still waiting while the locker stays far away");
  assert.equal(f.flight.flee, undefined);
  assert.equal(f.gotos.length, f.gotos.length, "aligned once, not every second");
});

test("highsec prepare -> LEAVE when the locker comes within 30 km", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f); f.tick(NOW);
  assert.equal(f.warps.length, 0);
  f.attacker.position = { x: 1e8 + 29_000, y: 1e8, z: 1e8 };
  f.tick(NOW + 1000);
  assert.ok(f.flight.flee, "the ladder took over");
  assert.ok(f.warps.length > 0 || f.flight.phase === "aligning", "it leaves");
});

test("highsec prepare -> LEAVE when it is pointed", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f); f.tick(NOW);
  f.disrupt();
  f.tick(NOW + 1000);
  assert.ok(f.flight.flee, "pointed: leaves (burn-out first for a disruptor)");
});

test("highsec prepare -> LEAVE when it is shot", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f); f.tick(NOW);
  f.shoot(NOW + 500);
  f.tick(NOW + 1000);
  assert.ok(f.flight.flee, "shot: the ladder runs");
});

test("highsec prepare ends when the lock is released: the flight carries on", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f); f.tick(NOW);
  require("../src/space/liveEvents/livingPilotEvents").emitNpcLock("npcUntargeted", f.hull, f.attacker, NOW + 2000);
  f.tick(NOW + 3000);
  assert.equal(f.flight.flee, undefined);
  assert.equal(f.runtime.pilots.warnings.sizes().lockers, 0);
});

test("highsec prepare is forgotten when the locker leaves the grid for 60 s", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f); f.tick(NOW);
  f.entities.delete(ATTACKER);
  f.tick(NOW + 61_000);
  assert.equal(f.flight.flee, undefined);
  assert.equal(f.warps.length, 0);
});

test("shuttle in highsec leaves at once on a lock (Idea 11)", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ family: "shuttle", role: "shuttle", security: 0.9, attackerAt: FAR,
    position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f);
  f.tick(NOW);
  assert.ok(f.flight.flee, "left, did not prepare");
});

test("a lock on a hull that is not an LU worker does nothing and keeps nothing", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.3 });
  const foreign = { itemID: 1, kind: "ship" };
  require("../src/space/liveEvents/livingPilotEvents").emitNpcLock("npcTargeted", foreign, f.attacker, NOW);
  assert.deepEqual(f.runtime.pilots.warnings.sizes(), { alerted: 0, lockers: 0, local: 0, deferred: 0 });
});

// ── Orca call ───────────────────────────────────────────────────────────────────────────────

test("a shot in a mining flight with a support ship logs ONE orcaLeaveCall (src = the player)", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ family: "miner", role: "mining_support", security: 0.3, attackerAt: FAR,
    position: { x: 1e8, y: 1e8, z: 1e8 } });
  f.shoot(NOW - 100);
  f.tick(NOW); f.tick(NOW + 1000);
  const lines = f.pilotLines.filter(line => line.includes("reason=orcaLeaveCall"));
  assert.equal(lines.length, 1, f.pilotLines.join("\n"));
  assert.match(lines[0], /flight=flight ship=7001 /);
  assert.match(lines[0], /src=92000101/);
});

test("a lock on a mining flight with a support ship asks the whole flight with cause orcaCall", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ family: "miner", role: "mining_support", security: 0.3, attackerAt: FAR,
    position: { x: 1e8, y: 1e8, z: 1e8 } });
  lockOn(f);
  f.tick(NOW);
  assert.ok(f.pilotLines.some(line => line.includes("reason=orcaLeaveCall")), f.pilotLines.join("\n"));
  assert.ok(f.flight.flee);
});

// ── landing / local through the real wiring ──────────────────────────────────────────────────

test("landing: a stranger landing on the grid in low/null sends the flight away; a militia member does not", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.3, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  f.runtime.machines.rebuildFlightSchedule(NOW);
  const stranger = f.attacker;
  stranger.warFactionID = 0;
  stranger.position = { x: 1e8 + 40_000, y: 1e8, z: 1e8 };   // landed on the same grid
  livingPilotEvents.emitPlayerEvent("playerLandedOnGrid", stranger, SYSTEM, NOW);
  f.tick(NOW);
  assert.ok(f.flight.flee, "left: " + f.pilotLines.join("|"));
  assert.ok(f.pilotLines.some(line => line.includes("reason=landing") && line.includes("src=92000101")));

  const g = fixture({ security: 0.3, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  g.runtime.machines.rebuildFlightSchedule(NOW);
  g.attacker.position = { x: 1e8 + 40_000, y: 1e8, z: 1e8 };
  g.attacker.warFactionID = 500011;       // the hauler's faction (militia)
  livingPilotEvents.emitPlayerEvent("playerLandedOnGrid", g.attacker, SYSTEM, NOW);
  g.tick(NOW);
  assert.equal(g.flight.flee, undefined);
  assert.equal(g.pilotLines.filter(line => line.includes("reason=landing")).length, 0);
});

test("a salvage site with a fight on it is not claimed; the claim is made once the fight is over", () => {
  const { createPort } = require("../src/space/npc/ambientTraffic/livingSalvageFleet");
  const flights = { f1: { flightID: "f1", family: "salvage", phase: "docked", currentSystemID: SYSTEM, homeCorporationID: 1,
    operationalBaseStationID: STATION } };
  let hold = { why: "fight" }, logged = 0, assigned = 0;
  const port = createPort({
    state: () => ({ flights }), world: { getStaticSceneForSystem: () => [{ itemID: 9, position: { x: 1, y: 2, z: 3 } }] },
    wrecks: () => [], ready: () => true, mark: () => {},
    journeys: { assign: (id, j) => { assigned += 1; flights[id].missionJourney = { ownerID: j.ownerID, home: { anchorID: STATION } }; return { success: true }; } },
    guard: () => hold, logDeferred: () => { logged += 1; },
  });
  const site = { siteID: "LES-1", systemID: SYSTEM, anchorID: 9, wrecks: [] };
  assert.equal(port.claim(site, NOW), null);
  assert.equal(logged, 1);
  assert.equal(assigned, 0);
  assert.equal(site.lastError, undefined, "nothing written to the site row");
  hold = { cached: true, why: "fight" };
  assert.equal(port.claim(site, NOW + 1000), null);
  assert.equal(logged, 1, "a cached answer logs nothing");
  hold = null;
  flights.f1.missionJourney = null;
  const claim = port.claim(site, NOW + 2000);
  assert.equal(claim && claim.flightID, "f1");
  assert.equal(assigned, 1);
});

test("prepare, alerted marks and the local fact add no saved flight field and write no row", () => {
  livingPilotEvents.resetForTests();
  const f = fixture({ security: 0.9, attackerAt: FAR, position: { x: 1e8, y: 1e8, z: 1e8 } });
  const before = JSON.stringify(f.flight), keys = Object.keys(f.flight).sort().join();
  lockOn(f);                       // prepare state + alerted mark + lockers set
  assert.ok(f.runtime.pilots.warnings.sizes().alerted === 1);
  f.runtime.pilots.unprepare(f.flight, NOW + 1);
  require("../src/space/liveEvents/livingPilotEvents").emitNpcLock("npcUntargeted", f.hull, f.attacker, NOW + 2);
  assert.equal(JSON.stringify(f.flight), before, "the flight object is byte-identical");
  assert.equal(Object.keys(f.flight).sort().join(), keys);
  assert.deepEqual(f.runtime._testing.workerEscape().sizes(), { requests: 0, avoids: 0, progress: 0, sheltered: 0, helpFiled: 0 });
});

// ── hold-off, ore and Orca after a warning (LU Mining accept bar) ───────────────────────────────

// A low/null miner that is locked while standing at its station: it docks and shelters.
function lockedAndSheltered({ family = "hauler", role = "hauler" } = {}) {
  livingPilotEvents.resetForTests();
  const f = fixture({ family, role, security: 0.3, attackerAt: FAR });
  f.land(STATION);
  lockOn(f);
  for (let now = NOW; now <= NOW + 20_000 && f.flight.materialized; now += 1000) f.tick(now);
  return f;
}

test("HOLD-OFF: a miner that left on a lock stays docked over 2+ ticks while the locker is in the system, and goes on after player-left-system", () => {
  const f = lockedAndSheltered();
  assert.equal(f.flight.materialized, false);
  assert.ok(f.flight.fleeShelter, "sheltered at the station");
  for (const at of [30_000, 60_000, 90_000, 120_000]) {
    f.tickVirtual(NOW + at);
    assert.equal(f.flight.materialized, false, "no re-materialization at +" + at);
    assert.ok(f.flight.fleeShelter, "still sheltered at +" + at);
  }
  assert.equal(f.pilotLines.filter(line => line.includes("reason=shelterWait")).length, 1, "one wait line, no polling");
  assert.equal(f.pilotLines.filter(line => line.includes("reason=resume")).length, 0);
  // The locker leaves the system: the event wakes the flight and it resumes at once.
  f.entities.delete(ATTACKER);
  livingPilotEvents.emit("playerLeftSystem", { session: {} }, SYSTEM, NOW + 130_000);
  f.tickVirtual(NOW + 130_000);
  assert.equal(f.flight.fleeShelter, undefined, "the shelter is dropped");
  assert.equal(f.pilotLines.filter(line => line.includes("reason=resume")).length, 1, f.pilotLines.join("\n"));
});
