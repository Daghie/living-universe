"use strict";
// FA-8 (owner rule): a VISIBLE ship whose route the territory check refuses is never parked until it is out of
// sight: it warps to its own base station and docks, like a player would. Only a tackle/scramble or destruction stops it.
// Fixture = the livingFlightEscape.test.js one (real runtime, scene fixture, no world).
// No world: the travel machine reads the scene and the flight, both fixtures here.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const world = require("./helpers/livingWorld");

const PREV = 30001044, SYSTEM = 30001045, NEXT = 30001046;
const GATE_OUT = 50002840, GATE_IN = 50002839, GATE_NEXT_SIDE = 50002841;
const STATION = 60009001, PLANET_A = 40060001, PLANET_B = 40060002, MOON = 40060003;
const HULL = 7001, ATTACKER = 9001;
const NOW = 1800000000000;
const ATTRIBUTE_WARP_SCRAMBLE_STATUS = 104;

function fixture({ phase = "gate_dwell", family = "hauler", role = "hauler", station = true, stations = null,
  position = { x: 0, y: 0, z: 0 }, routeKind = "network", nextTransitionAtMs = NOW + 6000, livingGateTravel = null } = {}) {
  const hull = {
    itemID: HULL, kind: "ship", nativeNpc: true, systemID: SYSTEM, typeID: 653,
    livingUniverseFlightID: "flight", livingUniverseActorID: "hauler-actor", npcRole: role,
    position: { ...position }, velocity: { x: 0, y: 0, z: 0 }, mode: "STOP", radius: 100,
    // The haulers had the attacker locked and their own guns cycling.
    lockedTargets: new Map([[ATTACKER, {}]]), activeModuleEffects: new Map(),
  };
  const attacker = { itemID: ATTACKER, kind: "ship", typeID: 12015, systemID: SYSTEM,
    ownerID: 92000101, session: { characterID: 92000101 }, position: { x: 5000, y: 0, z: 0 } };
  const statics = [
    { itemID: GATE_OUT, kind: "stargate", destinationSolarSystemID: NEXT, radius: 15000, position: { x: 0, y: 0, z: 0 } },
    { itemID: GATE_IN, kind: "stargate", destinationSolarSystemID: PREV, radius: 15000, position: { x: 9e11, y: 0, z: 0 } },
    ...(stations || (station ? [{ itemID: STATION, kind: "station", radius: 20000, ownerID: 1000135,
      position: { x: 3e11, y: 0, z: 0 } }] : [])),
    { itemID: PLANET_A, kind: "planet", radius: 5e6, position: { x: -4e11, y: 0, z: 0 } },
    { itemID: PLANET_B, kind: "planet", radius: 5e6, position: { x: 0, y: 4e11, z: 0 } },
    { itemID: MOON, kind: "moon", radius: 1e6, position: { x: 0, y: 0, z: 5e11 } },
  ];
  const entities = new Map([[HULL, hull], [ATTACKER, attacker]]);
  const removed = [], warps = [], pilotLines = [], arrivals = [];
  // EveJS 261028: a warp order waits in the scene's movement queue until the next Destiny tick.
  const queuedWarps = new Set();
  const scene = {
    systemID: SYSTEM, sessions: new Map([[1, attacker.session]]), staticEntities: statics,
    getEntityByID: id => entities.get(id) || null,
    hasQueuedWarpOrder: entity => queuedWarps.has(entity),
    removeDynamicEntity: id => { removed.push(id); entities.delete(id); },
    getSortedPendingTargetLocks: () => [],
  };
  const space = {
    scenes: new Map([[SYSTEM, scene]]),
    warpDynamicEntityToPoint(systemID, entityID, point, options) {
      warps.push({ entityID, point, targetEntityID: options && options.targetEntityID });
      const entity = entities.get(entityID);
      if (entity) queuedWarps.add(entity);
      return { success: true };
    },
  };
  const controller = { entityID: HULL, runtimeKind: "nativeCombat", lastAggressedAtMs: 0, lastAggressorID: 0 };
  const runtime = createLivingUniverseRuntime({
    logPilotState: fields => pilotLines.push(fields),
    ...(livingGateTravel ? { livingGateTravel } : {}),
    config: { livingConflictEnabled: true, livingConflictProtectionEnabled: true }, spaceRuntime: space,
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
      getSolarSystemByID: () => ({ security: 0.3 }),
      getStaticSceneForSystem: () => [], getStargatesForSystem: () => [],
    },
    livingEconomyRuntime: {
      registerReplacementLoss: () => [], registerSalvageOpportunity: () => {},
      shouldHoldReplacementFlight: () => false, notifyStationArrival: (...a) => { arrivals.push(a); },
      getFlightCargo: () => [],
    },
  });
  const actor = world.actor("hauler-actor", { liveEntityID: HULL, flightID: "flight", currentSystemID: SYSTEM,
    role, corporationID: 1000135, factionID: 500011, homeStationID: STATION, homeSystemID: SYSTEM,
    pilot: { characterID: HULL + 100 }, shipTypeID: 653 });
  const flight = world.flight("flight", [actor], {
    family, routeID: "route", currentSystemID: SYSTEM, currentNodeIndex: 1, direction: 1,
    materialized: true, entityIDs: [HULL], leadEntityID: HULL, phase, nextTransitionAtMs,
    homeCorporationID: 1000135, homeStationID: STATION, homeSystemID: SYSTEM,
  });
  const { state } = world.installUniverse({ runtime, actors: [actor], flights: [flight], nowMs: NOW });
  const route = routeKind === "network"
    ? { routeID: "route", kind: "network", systemIDs: [PREV, SYSTEM, NEXT], endpointStationIDs: [60000001, 60000002],
      edges: [
        { sourceSystemID: PREV, destinationSystemID: SYSTEM, sourceGateID: 50000001, destinationGateID: GATE_IN },
        { sourceSystemID: SYSTEM, destinationSystemID: NEXT, sourceGateID: GATE_OUT, destinationGateID: GATE_NEXT_SIDE },
      ] }
    : { routeID: "route", kind: "duty", systemIDs: [SYSTEM], endpointStationIDs: [STATION, STATION],
      station: statics.find(s => s.itemID === STATION), dutyAnchorID: PLANET_A, entityIDs: [] };
  runtime._testing.setRouteDefinitionsForTest([route]);
  const shoot = (at = NOW) => { controller.lastAggressedAtMs = at; controller.lastAggressorID = ATTACKER; };
  const scramble = (status = 2) => { hull.passiveDerivedState = { attributes: { [ATTRIBUTE_WARP_SCRAMBLE_STATUS]: status } }; };
  const unscramble = () => { delete hull.passiveDerivedState; };
  const fire = () => hull.activeModuleEffects.set(1, { moduleID: 1, targetID: ATTACKER, effectName: "projectileFired" });
  const ceaseFire = () => hull.activeModuleEffects.clear();
  const tick = (now = NOW) => runtime.machines.tickPhysical(space, route, flight, now);
  const tickVirtual = (now = NOW) => runtime.machines.tickVirtual(space, route, flight, now);
  // Lands every hull where its warp was going.
  const land = (anchorID) => {
    const anchor = statics.find(s => s.itemID === anchorID);
    hull.position = { x: anchor.position.x + anchor.radius + 5000, y: anchor.position.y, z: anchor.position.z };
    queuedWarps.delete(hull); hull.mode = "STOP";
  };
  return { arrivals, runtime, state, flight, hull, attacker, entities, scene, space, route, controller, removed, warps, pilotLines,
    shoot, scramble, unscramble, fire, ceaseFire, tick, tickVirtual, land, statics };
}

