"use strict";

// A hauler or miner under fire tries to save itself (owner rules, 28 Oct 2026).
//
// The 28 Oct 03:05 report: five Archangels Wreathe haulers sat at the Utopia -> Litom gate and
// died one by one over five minutes while a Muninn with no scrambler shot them. The combat pin
// (`holdFlightForCombat`) held every one of them on the grid: being shot, and their own locks
// and guns, count as "in combat", and the pin defers the gate jump for up to ten minutes.
//
// The owner's flee priority for a hauler or miner under attack:
//   1. at a gate: jump through;
//   2. at a station: dock;
//   3. a station in the system it may dock at: warp there and dock;
//   4. otherwise a RANDOM celestial it has not used in the last ten minutes. Never empty space.
// A scram or point stops warping, never a gate jump or a dock (EVE rule). A hull that fired
// its own weapons in the last 60 s may not jump or dock until that timer ends. After escaping
// it resumes the trip or the shift once the attacker has left the system.
//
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
    // The 03:05 haulers had the attacker locked and their own guns cycling.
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
  const removed = [], warps = [], pilotLines = [];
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
      shouldHoldReplacementFlight: () => false, notifyStationArrival: () => {},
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
  return { runtime, state, flight, hull, attacker, entities, scene, space, route, controller, removed, warps, pilotLines,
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

// IPL b19 U1: presence follows the source hull's type, including both capsule types.
function presentFixture() {
  const itemStore = require("../src/services/inventory/itemStore");
  const { sourceShipID } = require("../src/space/npc/npcThreatMemory");
  const { createFlightEscape } = require("../src/space/npc/ambientTraffic/livingFlightEscape");
  const entities = new Map([[ATTACKER, { itemID: ATTACKER, kind: "ship", typeID: 12015 }]]);
  const runtime = { scenes: new Map([[SYSTEM, { getEntityByID: id => entities.get(id) || null }]]) };
  const escape = createFlightEscape({ PHASE: {}, sourceShipID, isCapsuleTypeID: itemStore.isCapsuleTypeID });
  return { entities, itemStore, present: ids => escape.helpers.attackersPresent(runtime, SYSTEM, ids) };
}

test("U1: a real ship remains a present attacker; missing entities do not", () => {
  const f = presentFixture();
  assert.deepEqual(f.present([ATTACKER, 9999]), [ATTACKER]);
});

for (const typeID of [670, 33328]) test(`U1: capsule type ${typeID} is never a present attacker`, () => {
  const f = presentFixture();
  f.entities.get(ATTACKER).typeID = typeID;
  assert.equal(f.itemStore.isCapsuleTypeID(typeID), true);
  assert.deepEqual(f.present([ATTACKER]), []);
});

test("U1: a drone counts only while its source ship is present and is not a capsule", () => {
  const f = presentFixture(), droneID = ATTACKER + 1;
  f.entities.set(droneID, { itemID: droneID, kind: "drone", typeID: 2456, controllerID: ATTACKER });
  assert.deepEqual(f.present([droneID]), [droneID], "the real source ship still counts");
  f.entities.get(ATTACKER).typeID = f.itemStore.CAPSULE_TYPE_ID;
  assert.deepEqual(f.present([droneID]), [], "a drone of a capsule does not hold an episode");
  f.entities.delete(ATTACKER);
  assert.deepEqual(f.present([droneID]), [], "an orphan drone still does not count");
});

test("03:05 case: a hauler shot at its gate by a player without a scrambler jumps through within seconds", () => {
  const f = fixture({ phase: "gate_dwell" });
  f.shoot(NOW - 1000); f.fire();
  f.ceaseFire(); // owner Q3: it does not shoot back, so it carries no weapons timer
  const jumpedAt = runFor(f, NOW, 15_000);
  assert.notEqual(jumpedAt, null, `still on the grid after 15 s: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.currentSystemID, NEXT, "it left the system on its route");
  assert.equal(f.flight.materialized, false);
  assert.ok(f.removed.includes(HULL), "the hull is removed as a gate jump");
  assert.equal(f.state.metrics.physicalGateJumps, 1);
  assert.notEqual(f.flight.lastTransitionReason, "held-in-combat");
});

test("scene clock: the shot window is read on scene time, so a warped LU clock (+40 h) does not hide a fresh shot", () => {
  const f = fixture({ phase: "gate_dwell", nextTransitionAtMs: NOW + 40 * 3_600_000 + 6000 });
  f.scene.getCurrentSimTimeMs = () => NOW;
  f.shoot(NOW - 1000); f.ceaseFire();
  const later = NOW + 40 * 3_600_000;
  assert.notEqual(runFor(f, later, 15_000), null, `still on the grid: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.currentSystemID, NEXT, "it jumped: the shot is 1 s old on the scene clock");
});

test("a scrambled hauler at its gate still jumps (a scram stops warping, not a gate jump)", () => {
  const f = fixture({ phase: "gate_dwell" });
  f.shoot(NOW - 1000); f.scramble(2);
  assert.notEqual(runFor(f, NOW, 15_000), null, `held: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.currentSystemID, NEXT);
});

test("a hauler that fired its own guns waits out the 60 s weapons timer, then jumps", () => {
  const f = fixture({ phase: "gate_dwell", nextTransitionAtMs: NOW - 1 });
  f.shoot(NOW - 1000); f.fire();
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, SYSTEM, "a weapons timer blocks the jump");
  f.ceaseFire();
  f.tick(NOW + 30_000);
  assert.equal(f.flight.currentSystemID, SYSTEM, "the timer runs 60 s from the last shot it fired");
  f.shoot(NOW + 59_000);
  assert.notEqual(runFor(f, NOW + 60_000, 10_000), null, `held: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.currentSystemID, NEXT);
});

test("the jump is not blocked by the protection hold when the attacked hauler can leave", () => {
  const f = fixture({ phase: "gate_dwell", nextTransitionAtMs: NOW - 1 });
  // An aggression report on itself, nobody to answer it: the old hold kept it at the gate.
  f.flight.securityReports = [{ id: `aggression:flight:${SYSTEM}`, source: "witness", routeID: "route",
    systemID: SYSTEM, anchorID: GATE_OUT, corporationID: 1000135, factionID: 500011,
    observedAtMs: NOW - 2000, expiresAtMs: NOW + 900_000, strength: 3.3, attackerEntityIDs: [ATTACKER] }];
  f.shoot(NOW - 1000);
  assert.notEqual(runFor(f, NOW, 10_000), null, `held: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.currentSystemID, NEXT);
});

test("C2: a hauler shot in space warps to a station in the system, docks, and stays docked while the attacker is here", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  f.shoot(NOW - 1000);
  f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION, `warp to the station, got ${JSON.stringify(f.flight.warpPlan)}`);
  runFor(f, NOW + 1000, 30_000, () => f.warps.length > 0);
  assert.ok(f.warps.length > 0, "the warp is issued");
  assert.equal(f.warps[0].targetEntityID, STATION, "a station, never a point in empty space");
  f.land(STATION);
  runFor(f, NOW + 40_000, 10_000);
  assert.equal(f.flight.materialized, false, "docked");
  assert.equal(f.flight.currentSystemID, SYSTEM, "docked in this system, the trip is not skipped");
  // Sheltered: no undock or re-materialization while the attacker is still in space here.
  f.tickVirtual(NOW + 60_000);
  f.tickVirtual(NOW + 120_000);
  assert.equal(f.flight.materialized, false);
  assert.ok(f.entities.has(ATTACKER));
  assert.ok(f.flight.fleeShelter, "the flight remembers why it is waiting");
  // The attacker leaves: the trip resumes.
  f.entities.delete(ATTACKER);
  f.tickVirtual(NOW + 180_000);
  assert.equal(f.flight.fleeShelter, undefined, "released once the attacker has left the system");
});

test("with no station it may dock at, it warps to a random celestial it has not used in 10 minutes", () => {
  const f = fixture({ phase: "gate_arrival", station: false, position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  f.flight.fleeCelestials = [{ itemID: PLANET_A, atMs: NOW - 5 * 60_000 }, { itemID: MOON, atMs: NOW - 9 * 60_000 }];
  f.shoot(NOW - 1000);
  f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, PLANET_B,
    "the only celestial not used in the last 10 minutes");
  const targets = new Set();
  for (let i = 0; i < 12; i++) {
    const g = fixture({ phase: "gate_arrival", station: false, position: { x: 9e11 + 20000, y: 0, z: 0 } });
    g.shoot(NOW + i * 7919 - 1000);
    g.tick(NOW + i * 7919);
    targets.add(g.flight.warpPlan?.targetEntityID);
  }
  assert.ok([...targets].every(id => [PLANET_A, PLANET_B, MOON].includes(id)), "always a celestial");
  assert.ok(targets.size > 1, "the celestial is random, not always the same one");
});

test("hiding at a celestial, it moves on when shot again and resumes once the attacker leaves", () => {
  const f = fixture({ phase: "gate_arrival", station: false, position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  f.shoot(NOW - 1000);
  f.tick(NOW);
  const first = f.flight.warpPlan.targetEntityID;
  runFor(f, NOW + 1000, 30_000, () => f.warps.length > 0);
  f.land(first);
  f.tick(NOW + 40_000);
  assert.equal(f.flight.materialized, true, "it waits at the celestial");
  assert.equal(f.flight.currentSystemID, SYSTEM);
  assert.ok(f.flight.fleeCelestials.some(c => c.itemID === first), "the celestial is remembered for 10 minutes");
  // Shot again at the celestial: another one, not the same.
  f.shoot(NOW + 50_000);
  f.tick(NOW + 50_000);
  const second = f.flight.warpPlan?.targetEntityID;
  assert.ok(second && second !== first, "a different celestial");
  runFor(f, NOW + 51_000, 30_000, () => f.warps.length > 1);
  f.land(second);
  f.tick(NOW + 90_000);
  // The attacker leaves the system: it resumes its trip to its next gate.
  f.entities.delete(ATTACKER);
  f.tick(NOW + 200_000);
  assert.equal(f.flight.warpPlan?.targetEntityID, GATE_OUT, "back on its route");
});

test("a hauler shot at its destination station docks", () => {
  const f = fixture({ phase: "station_dwell", position: { x: 3e11 + 25000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 8000 });
  f.shoot(NOW - 1000);
  runFor(f, NOW, 5000);
  assert.equal(f.flight.materialized, false, `held: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.lastTransitionReason, "physical-station-dock");
});

test("a hauler shot while undocking next to a station docks again", () => {
  const f = fixture({ phase: "station_departure", position: { x: 3e11 + 25000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 8000 });
  f.flight.poweredUndock = { startedAtMs: NOW - 1000, origin: { x: 3e11, y: 0, z: 0 }, clearanceMeters: 1e9, maximumDurationMs: 60_000 };
  f.shoot(NOW - 1000);
  runFor(f, NOW, 5000);
  assert.equal(f.flight.materialized, false, `held: ${f.flight.lastTransitionReason}`);
  assert.ok(f.flight.fleeShelter, "docked and waiting for the attacker to leave");
});

test("a scrambled hauler in space cannot warp: it stays, and leaves once the scram drops", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 600_000 });
  f.shoot(NOW - 1000); f.scramble(2);
  runFor(f, NOW, 20_000);
  assert.equal(f.warps.length, 0, "no warp while scrambled");
  assert.equal(f.flight.materialized, true, "it never vanishes from under the player");
  assert.equal(f.flight.warpPlan?.targetEntityID === STATION, false);
  f.unscramble();
  f.shoot(NOW + 21_000);
  f.tick(NOW + 21_000);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION, "the scram dropped: it runs for the station");
});

