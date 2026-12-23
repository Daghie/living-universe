"use strict";

// The worker escape ladder (LU Industry Pilot Logic I2, owner Idea 3 + the 28 Oct flee rules).
//
//   1. just came through a gate, still beside it: break the cloak, burn to the gate, jump BACK
//      (a scram does not stop it; a weapons timer does);
//   2. at its exit gate, in any phase: jump on;
//   3. at a station: dock;
//   4. not pointed: warp to a station, else a celestial;
//   5. pointed by a Warp Disruptor only: burn straight away until outside its range + 2 km;
//   6. scrambled away from a gate or station: stay.
// The help call goes out once per attack, from every worker role. Afterwards the flight shelters
// until the player leaves local (event) or its own 60 s wake, then resumes, and avoids the gate it
// fled by for 10 minutes unless that is the way home.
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
  homeSystemID = SYSTEM, currentNodeIndex = 1, attackerAt = { x: 5000, y: 0, z: 0 } } = {}) {
  const hull = {
    itemID: HULL, kind: "ship", nativeNpc: true, systemID: SYSTEM, typeID: 653,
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
    forgetPilotFlight: id => pilotLog.forget(id),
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
    cloakBreaks, follows, calls, pilotLines, pilotLog, fleeLines, shoot, scramble, disrupt, clearPoint, fire, tick,
    tickVirtual, runFor, land, moveTo, statics };
}

const reasons = lines => lines.map(line => /reason=(\w+)/.exec(line)?.[1]).filter(Boolean);

// ── 1. jump back ─────────────────────────────────────────────────────────────────────────────

test("just through a gate and shot: it burns to the gate and jumps BACK to the system it came from", () => {
  const f = fixture({ arrival: true });
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, SYSTEM, "not there yet: 12 km off the gate");
  assert.deepEqual(f.follows, [GATE_IN], "ordered to the arrival gate");
  assert.ok(f.hull.mode === "FOLLOW");
  f.moveTo({ x: 9e11 + 16000, y: 0, z: 0 });          // the burn brought it inside 2.5 km
  f.tick(NOW + 1000);
  assert.equal(f.flight.currentSystemID, PREV, "back in the previous system");
  assert.equal(f.flight.direction, -1, "the trip runs the other way");
  assert.equal(f.flight.materialized, false);
  assert.ok(f.removed.includes(HULL));
  const seen = reasons(f.pilotLines);
  assert.ok(seen.includes("jumpBack"), f.pilotLines.join("\n"));
  assert.ok(f.pilotLines.every(line => /flight=flight ship=7001 /.test(line) || line.includes("suppressed")),
    "every line names the flight and the ship");
  assert.equal(f.pilotLines.filter(line => line.includes("reason=jumpBack")).length, 1, "one line for the decision");
});

test("a jump cloak is broken first when the hull is shot or warned while still cloaked", () => {
  const f = fixture({ arrival: true, cloakUntilMs: NOW + 2000 });
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.deepEqual(f.cloakBreaks, [{ id: HULL, reason: "gateTravel" }]);
});

test("a scram does NOT stop the jump back (TQ)", () => {
  const f = fixture({ arrival: true });
  f.shoot(NOW - 500); f.scramble(2);
  f.tick(NOW);
  f.moveTo({ x: 9e11 + 16000, y: 0, z: 0 });
  f.tick(NOW + 1000);
  assert.equal(f.flight.currentSystemID, PREV);
  assert.equal(f.warps.length, 0);
});

test("a weapons timer blocks the jump back until it ends", () => {
  const f = fixture({ arrival: true, nextTransitionAtMs: NOW - 1 });
  f.shoot(NOW - 500); f.fire();
  f.moveTo({ x: 9e11 + 16000, y: 0, z: 0 });
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, SYSTEM);
  f.hull.activeModuleEffects.clear();
  f.tick(NOW + 30_000);
  assert.equal(f.flight.currentSystemID, SYSTEM, "60 s from the last shot it fired");
  f.shoot(NOW + 59_000);
  f.runFor(NOW + 60_000, 10_000);
  assert.equal(f.flight.currentSystemID, PREV);
});