// Runs the travel machine once a second for `ms`, as the scheduler would.
function runFor(f, fromMs, ms, until = () => false) {
  for (let now = fromMs; now <= fromMs + ms; now += 1000) {
    if (!f.flight.materialized) return now;
    f.tick(now);
    if (until()) return now;
  }
  return null;
}

const { createTerritoryGoHome } = require("../src/space/npc/ambientTraffic/livingTerritoryGoHome");
const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

// ---- livingTerritoryGoHome: who may fly home visibly ----
function goHomeFixture(over = {}) {
  const base = { stationID: STATION, systemID: SYSTEM, routeIDs: ["home"] };
  const calls = { visible: [], returnHome: [], schedule: 0 };
  const flight = { flightID: "f", family: "pirate", materialized: true, currentSystemID: SYSTEM, phase: "gate_dwell",
    ...(over.flight || {}) };
  const goHome = createTerritoryGoHome({
    returnHome: (...a) => { calls.returnHome.push(a); return { success: over.returnOk === true }; },
    baseFor: () => (over.noBase ? null : { ...base, ...(over.base || {}) }),
    routeByID: id => id === "home" ? { routeID: "home", systemIDs: [(over.base && over.base.systemID) || SYSTEM] } : null,
    allowsRoute: () => over.legal !== false,
    dockedPhase: "docked", dwellMs: () => 1000, actors: () => [], syncActorSystem: () => {}, markDirty: () => {},
    schedule: () => { calls.schedule++; },
    visibleHome: over.noVisible ? undefined : (...a) => { calls.visible.push(a); return over.visibleResult !== false; },
  });
  return { goHome, flight, calls };
}