test("a warp disruptor (point) blocks the warp the same way", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 600_000 });
  f.shoot(NOW - 1000); f.scramble(1);
  runFor(f, NOW, 20_000);
  assert.equal(f.warps.length, 0);
  assert.equal(f.flight.materialized, true);
  f.unscramble(); f.shoot(NOW + 21_000);
  f.tick(NOW + 21_000);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION);
});

test("a scram while aligning logs pinned stay once and keeps the same escape plan", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 } });
  f.shoot(NOW - 1000); f.tick(NOW);
  const plan = f.flight.warpPlan;
  assert.ok(plan);
  f.scramble(2);
  f.tick(NOW + 1000); f.tick(NOW + 2000);
  const stays = f.pilotLines.filter(line => line.to === "pinned" && line.reason === "stay");
  assert.equal(stays.length, 1);
  assert.equal(stays[0].from, "aligning");
  assert.equal(f.flight.warpPlan, plan);
  assert.equal(f.warps.length, 0);
});

test("a refused warp logs once per plan while retries and the plan remain intact", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 } });
  f.shoot(NOW - 1000); f.tick(NOW);
  const plan = f.flight.warpPlan;
  plan.orders.push({ ...plan.orders[0], entityID: HULL + 1 });
  let attempts = 0;
  f.space.warpDynamicEntityToPoint = () => { attempts++; return { success: false, errorMsg: "SHIP_NOT_FOUND" }; };
  const due = Math.max(NOW + 1000, ...plan.orders.map(order => order.issueAtMs));
  f.tick(due); f.tick(due + 1000);
  assert.equal(attempts, 4);
  const refusals = f.pilotLines.filter(line => line.reason === "refusedWarp");
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0].entityID, HULL);
  assert.equal(refusals[0].extra.error, "SHIP_NOT_FOUND");
  assert.equal(f.flight.warpPlan, plan);
  assert.equal(f.flight.lastError, "SHIP_NOT_FOUND");
  assert.equal(plan.orders[0].issuedAtMs, 0);
});