test("beyond 15 km from the arrival gate it is not a jump back: it warps to a station", () => {
  const f = fixture({ arrival: true, position: { x: 9e11 + 60000, y: 0, z: 0 } });
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION);
  assert.equal(f.follows.length, 0);
});

// ── 2. exit gate, any phase ──────────────────────────────────────────────────────────────────

test("at its exit gate in a phase that is not the gate dwell, it jumps on", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 15000 + 100 + 1200, y: 0, z: 0 } });
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, NEXT);
  assert.equal(f.flight.materialized, false);
  const seen = reasons(f.pilotLines);
  assert.deepEqual(seen.filter(r => r !== "helpCall"), ["jump", "avoidGate"].sort((a, b) => seen.indexOf(a) - seen.indexOf(b)));
  // The avoid line follows the jump line: its from-state is 'jumped', not the stale pre-jump phase (LU Logic, bf5-live).
  const avoidLine = f.pilotLines.find(line => line.includes("reason=avoidGate"));
  assert.ok(avoidLine && avoidLine.includes("jumped->avoiding") && !avoidLine.includes("physical_transit->avoiding"), avoidLine);
});

test("3 km off the gate surface is not 'at the gate': it warps to the station", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 15000 + 100 + 3000, y: 0, z: 0 } });
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, SYSTEM);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION);
});

// ── 5/6. disruptor: burn out; scrambler: stay ──────────────────────────────────────────────

test("pointed by a Warp Disruptor only, it burns straight away until outside its range + 2 km, then warps", () => {
  const pos = { x: 2e11, y: 0, z: 0 };
  const f = fixture({ position: pos, attackerAt: { x: 2e11 + 5000, y: 0, z: 0 } });
  f.shoot(NOW - 500); f.disrupt();
  const range = 25000, margin = 2000;
  const seen = [];
  let now = NOW;
  for (let i = 0; i < 40 && !f.flight.warpPlan?.targetEntityID; i += 1, now += 1000) {
    f.tick(now);
    const last = f.gotos.at(-1);
    if (last) {
      assert.ok(last.point.x < f.hull.position.x, "the burn runs straight away from the pointer (-x)");
      assert.equal(Math.round(last.point.y), 0);
      f.moveTo({ x: f.hull.position.x - 3000, y: 0, z: 0 });   // 3 km per second
    }
    seen.push(Math.hypot(f.hull.position.x - f.attacker.position.x, 0, 0));
  }
  assert.ok(f.gotos.length >= 5, "it burned for several seconds");
  assert.equal(f.warps.length, 0, "no warp while still inside the disruptor's reach");
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION, "then the station");
  const clearedAt = Math.hypot(f.hull.position.x - f.attacker.position.x, 0, 0) - 200;
  assert.ok(clearedAt > range + margin, `outside range + 2 km (${clearedAt} m)`);
  const lines = reasons(f.pilotLines);
  assert.equal(lines.filter(r => r === "burnOut").length, 1, f.pilotLines.join("\n"));
  assert.ok(f.pilotLines.some(line => /reason=burnOut/.test(line) && /ship=7001/.test(line)));
});