test("FA-8: a visible ship with a legal home route in its own system is sent flying home (warp + dock), not held", () => {
  const { goHome, flight, calls } = goHomeFixture();
  assert.equal(goHome(flight, NOW, "rt"), true, "handled");
  assert.deepEqual(calls.visible.map(a => [a[0].flightID, a[1], a[2], a[3]]), [["f", STATION, NOW, "rt"]]);
  assert.equal(flight.phase, "gate_dwell", "not teleported or cleaned off the grid here");
  assert.equal(flight.materialized, true);
});

test("FA-8 pin: no legal planned home route -> the visible ship holds in place (C32: never a route outside the legal ones)", () => {
  const { goHome, flight, calls } = goHomeFixture({ legal: false });
  assert.equal(goHome(flight, NOW, "rt"), false);
  assert.equal(calls.visible.length, 0);
});

test("FA-8: base in ANOTHER system -> the visible ship docks at the best station of its CURRENT system (station 0 = ask for it)", () => {
  const { goHome, flight, calls } = goHomeFixture({ base: { systemID: SYSTEM + 1 } });
  assert.equal(goHome(flight, NOW, "rt"), true);
  assert.deepEqual(calls.visible.map(a => a[1]), [0], "no base station here: the runtime picks the best one in the current system");
});

test("FA-8: a visible ship with a live journey goes home through returnHome (ice trip AND shipment escort), never the visible warp", () => {
  for (const kind of ["known_space_ice", "shipment_escort"]) {
    const { goHome, flight, calls } = goHomeFixture({ returnOk: true, flight: { missionJourney: { kind, ownerID: 77, status: "going" } } });
    assert.equal(goHome(flight, NOW, "rt"), true, "handled by returnHome");
    assert.deepEqual(calls.returnHome.map(a => [a[0], a[1]]), [["f", 77]], kind + ": the REAL goHome asked the journey owner to fly it home");
    assert.equal(calls.visible.length, 0, kind);
  }
});

test("FA-8 pin: no base, or a journey flight without an owner -> holds in place", () => {
  for (const over of [{ noBase: true }, { flight: { missionJourney: { kind: "x", status: "going" } } },
    { noVisible: true }, { visibleResult: false }]) {
    const { goHome, flight, calls } = goHomeFixture(over);
    assert.equal(goHome(flight, NOW, "rt"), false, JSON.stringify(Object.keys(over)));
  }
});

test("FA-8 pin: a virtual flight still goes home by docking at its base (unchanged)", () => {
  const { goHome, flight, calls } = goHomeFixture({ flight: { materialized: false } });
  assert.equal(goHome(flight, NOW, "rt"), true);
  assert.equal(flight.phase, "docked");
  assert.equal(calls.visible.length, 0);
});

// ---- livingTerritorialPopulation.runFlight ----
function refusedEmpireFlight() {
  const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
  const factionID = 500001;
  const rows = data.systems.filter(r => r[1] === factionID).slice(0, 4);
  const systems = rows.map(([solarSystemID, f, regionID]) => ({ solarSystemID, factionID: f, regionID, security: 0.6 }));
  const ids = rows.map(r => r[0]);
  const stations = ids.map((solarSystemID, i) => ({ stationID: 100 + i, solarSystemID, corporationID: 99 }));
  const worldData = { getSolarSystems: () => systems, getStations: () => stations, getStationFactionID: () => factionID,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)), getStargatesForSystem: () => [] };
  const base = { stationID: 100, systemID: ids[0], operatingSystemIDs: ids.slice(0, 3) };
  const state = { corporateTerritories: { rules: { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1,
    empireBaseBudget: 8, hosting: [] }, corporations: [{ corporationID: 10, factionID, specialty: "mining",
    families: ["miner"], bases: [base] }] } };
  const flight = () => ({ flightID: "refused", routeID: "saved", homeCorporationID: 10, operationalBaseStationID: 100,
    currentSystemID: ids[0], materialized: true, dynamicRouteSpec: { systemIDs: [ids[0], ids[2]] } });
  return { state, worldData, flight, route: { systemIDs: ids.slice(0, 3) } };
}