test("a miner shot on its belt warps to its station and docks, then resumes its shift after the attacker leaves", () => {
  const f = fixture({ phase: "duty_live", family: "miner", role: "miner", routeKind: "duty",
    position: { x: -4e11 + 5e6 + 30000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 600_000 });
  f.shoot(NOW - 1000);
  f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION, `warp to its station, got ${f.flight.phase}/${f.flight.lastTransitionReason}`);
  runFor(f, NOW + 1000, 30_000, () => f.warps.length > 0);
  f.land(STATION);
  runFor(f, NOW + 40_000, 10_000);
  assert.equal(f.flight.materialized, false, "docked");
  assert.ok(f.flight.fleeShelter);
  f.tickVirtual(NOW + 60_000);
  assert.equal(f.flight.materialized, false, "stays docked while the attacker is in the system");
  f.entities.delete(ATTACKER);
  f.tickVirtual(NOW + 120_000);
  assert.equal(f.flight.fleeShelter, undefined, "the shift resumes once the attacker has left");
});

test("an unshot hauler is not diverted: the flee only starts when it is shot", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW - 1 });
  f.hull.lockedTargets.clear();
  f.tick(NOW);
  assert.notEqual(f.flight.warpPlan?.targetEntityID, STATION);
});

// Owner Q4: other haulers of the same corporation that were NOT shot avoid the attacked gate
// while the attack report is live. Already standing at it, the way out is through it.
function attackReport(f, systemID, anchorID = GATE_OUT) {
  const other = world.flight("victim", [], { family: "hauler", routeID: "route", currentSystemID: systemID,
    homeCorporationID: 1000135, materialized: false, phase: "virtual_transit" });
  other.securityReports = [{ id: `aggression:victim:${systemID}`, source: "witness", routeID: "route",
    systemID, anchorID, corporationID: 1000135, factionID: 500011,
    observedAtMs: NOW - 2000, expiresAtMs: NOW + 900_000, strength: 3.3, attackerEntityIDs: [ATTACKER] }];
  f.state.flights.victim = other;
  return other;
}