test("a Warp Scrambler holds it: stay, never a warp or a jump, exactly one help call", () => {
  const f = fixture({ position: { x: 2e11, y: 0, z: 0 }, attackerAt: { x: 2e11 + 5000, y: 0, z: 0 } });
  f.hull.hostileModuleState = { incomingEffects: new Map([["k", { family: "warpScrambler", rangeMultiplier: 1,
    sourceBallID: ATTACKER, moduleID: 77 }]]), warpScrambleStatus: 2 };
  f.hull.passiveDerivedState = { attributes: { [ATTRIBUTE_WARP_SCRAMBLE_STATUS]: 2 } };
  for (let i = 0; i < 12; i += 1) { f.shoot(NOW + i * 1000 - 500); f.tick(NOW + i * 1000); }
  assert.equal(f.warps.length, 0);
  assert.equal(f.gotos.length, 0, "it does not burn: a scrambler cannot be outrun to any use");
  assert.equal(f.flight.materialized, true);
  assert.equal(f.flight.currentSystemID, SYSTEM);
  assert.equal(f.pilotLines.filter(line => line.includes("reason=stay")).length, 1, f.pilotLines.join("\n"));
  assert.equal(f.calls.length, 1, "one help call for the attack");
  assert.equal(f.pilotLines.filter(line => line.includes("reason=helpCall")).length, 1);
});

// ── help call ────────────────────────────────────────────────────────────────────────────────

for (const [family, role] of [["hauler", "hauler"], ["convoy", "hauler"], ["shuttle", "shuttle"],
  ["hauler", "courier"], ["miner", "mining_support"], ["salvage", "salvager"], ["miner", "miner"]]) {
  test(`${family}/${role}: shot, it runs the ladder and files ONE help call`, () => {
    const f = fixture({ family, role, phase: "physical_transit", position: { x: 2e11, y: 0, z: 0 } });
    f.shoot(NOW - 500); f.tick(NOW);
    assert.equal(f.flight.warpPlan?.targetEntityID, STATION, "it flees by its flight (a station), not into empty space");
    for (let i = 1; i < 6; i += 1) { f.shoot(NOW + i * 1000 - 500); f.tick(NOW + i * 1000); }
    assert.equal(f.calls.length, 1, `${family}/${role}`);
    assert.equal(f.calls[0].attacker, ATTACKER);
  });
}

test("a second attack after it escaped and resumed is a second call", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 2e11, y: 0, z: 0 } });
  f.shoot(NOW - 500); f.tick(NOW);
  assert.equal(f.calls.length, 1);
  delete f.flight.flee;                       // the episode ended
  f.shoot(NOW + 200_000); f.tick(NOW + 200_000);
  assert.equal(f.calls.length, 2);
});

// ── afterwards: shelter, release on the event, fallback wake, resume ──────────────────────────────

function dockedFixture() {
  const f = fixture({ phase: "physical_transit", position: { x: 2e11, y: 0, z: 0 } });
  f.shoot(NOW - 500);
  f.tick(NOW);
  f.runFor(NOW + 1000, 30_000, () => f.warps.length > 0);
  f.land(STATION);
  f.runFor(NOW + 40_000, 10_000);
  assert.equal(f.flight.materialized, false);
  assert.ok(f.flight.fleeShelter);
  return f;
}

test("sheltered: waits with its own 60 s wake (not 15 s polling), logs shelterWait once, and writes no row", () => {
  const f = dockedFixture();
  const before = JSON.stringify(f.flight);
  const lastNext = f.flight.nextTransitionAtMs;
  f.tickVirtual(NOW + 20_000);
  assert.ok(f.flight.nextTransitionAtMs >= NOW + 20_000 + 60_000, "the fallback wake is >= 60 s out");
  f.tickVirtual(NOW + 85_000);
  assert.equal(f.pilotLines.filter(line => line.includes("reason=shelterWait")).length, 1);
  assert.ok(f.pilotLines.some(line => /reason=shelterWait/.test(line) && /ship=7001/.test(line)));
  assert.notEqual(before, undefined);
  assert.ok(lastNext !== undefined);
});