test("FA-8: a refused flight already flying home keeps running its physical tick; one that is not flying home still holds", () => {
  const fx = refusedEmpireFlight();
  const go = recover => { const log = []; population.runFlight(fx.state, fx.flight(), fx.route, fx.worldData, NOW,
    () => log.push("run"), () => log.push("hold"), recover); return log; };
  assert.deepEqual(go({ homing: () => true }), ["run"], "flying home: the physical tick runs");
  assert.deepEqual(go({ homing: () => false }), ["hold"], "not flying home: refused route still holds");
});

test("FA-8: a visible ship refused for an ice trip / shipment escort takes the same way home after the same checks", () => {
  const fx = refusedEmpireFlight();
  const flight = { ...fx.flight(), family: "miner", homeFactionID: 500001,
    missionJourney: { kind: "known_space_ice", ownerID: 77, status: "going", systemIDs: fx.route.systemIDs.slice().reverse().concat([1]) },
    knownSpaceIceExpedition: { ownerID: 77, requiredIceSupply: true, resourceFamily: "ice", factionID: 500001, status: "going" } };
  let sent = 0;
  const hold = () => "held";
  const gh = goHomeFixture({ returnOk: true });
  const realGoHome = f => { sent++; return gh.goHome(f, NOW, "rt"); }; // the REAL goHome, not a stub of it
  for (let i = 1; i < population.TERRITORY_REFUSAL_LIMIT; i++) {
    assert.equal(population.runFlight(fx.state, flight, fx.route, fx.worldData, NOW, () => "ran", hold,
      { goHome: realGoHome }), "held");
  }
  assert.equal(sent, 0, "not before check N");
  assert.equal(population.runFlight(fx.state, flight, fx.route, fx.worldData, NOW, () => "ran", hold,
    { goHome: realGoHome }), undefined, "handled at check N");
  assert.equal(sent, 1);
  assert.deepEqual(gh.calls.returnHome.map(a => [a[0], a[1]]), [["refused", 77]], "the journey flew home through the real goHome -> returnHome");
  assert.equal(gh.calls.visible.length, 0);
  assert.equal(flight.lastError, "REQUIRED_ICE_ROUTE_REFUSED", "it really went through the ice-trip hold");
});

// ---- the real runtime: warp to the base station, dock, stop only for a scram ----
const startHome = f => f.runtime._testing.sendVisibleFlightHomeForTest(f.flight, STATION, NOW, f.space);