test("an unshot same-corp hauler waiting at the attacked gate jumps out rather than waiting in the attack", () => {
  const f = fixture({ phase: "gate_dwell", nextTransitionAtMs: NOW - 1 });
  f.hull.lockedTargets.clear();
  attackReport(f, SYSTEM);
  assert.notEqual(runFor(f, NOW, 10_000), null, `held: ${f.flight.lastTransitionReason}`);
  assert.equal(f.flight.currentSystemID, NEXT);
});

test("an unshot same-corp hauler whose next system is under attack waits where it is", () => {
  const f = fixture({ phase: "gate_dwell", nextTransitionAtMs: NOW - 1 });
  f.hull.lockedTargets.clear();
  attackReport(f, NEXT, GATE_NEXT_SIDE);
  runFor(f, NOW, 10_000);
  assert.equal(f.flight.currentSystemID, SYSTEM, "it does not fly into the attack");
  assert.match(String(f.flight.lastTransitionReason), /waiting-for/);
});

test("an unshot same-corp hauler docked on the attacked route stays docked while the report is live", () => {
  const f = fixture({ phase: "docked", nextTransitionAtMs: NOW - 1 });
  Object.assign(f.flight, { materialized: false, entityIDs: [] });
  attackReport(f, SYSTEM);
  assert.equal(f.runtime.protection.hold(f.flight, NOW), true);
});