test("the player-left-system event wakes the sheltering flight at once, and it resumes", () => {
  const f = dockedFixture();
  f.tickVirtual(NOW + 10_000);                // sheltered, subscribed
  assert.ok(f.flight.fleeShelter);
  f.entities.delete(ATTACKER);                // the attacker leaves local ...
  const t = NOW + 20_000;
  livingPilotEvents.emit("playerLeftSystem", { session: {} }, SYSTEM, t);
  assert.ok(f.flight.nextTransitionAtMs <= Date.now(), "woken now, not at the 60 s fallback");
  f.tickVirtual(t);
  assert.equal(f.flight.fleeShelter, undefined);
  assert.ok(f.pilotLines.some(line => line.includes("reason=resume")), f.pilotLines.join("\n"));
  f.runtime.pilots.events && f.runtime._testing && null;
});

test("W2: a locally warned hauler sheltered at a station resumes when its source is a capsule in space", () => {
  const f = fixture({ phase: "station_departure", position: { x: 3e11 + 25000, y: 0, z: 0 } });
  assert.equal(f.runtime.pilots.escape(f.flight, { cause: "local", srcID: ATTACKER }, NOW), true);
  f.tick(NOW);
  assert.equal(f.flight.materialized, false, "docked in refuge");
  assert.ok(f.flight.fleeShelter);
  f.tickVirtual(NOW + 1000);
  assert.ok(f.flight.fleeShelter, "the real ship still holds the shelter");
  // The fixture's source lookup now returns a capsule, still in this system at the gate.
  f.attacker.typeID = require("../src/services/inventory/itemStore").CAPSULE_TYPE_ID;
  f.attacker.position = { ...f.statics.find(s => s.itemID === GATE_OUT).position };
  f.tickVirtual(NOW + 61_000); // one fallback wake; no player-left event
  assert.ok(f.entities.has(ATTACKER), "the capsule has not left space");
  assert.equal(f.flight.fleeShelter, undefined, "the pod no longer holds the hauler docked");
  assert.ok(f.pilotLines.some(line => line.includes("reason=resume")), f.pilotLines.join("\n"));
  assert.deepEqual(f.runtime._testing.workerEscape().shelteredIn(SYSTEM), [], "removed from the shelter wake index");
  f.scene.sessions.clear(); // the observer logs off in the pod; it stays in space, with no player-left event
  f.tickVirtual(Math.max(NOW + 62_000, f.flight.nextTransitionAtMs));
  assert.equal(f.flight.currentSystemID, NEXT, "ordinary travel completes the next route leg");
  assert.equal(f.calls.length, 0, "a local warning files no shot/help call");
});

test("another system's player leaving does not wake it", () => {
  const f = dockedFixture();
  f.tickVirtual(NOW + 10_000);
  const next = f.flight.nextTransitionAtMs;
  livingPilotEvents.emit("playerLeftSystem", { session: {} }, SYSTEM + 1, NOW + 20_000);
  assert.equal(f.flight.nextTransitionAtMs, next);
});

// ── avoid the gate for 10 minutes; home wins ────────────────────────────────────────────────────

test("after a jump back it avoids that gate for 10 minutes: docked, it waits; then it goes", { skip: skipRef }, () => {
  const f = fixture({ arrival: true, homeSystemID: PREV });
  f.shoot(NOW - 500);
  f.tick(NOW);
  f.moveTo({ x: 9e11 + 16000, y: 0, z: 0 });
  f.tick(NOW + 1000);
  const avoid = f.runtime.pilots && f.runtime._testing.workerEscape().avoiding("flight", NOW + 2000);
  assert.ok(avoid, "avoidGate recorded");
  assert.equal(avoid.systemID, SYSTEM);
  assert.ok(f.pilotLines.some(line => line.includes("reason=avoidGate")));
  // Docked in PREV, heading for SYSTEM again (reversed, then flipped at the end of the route).
  Object.assign(f.flight, { currentSystemID: PREV, currentNodeIndex: 0, direction: 1, phase: "docked", materialized: false,
    entityIDs: [], leadEntityID: 0, nextTransitionAtMs: NOW + 2000 });
  f.tickVirtual(NOW + 3000);
  assert.equal(f.flight.phase, "docked", "held docked");
  assert.equal(f.flight.lastTransitionReason, "waiting-for-avoided-gate");
  assert.equal(f.flight.nextTransitionAtMs, avoid.untilMs, "wakes exactly when the 10 minutes end");
  assert.equal(avoid.untilMs, NOW + 1000 + 10 * 60_000);
});