test("FA-8: a visible PIRATE-family ship (not a worker) warps to its base station and docks", () => {
  const f = fixture({ phase: "gate_arrival", family: "pirate", role: "pirate", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(startHome(f), true);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION, "warp plan to the base station");
  runFor(f, NOW + 1000, 30_000, () => f.warps.length > 0);
  assert.equal(f.warps[0]?.targetEntityID, STATION, "warps to the station, never empty space");
  f.land(STATION);
  runFor(f, NOW + 40_000, 10_000);
  assert.equal(f.flight.materialized, false, "docked at its base");
  assert.equal(f.flight.flee, undefined, "episode closed");
  assert.ok(f.removed.includes(HULL));
});

test("FA-8: scrambled -> it cannot warp, so no home flight starts and it stays where it is (a scram stops it)", () => {
  const f = fixture({ phase: "gate_arrival", family: "pirate", role: "pirate", nextTransitionAtMs: NOW + 60_000 });
  f.scramble(2);
  assert.equal(startHome(f), false);
  assert.equal(f.flight.flee, undefined);
  assert.equal(f.flight.materialized, true);
});

test("FA-8: no base station on the grid -> no home flight (it holds as before)", () => {
  const f = fixture({ phase: "gate_arrival", family: "pirate", role: "pirate", station: false, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(startHome(f), false);
  assert.equal(f.flight.flee, undefined);
});

test("FA-8: scrambled while aligning on the way home -> the combat pin holds it; the home flight resumes when the scram drops", () => {
  const f = fixture({ phase: "gate_arrival", family: "pirate", role: "pirate", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(startHome(f), true);
  f.flight.phase = "aligning"; f.scramble(2); f.shoot(NOW);
  f.tick(NOW + 1000);
  assert.ok(f.flight.flee, "still on its way home, not dropped");
  assert.equal(f.flight.materialized, true, "a tackled ship is not docked out from under the player");
});

// ---- fix round 1: the home dock books nothing, tells itself from a shelter, re-target, timer, any-system dock ----
function landAndDock(f, from = NOW + 1000) {
  runFor(f, from, 30_000, () => f.warps.length > 0);
  f.land(STATION);
  return runFor(f, from + 30_000, 10_000);
}

test("FA-8 dock: a home dock books NO arrival at the route station and is no shelter (kills: dock via settleAtStation; home branch off)", () => {
  const f = fixture({ phase: "gate_arrival", family: "hauler", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  const trips = f.state.metrics.completedTrips, dir = f.flight.direction;
  assert.equal(startHome(f), true);
  landAndDock(f);
  assert.equal(f.flight.materialized, false, "docked");
  assert.deepEqual(f.arrivals, [], "no arrival booked at the route station (no delivery_pending / ore deposit)");
  assert.equal(f.state.metrics.completedTrips, trips, "no trip counted");
  assert.equal(f.flight.direction, dir, "the route direction is not flipped");
  assert.equal(f.flight.fleeShelter, undefined, "a home dock is not a shelter");
  assert.equal(f.flight.flee, undefined);
  assert.ok(f.removed.includes(HULL), "the hull left once");
});

test("FA-8 dock: a duty-route (miner) home dock deposits nothing at the berth station", () => {
  const f = fixture({ phase: "gate_arrival", family: "miner", role: "miner", routeKind: "duty", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(startHome(f), true);
  landAndDock(f);
  assert.equal(f.flight.materialized, false);
  assert.deepEqual(f.arrivals, []);
});

test("FA-8 homing: a flee re-targeted away from the base is no longer homing, and the pirate keeps no flee state (kills: homing ignores the target)", () => {
  const f = fixture({ phase: "gate_arrival", family: "pirate", role: "pirate", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(startHome(f), true);
  assert.equal(f.runtime._testing.flightHomingForTest(f.flight), true, "flying to its base");
  f.flight.flee.targetID = PLANET_A; f.flight.flee.targetKind = "celestial";
  assert.equal(f.runtime._testing.flightHomingForTest(f.flight), false, "re-targeted: not homing, the territory check holds it again");
  assert.equal(f.flight.flee, undefined, "a non-worker has no ladder: no stale flee state keeps its movement lease");
});

test("FA-8 timer: a ship that just fired does not dock until its weapons timer is over (a player cannot either)", () => {
  const f = fixture({ phase: "gate_arrival", family: "pirate", role: "pirate", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(startHome(f), true);
  runFor(f, NOW + 1000, 30_000, () => f.warps.length > 0);
  f.land(STATION);
  f.fire();
  f.tick(NOW + 40_000);
  assert.equal(f.flight.materialized, true, "weapons timer running: holds at the station");
  f.ceaseFire();
  runFor(f, NOW + 200_000, 10_000);
  assert.equal(f.flight.materialized, false, "timer over: docks");
});

test("FA-8 any system: base elsewhere -> it warps to and docks at the best station of the system it is in; none -> no start", () => {
  const near = 60009777;
  const stations = [
    { itemID: STATION, kind: "station", radius: 20000, ownerID: 1000135, position: { x: 3e11, y: 0, z: 0 } },
    { itemID: near, kind: "station", radius: 20000, ownerID: 1000135, position: { x: 9e11 + 400000, y: 0, z: 0 } }];
  const f = fixture({ stations, phase: "gate_arrival", family: "pirate", role: "pirate", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  assert.equal(f.runtime._testing.sendVisibleFlightHomeForTest(f.flight, 0, NOW, f.space), true);
  assert.equal(f.flight.warpPlan?.targetEntityID, near, "the best (nearest legal) station in this system");
  const g = fixture({ station: false, phase: "gate_arrival", family: "pirate", role: "pirate", nextTransitionAtMs: NOW + 60_000 });
  assert.equal(g.runtime._testing.sendVisibleFlightHomeForTest(g.flight, 0, NOW, g.space), false, "no station: it holds as before");
});