// Owner answer Q-A (28 Oct 2026): its own route/berth station first, then its own faction's,
// then any other NPC station, nearest first; never a station of an LU conflict opponent.
// The hauler here flies for Serpentis Corporation (1000135, Serpentis); Dominations (1000138)
// is Angel Cartel, another pirate faction; Caldari Navy (1000035) is an empire opponent.
const station = (itemID, ownerID, x) => ({ itemID, kind: "station", radius: 20000, ownerID, position: { x, y: 0, z: 0 } });
const IN_SPACE = { phase: "gate_arrival", position: { x: 9e11 + 20000, y: 0, z: 0 }, nextTransitionAtMs: NOW + 60_000 };

test("it prefers its own faction's station over a nearer one of another faction", () => {
  const f = fixture({ ...IN_SPACE, stations: [station(61, 1000138, 8e11), station(62, 1000135, 1e11)] });
  f.shoot(NOW - 1000); f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, 62);
});

test("with none of its own, it takes the nearest NPC station that is not an opponent's", () => {
  const f = fixture({ ...IN_SPACE, stations: [station(61, 1000138, 1e11), station(63, 1000138, 8e11), station(64, 1000035, 8.9e11)] });
  f.shoot(NOW - 1000); f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, 63, "the nearest Angel station; never the Caldari Navy one");
});

test("it never docks at an LU conflict opponent's station: a celestial instead", () => {
  const f = fixture({ ...IN_SPACE, stations: [station(64, 1000035, 8.9e11)] });
  f.shoot(NOW - 1000); f.tick(NOW);
  assert.ok([PLANET_A, PLANET_B, MOON].includes(f.flight.warpPlan?.targetEntityID),
    `expected a celestial, got ${f.flight.warpPlan?.targetEntityID}`);
});

// A ship jumps only within jump range of the gate, in every phase (coordinator 31 Oct; TQ rule). Before
// this a hauler in GATE_DWELL was "at the gate" at any distance (a staged celestial hauler, or a real one
// pushed or webbed away, would jump from 25 km). The wing is judged by its LEAD.
test("a hauler in gate_dwell 25 km from its gate, under fire, does NOT jump: it warps per the ladder", () => {
  const f = fixture({ phase: "gate_dwell", position: { x: 25_000, y: 40_000, z: 0 }, nextTransitionAtMs: NOW + 60_000 });
  f.shoot(NOW - 1000);
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, SYSTEM, "no jump");
  assert.equal(f.state.metrics.physicalGateJumps, 0);
  assert.ok(f.flight.warpPlan, "it plans a warp (station or celestial)");
});