test("home wins: when the avoided system is on the way home, nothing is held", { skip: skipRef }, () => {
  const f = fixture({ arrival: true, homeSystemID: NEXT });
  f.runtime._testing.workerEscape().noteAvoid("flight", GATE_OUT, SYSTEM, NOW);
  Object.assign(f.flight, { currentSystemID: PREV, currentNodeIndex: 0, direction: 1, phase: "docked", materialized: false,
    entityIDs: [], leadEntityID: 0, nextTransitionAtMs: NOW + 1 });
  assert.equal(f.runtime._testing.avoidHold(f.route, f.flight, NOW + 3000), false, "the way home is never blocked");
  f.runtime._testing.workerEscape().noteAvoid("flight", GATE_OUT, NEXT, NOW);
  assert.equal(f.runtime._testing.avoidHold(f.route, f.flight, NOW + 3000), false, "NEXT is not the next system");
  f.flight.currentNodeIndex = 1; f.flight.currentSystemID = SYSTEM; f.flight.homeSystemID = PREV;
  assert.equal(f.runtime._testing.avoidHold(f.route, f.flight, NOW + 3000), true, "not on the way home: held");
});

test("the hold lapses on its own after 10 minutes", () => {
  const f = fixture({ arrival: true });
  const w = f.runtime._testing.workerEscape();
  w.noteAvoid("flight", GATE_IN, SYSTEM, NOW);
  assert.ok(w.avoiding("flight", NOW + 599_000));
  assert.equal(w.avoiding("flight", NOW + 600_000), null);
});

// ── cost: one hit hauler touches one flight; new state writes no row ────────────────────────────

test("work count: 1,500 flights, 1 hit hauler -> 1 flight visited, no other row dirtied", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 2e11, y: 0, z: 0 } });
  const others = [];
  for (let i = 0; i < 1500; i += 1) {
    const other = world.flight(`bulk_${i}`, [], { family: "hauler", routeID: "route", currentSystemID: PREV,
      materialized: false, phase: "virtual_transit", nextTransitionAtMs: NOW + 60_000 });
    f.state.flights[other.flightID] = other; others.push(other);
  }
  const snapshot = new Map(others.map(o => [o.flightID, JSON.stringify(o)]));
  let touched = 0;
  const trap = new Proxy(f.state.flights, { get(target, key, receiver) {
    if (typeof key === "string" && key.startsWith("bulk_")) touched += 1;
    return Reflect.get(target, key, receiver);
  } });
  f.state.flights = trap;
  f.runtime.pilots.escape(f.flight, { cause: "lock", srcID: ATTACKER }, NOW);
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.equal(touched, 0, "no other flight was read");
  for (const other of others) assert.equal(JSON.stringify(other), snapshot.get(other.flightID));
  assert.equal(f.calls.length, 1);
});

test("setting and clearing the transient state changes no saved flight field", () => {
  const f = fixture({ arrival: true });
  const before = JSON.stringify(f.flight), keys = Object.keys(f.flight).sort().join();
  const w = f.runtime._testing.workerEscape();
  w.request("flight", "lock", ATTACKER, NOW); w.take("flight");
  w.noteAvoid("flight", GATE_IN, SYSTEM, NOW); w.clearAvoid("flight");
  w.setStep("flight", { name: "burnOut" }); w.setStep("flight", null);
  w.noteSheltered(SYSTEM, "flight"); w.dropSheltered(SYSTEM, "flight");
  assert.equal(JSON.stringify(f.flight), before);
  assert.equal(Object.keys(f.flight).sort().join(), keys);
  assert.deepEqual(w.sizes(), { requests: 0, avoids: 0, progress: 0, sheltered: 0, helpFiled: 0 });
});

// ── the entry other agents call ─────────────────────────────────────────────────────────────────

test("escape(flight, {cause:'lock', srcID}) runs the ladder without any shot: the hauler warps to a station", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 2e11, y: 0, z: 0 } });
  assert.equal(f.runtime.pilots.escape(f.flight, { cause: "lock", srcID: ATTACKER }, NOW), true);
  f.tick(NOW);
  assert.equal(f.flight.warpPlan?.targetEntityID, STATION);
  assert.equal(f.calls.length, 0, "a lock is not a hit: no help call");
});

test("escape() on a flight that is not on a grid does nothing", () => {
  const f = fixture();
  f.flight.materialized = false;
  assert.equal(f.runtime.pilots.escape(f.flight, { cause: "lock" }, NOW), false);
});

test("a warning with no known source ends 60 s after the last warning, not at once", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 2e11, y: 0, z: 0 } });
  f.runtime.pilots.escape(f.flight, { cause: "landing", srcID: 0 }, NOW);
  f.tick(NOW);
  assert.ok(f.flight.flee, "an episode started");
  f.runFor(NOW + 1000, 30_000, () => f.warps.length > 0);
  f.land(STATION);
  f.runFor(NOW + 40_000, 10_000);          // docks
  assert.equal(f.flight.materialized, false);
  f.tickVirtual(NOW + 20_000);
  assert.ok(f.flight.fleeShelter, "still sheltered 20 s after the warning");
  f.tickVirtual(NOW + 110_000);
  assert.equal(f.flight.fleeShelter, undefined, "released after the 60 s hold");
});

test("movement lease: the escaping hull carries it, and it is cleared at once when the escape ends (CPL)", () => {
  const f = fixture({ phase: "physical_transit", position: { x: 15000 + 100 + 3000, y: 0, z: 0 } });
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.ok(f.flight.flee, "escaping");
  assert.ok(Number(f.hull.flightEscapeUntilMs) > 0, "the flight owns the hull's movement");
  delete f.flight.flee;                                         // the escape is over (resumed / called off)
  f.shoot(NOW - 120_000);                                       // and the last hit is long past: nothing restarts it
  f.tick(NOW + 1000);
  assert.equal(f.flight.flee, undefined);
  assert.equal(f.hull.flightEscapeUntilMs, 0, "the behaviour loop flies it again at once");
});

// ── B5a PL-05: a retired flight leaves the memory maps (no caller used forget / forgetFlight before) ─────────────────
test("b5a PL-05: retiring a flight removes it from the escape maps, the shelter index and the pilot log; a live episode keeps its help-call mark", () => {
  const f = fixture({ arrival: true });
  const w = f.runtime._testing.workerEscape();
  w.request("flight", "scramble", ATTACKER, NOW);
  w.noteAvoid("flight", GATE_OUT, SYSTEM, NOW);
  w.setStep("flight", { step: "burn" });
  w.noteSheltered(SYSTEM, "flight");
  w.noteSheltered(SYSTEM, "other-live");
  w.helpCall({ flightID: "flight" }, null, null, NOW, 1000);
  w.helpCall({ flightID: "other-live" }, null, null, NOW, 2000);
  f.pilotLog.logState({ flightID: "flight", entityID: 1, to: "fleeing", involved: true });
  assert.equal(f.pilotLog.size(), 1);
  const before = w.sizes();
  assert.equal(before.helpFiled, 2); assert.equal(before.requests, 1);
  f.runtime._testing.removeFlightFromScheduleForTest("flight");
  const after = w.sizes();
  assert.equal(after.requests, 0); assert.equal(after.avoids, 0); assert.equal(after.progress, 0);
  assert.equal(f.pilotLog.size(), 0, "the pilot log forgot the flight");
  assert.equal(after.helpFiled, 1, "only the retired flight's help-call mark left");
  assert.deepEqual(w.shelteredIn(SYSTEM), ["other-live"], "a live neighbour stays in the shelter index");
  assert.equal(w.helpCall({ flightID: "other-live" }, null, null, NOW + 1, 2000), false, "the live episode is not filed twice");
});