// Gate radius is 15 km in this fixture, so a hull "d km out" below sits at surface = distance - 15 km - 100 m.
function wingFixture(rearX, extra = {}) {
  const burns = [];
  let arrived = false;
  const f = fixture({ phase: "gate_dwell", position: { x: 0, y: 0, z: 0 }, ...extra,
    livingGateTravel: { burnToGate: args => { burns.push(args.entityIDs.length); return { arrived, pending: [], ordered: [] }; },
      jumpIn() {}, breakCloak() {} } });
  const rear = { ...f.hull, itemID: HULL + 1, position: { x: rearX, y: 0, z: 0 }, lockedTargets: new Map(), activeModuleEffects: new Map() };
  f.entities.set(rear.itemID, rear);
  f.flight.entityIDs = [HULL, rear.itemID];
  return { ...f, rear, burns, arrive: () => { arrived = true; } };
}

test("a gate_dwell wing, lead at the gate and a rear hull ~5 km from the gate surface, burns the rest in, then jumps as one", () => {
  const w = wingFixture(15_000 + 100 + 5_000);
  w.shoot(NOW - 1000);
  w.tick(NOW);
  assert.equal(w.flight.currentSystemID, SYSTEM, "not yet: the rear hull is still burning in");
  assert.equal(w.flight.lastTransitionReason, "fleeing-burn-to-gate");
  assert.ok(w.burns.length >= 1);
  w.arrive();
  w.tick(NOW + 1000);
  assert.equal(w.flight.currentSystemID, NEXT, "jumped once everyone is in reach");
});

test("a gate_dwell wing with a rear hull 30 km out does not burn or jump: next rung (warp)", () => {
  const w = wingFixture(30_000 + 15_000);
  w.shoot(NOW - 1000);
  w.tick(NOW);
  assert.equal(w.flight.currentSystemID, SYSTEM);
  assert.equal(w.burns.length, 0);
  assert.ok(w.flight.warpPlan, "it plans a warp instead");
});

test("a gate_dwell wing whose LEAD is 20 km out does not jump even if a rear hull is at the gate", () => {
  const f = fixture({ phase: "gate_dwell", position: { x: 40_000, y: 0, z: 0 } });
  const rear = { ...f.hull, itemID: HULL + 1, position: { x: 0, y: 0, z: 0 }, lockedTargets: new Map(), activeModuleEffects: new Map() };
  f.entities.set(rear.itemID, rear);
  f.flight.entityIDs = [HULL, rear.itemID];
  f.shoot(NOW - 1000);
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, SYSTEM);
});

test("an unshot same-corp hauler in gate_dwell 25 km from the attacked gate does not 'leave the attacked system' by jumping", () => {
  const f = fixture({ phase: "gate_dwell", position: { x: 40_000, y: 0, z: 0 }, nextTransitionAtMs: NOW - 1 });
  f.hull.lockedTargets.clear();
  attackReport(f, SYSTEM);
  f.tick(NOW); f.tick(NOW + 1000);
  assert.equal(f.flight.currentSystemID, SYSTEM);
  assert.equal(f.state.metrics.physicalGateJumps, 0);
});

test("a hauler held in gate_arrival 40 km from every gate warps when shot, never jumps (stage celestial, E4)", () => {
  const f = fixture({ phase: "gate_arrival", position: { x: 25_000, y: 40_000, z: 0 }, nextTransitionAtMs: NOW + 90_000 });
  f.shoot(NOW - 1000);
  f.tick(NOW);
  assert.ok(f.flight.warpPlan, "a warp is planned");
  assert.equal(f.flight.currentSystemID, SYSTEM, "no jump");
});