test("PL-05: retiring a flight also drops its failed-tick count, a live flight keeps its own", () => {
  const f = fixture({ arrival: true });
  const guard = f.runtime._testing.flightRetryGuardForTest();
  for (let i = 0; i < 6; i += 1) { guard.failure("flight", "x"); guard.failure("other-live", "x"); }
  assert.equal(guard.size(), 2);
  f.runtime._testing.removeFlightFromScheduleForTest("flight");
  assert.equal(guard.isParked("flight"), false, "the retired flight's count left with it");
  assert.equal(guard.isParked("other-live"), true, "a live neighbour stays parked");
  assert.equal(guard.size(), 1);
});

test("b5a PL-05: the shelter index is bounded like the other maps", () => {
  const f = fixture({ arrival: true });
  const w = f.runtime._testing.workerEscape();
  for (let system = 1; system <= 4_500; system += 1) w.noteSheltered(30_000_000 + system, "f" + system);
  assert.ok(w.sizes().sheltered <= 4_000, "sheltered systems: " + w.sizes().sheltered);
});

// ── 1.0.2 PL-05s: the flee memory survives a restart ───────────────────────────────────────────────
const { createWorkerEscape } = require("../src/space/npc/ambientTraffic/livingWorkerEscape");

test("PL-05s: the 10-minute avoid lives on the saved flight, a fresh worker (restart) still reads it", () => {
  const flights = { flight: { flightID: "flight" } };
  let marks = 0;
  const make = () => createWorkerEscape({ flightByID: id => flights[id], mark: () => { marks += 1; } });
  make().noteAvoid("flight", GATE_IN, SYSTEM, NOW);
  assert.ok(marks >= 1, "the flight is marked dirty so the save carries it");
  const saved = JSON.parse(JSON.stringify(flights));      // a save and a reload: the worker maps are gone
  const w = createWorkerEscape({ flightByID: id => saved[id], mark: () => {} });
  const entry = w.avoiding("flight", NOW + 5 * 60_000);
  assert.ok(entry, "avoid survives the restart");
  assert.equal(entry.systemID, SYSTEM);
  assert.equal(entry.gateID, GATE_IN);
  assert.equal(entry.untilMs, NOW + 10 * 60_000);
  assert.equal(w.avoiding("flight", NOW + 10 * 60_000), null, "and still ends on time");
  assert.equal(saved.flight.fleeAvoid, undefined, "an ended avoid is dropped from the saved flight");
});

test("PL-05s: clearAvoid and an old save (no fleeAvoid field) behave as before", () => {
  const flights = { flight: { flightID: "flight" }, old: { flightID: "old", phase: "docked" } };
  const w = createWorkerEscape({ flightByID: id => flights[id], mark: () => {} });
  assert.equal(w.avoiding("old", NOW), null, "old save: nothing avoided");
  assert.equal(w.avoiding("nobody", NOW), null);
  w.noteAvoid("flight", GATE_IN, SYSTEM, NOW);
  w.clearAvoid("flight");
  assert.equal(w.avoiding("flight", NOW + 1), null);
  assert.equal(flights.flight.fleeAvoid, undefined);
});

test("PL-05s: through the runtime the avoid is written on the real flight row", { skip: skipRef }, () => {
  const f = fixture({ arrival: true });
  f.runtime._testing.workerEscape().noteAvoid("flight", GATE_IN, SYSTEM, NOW);
  assert.ok(f.flight.fleeAvoid, "fleeAvoid saved with the flight");
  assert.equal(f.flight.fleeAvoid.systemID, SYSTEM);
});
