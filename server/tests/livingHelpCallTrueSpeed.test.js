"use strict";
// b26 help-call true speed (SPEC-b23-A6-help-call-true-speed, owner 15 Nov: wanted for 1.0). One switch, OFF in code:
//   livingHelpCallTrueSpeedEnabled  C1 a help-call wing flies at the clock's real speed in a system with no player too (no x3);
//                                   C2 its pick ETA is the runtime's real-clock trip estimate over the route it will fly;
//                                   C3 a raid response's Local 'Response ETA' is the same estimate (world file
//                                      livingHelpCallTrueSpeedWorld.test.js).
// C4 (late-wing rule) is NOT built: owner answer 10 Nov, orchestrator ruling 15 Nov.
// Switch OFF = today, row for row (the OFF controls below). RED-first: the ON rows fail on the b25 code (x3 always,
// flat pick ETA).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createCallEngine } = require("../src/_secondary/livingCombatPilots/callEngine");
const { createGuardIndex } = require("../src/_secondary/livingCombatPilots/guardIndex");

const MIN = 60_000;
const schema = key => require("../src/config/schema").find(entry => entry.key === key);

test("switch: the key exists in the schema, boolean, ON by default (owner 16 Nov); no late-wing key", () => {
  assert.equal(schema("livingHelpCallLateWingEnabled"), undefined);
  for (const key of ["livingHelpCallTrueSpeedEnabled"]) {
    const entry = schema(key);
    assert.ok(entry, key);
    assert.equal(entry.defaultValue, true, `${key} ships ON`);
    assert.equal(entry.envType, "boolean");
  }
});

// ── C1: the mover (livingMissionJourney) ─────────────────────────────────────────────────────────────────────────────
// A line of systems 1-2-3-4 with a station in each (copied from livingCapsuleerGroupResume.test.js). Leg 30 s, transit 9 s.
const LEG = 30_000, TRANSIT = 9_000;
function journeyFixture({ trueSpeed, observed = false, ownerID = "protection:call:ab12cd:call-7" } = {}) {
  const flight = { flightID: "f", actorIDs: ["p0"], routeID: "r", currentSystemID: 1, currentNodeIndex: 0, direction: 1,
    homeSystemID: 1, homeStationID: 100, family: "police", phase: "virtual_transit", entityIDs: [], nextTransitionAtMs: 0 };
  const state = { flights: { f: flight } };
  const anchor = (s, id = s * 100) => ({ itemID: id, stationID: id, systemID: s, kind: "station", position: { x: s * 1e6, y: 0, z: 0 } });
  const ports = {
    getFlight: id => state.flights[id], getRoute: () => ({ systemIDs: [1, 2, 3, 4] }), getSpaceRuntime: () => ({}),
    getPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + i * Math.sign(t - s)),
    getGate: (s, t) => Math.abs(s - t) === 1 ? { ...anchor(s, s * 10 + t), kind: "stargate" } : null,
    getAnchor: (s, id) => Number(id) === s * 100 ? anchor(s) : null,
    getHomeAnchor: () => anchor(1), getOrigin: f => anchor(f.currentSystemID), liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, capture() {}, resume() {}, recordLosses() {},
    estimate: () => LEG, transitMs: () => TRANSIT, cleanup: f => { f.materialized = false; f.entityIDs = []; },
    observed: () => observed, spawn: () => false, pinned: () => false, landed: () => true,
    nearTarget: () => false, approach: () => false, warp: () => false, tickWarp: () => false,
    ...(trueSpeed === undefined ? {} : { callTrueSpeed: () => trueSpeed }),
  };
  const journeys = createMissionJourneys(ports);
  const assigned = journeys.assign("f", { ownerID, kind: "security_response", destination: { systemID: 4, anchorID: 400 } }, 0);
  assert.equal(assigned.success, true, assigned.errorMsg);
  return { flight, journeys,
    // the arrival time of the unobserved trip, ticking on the flight's own transitions
    arrive() {
      for (let i = 0; i < 100 && flight.missionJourney.status !== "arrived"; i++) {
        journeys.tick({}, flight, Math.max(0, Number(flight.nextTransitionAtMs) || 0));
      }
      assert.equal(flight.missionJourney.status, "arrived");
      return flight.missionJourney.arrivedAtMs;
    } };
}
// 3 jumps: 4 legs + 3 transits on the clock.
const REAL_TRIP = 4 * LEG + 3 * TRANSIT;

test("C1 R1 RED-FIRST: switch ON, a help-call wing crossing empty systems arrives at the real clock, not a third of it", () => {
  const f = journeyFixture({ trueSpeed: true });
  assert.equal(f.journeys.timing(f.flight).etaMs, REAL_TRIP, "timing() reads the real clock");
  const at = f.arrive();
  assert.ok(Math.abs(at - REAL_TRIP) <= 0.05 * REAL_TRIP, `arrived=${at} real=${REAL_TRIP}`);
  assert.ok(at >= REAL_TRIP, "never earlier than its ships could fly");
});

for (const [label, trueSpeed] of [["switch OFF", false], ["no switch port (hand-built ports)", undefined]]) {
  test(`C1 control (${label}): today's x3 for a help-call wing in empty systems, unchanged`, () => {
    const f = journeyFixture({ trueSpeed });
    assert.equal(f.journeys.timing(f.flight).etaMs, REAL_TRIP / 3);
    const at = f.arrive();
    assert.ok(Math.abs(at - REAL_TRIP / 3) <= 0.05 * REAL_TRIP / 3, `arrived=${at} expected ${REAL_TRIP / 3}`);
  });
}

test("C1 R2 control: in a system with a player the call wing's clock is real with the switch on or off", () => {
  for (const trueSpeed of [true, false]) {
    const f = journeyFixture({ trueSpeed, observed: true });
    assert.equal(f.journeys.timing(f.flight).etaMs, REAL_TRIP, `trueSpeed=${trueSpeed}`);
  }
});

test("C1 R6 control: a journey that is not a help call (raid response, encounter owner) is real speed either way", () => {
  for (const trueSpeed of [true, false]) {
    const f = journeyFixture({ trueSpeed, ownerID: "encounter-443" });
    assert.equal(f.journeys.timing(f.flight).etaMs, REAL_TRIP, `trueSpeed=${trueSpeed}`);
  }
});

// ── C2: the pick ETA (callEngine.arrivalAt) ──────────────────────────────────────────────────────────────────────────
// Reduced copy of livingCallNearWings.test.js engineFixture: the real protection reserve() behind the engine's near filter.
const GUARD_CORP = 1000127, CLIENT_CORP = 1000141, PLAYER = 990001;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;
const CLS = { frig: { rank: 0, effective: 0 } };
const LINE = id => [id - 1, id + 1].filter(n => n >= 1 && n <= 12);
const AREA = Array.from({ length: 12 }, (_, i) => i + 1);
function engineFixture(wings, { trueSpeed, estimatePath, transitMs = 18_000, crossingMs = 25_000 } = {}) {
  const f = { clock: 5_000_000, lines: [], estimates: [] };
  const territory = corp => ({ corporationID: corp, pirateTerritory: { claimedSystemIDs: AREA },
    bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: AREA }] });
  const state = { flights: {}, corporateTerritories: { corporations: [territory(GUARD_CORP), territory(CLIENT_CORP)] } };
  const journeys = {
    pathTo: (a, b, fl) => a === b ? [a] : Array.from({ length: (fl?.jumps ?? Math.abs(a - b)) + 1 }, (_, i) => i ? b : a),
    assign(id, spec) {
      const fl = state.flights[id];
      if (fl.missionJourney) return { success: false };
      fl.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert: () => ({ success: true }), returnHome: () => ({ success: true }),
  };
  function add(id, family, role, corp, system, extra = {}) {
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, homeFactionID: factionOf(corp), operationalBaseStationID: corp * 10, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      phase: family === "police" ? "virtual_transit" : "physical_transit", ...extra });
  }
  const d = { state: () => state, actors: fl => fl.actors, mark() {}, power: fl => fl.force,
    hullClass: fl => fl.hullClass || null, available: () => true, system: () => ({ security: -0.3, factionID: 1 }), journeys,
    freightRisk: () => null, hasFreightWork: fl => Boolean(fl.freightJobID), routeSystems: () => AREA,
    destination: fl => ({ systemID: fl.currentSystemID, anchorID: 1777 }), attackersPresent: (s, ids) => ids,
    engageAttackers() {}, meets: () => [], callOwnerIDs: () => [] };
  const p = createProtection(d);
  for (const [id, w] of Object.entries(wings)) {
    add(id, "police", "police", GUARD_CORP, w.system, { force: w.power ?? 0.5, hullClass: CLS.frig, jumps: w.jumps, real: w.real,
      nextTransitionAtMs: f.clock + (w.next ?? 30_000) });
  }
  add("victim", "hauler", "hauler", CLIENT_CORP, 1, { freightJobID: "cargo" });
  const index = createGuardIndex();
  index.bind(state.flights);
  const engine = createCallEngine({ state: d.state, journeys, protection: p, combat: { attackersPresent: () => [], clear() {}, engageAttackers() {} },
    itemType: () => ({ mass: 4e6 }), hullClass: () => CLS.frig, highestClass: list => list.filter(Boolean)[0] || null,
    live: () => [], scene: () => null, entity: () => null, guardsOf: id => index.forFaction(id), fleetOf: () => 0,
    flightsInSystem: () => [], neighbors: LINE, staticAnchors: () => [], now: () => f.clock, log: { info: line => f.lines.push(line) },
    sessions: { findSessionByCharacterID: () => null }, securityBands: { isLawfulSpace: () => false },
    weaponsTimer: { weaponsTimerUntil: () => 0 }, transitMs: () => transitMs, crossingMs: () => crossingMs,
    ...(trueSpeed === undefined ? {} : { trueSpeed: () => trueSpeed }),
    ...(estimatePath === undefined ? {} : { estimatePath: (...args) => { f.estimates.push(args); return estimatePath(...args); } }) });
  Object.assign(f, { state, engine, manager: engine.manager });
  f.shoot = () => {
    engine.ops.anchorNear = () => 1777;
    return f.manager.report({ factionID: factionOf(CLIENT_CORP), victimFlightID: "victim", victimRole: "hauler",
      attackerCharacterID: PLAYER, attackerShipTypeID: 587, systemID: 1, attackerEntityID: 5001 });
  };
  f.picked = () => [...(f.manager.list()[0]?.wings.keys() || [])].sort();
  return f;
}
// The runtime's helper, faked: the start delay handed in + the wing's own real trip (w.real).
const realHelper = (flight, route, destination, at, delayMs) => delayMs + flight.real;

test("C2 R3 RED-FIRST: switch ON, the pick ETA = start delay + the real-clock estimate over the route the divert flies", () => {
  const f = engineFixture({ near: { system: 3, jumps: 2, real: 7 * MIN, next: 40_000 } }, { trueSpeed: true, estimatePath: realHelper });
  const at = f.clock;
  f.shoot();
  const wing = f.manager.list()[0].wings.get("near");
  assert.ok(wing, "the wing is picked");
  assert.equal(wing.etaAtMs, at + 40_000 + 7 * MIN, "not the flat 2 x 18 s + 3 x 25 s");
  const [flight, route, destination, when, delay] = f.estimates.find(args => args[0].flightID === "near");
  assert.equal(flight.flightID, "near");
  assert.deepEqual(route, [3, 1, 1], "the same route journeys.pathTo gives the divert (the fake repeats the target)");
  assert.deepEqual(destination, { systemID: 1, anchorID: 1777 }, "to the call's destination anchor");
  assert.equal(when, at);
  assert.equal(delay, 40_000);
});

test("C2 R3b: switch ON, the 15 min bound reads the real ETA (a short flat ETA with a long real trip is not near, and back)", () => {
  // flat: slowReal 2 jumps = 111 s (+30 s start); real 16 min -> far. fastReal 5 jumps flat with a 3 min transit = 21 min; real 4 min -> near.
  const f = engineFixture({ slowReal: { system: 3, jumps: 2, real: 16 * MIN }, fastReal: { system: 6, jumps: 5, real: 4 * MIN } },
    { trueSpeed: true, estimatePath: realHelper, transitMs: 3 * MIN });
  f.shoot();
  assert.deepEqual(f.picked(), ["fastReal"]);
});

test("C2 control: switch OFF (helper handed in), the pick ETA is today's flat clock and the helper is never called", () => {
  const f = engineFixture({ near: { system: 3, jumps: 2, real: 7 * MIN, next: 40_000 } }, { trueSpeed: false, estimatePath: realHelper });
  const at = f.clock;
  f.shoot();
  assert.equal(f.manager.list()[0].wings.get("near").etaAtMs, at + 2 * 18_000 + 3 * 25_000 + 40_000);
  assert.equal(f.estimates.length, 0, "no new work with the switch off");
});

test("C2: switch ON, a trip the runtime cannot price (Infinity, or no helper) is far, never picked on a guess", () => {
  const inf = engineFixture({ near: { system: 3, jumps: 2 } }, { trueSpeed: true, estimatePath: () => Infinity });
  inf.shoot();
  assert.deepEqual(inf.picked(), []);
  const none = engineFixture({ near: { system: 3, jumps: 2 } }, { trueSpeed: true });
  none.shoot();
  assert.deepEqual(none.picked(), []);
});

test("C2 cost: switch ON, real estimates per wave <= 16 (the existing route-search bound), event-only", () => {
  const wings = {};
  for (let i = 0; i < 40; i++) wings[`n${i}`] = { system: 2 + (i % 4), jumps: 1 + (i % 4), real: 3 * MIN, power: 0.01 };
  const f = engineFixture(wings, { trueSpeed: true, estimatePath: realHelper });
  f.shoot();
  assert.ok(f.estimates.length <= 16, `estimates in wave 0: ${f.estimates.length}`);
  const before = f.estimates.length;
  for (let t = 0; t < 10; t++) { f.clock += 1000; f.manager.tick(f.clock); }
  assert.equal(f.estimates.length, before, "the call's tick never prices a trip");
});

// ── wiring: the runtime hands the switch to the mover and to the call engine (pattern of livingConflictDraftWiring.test.js) ──
test.after(async () => {
  const result = await require("../src/gameStore").shutdown("help-call-true-speed-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});
for (const [label, setting, expected] of [["unset", undefined, false], ["off", false, false], ["on", true, true],
  ["shipped default", schema("livingHelpCallTrueSpeedEnabled").defaultValue, true]]) {
  test(`wiring: the mover and the call engine read livingHelpCallTrueSpeedEnabled (${label} -> ${expected})`, t => {
    const protectionRuntime = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
    const original = protectionRuntime.createProtectionRuntime;
    let ports = null;
    t.mock.method(protectionRuntime, "createProtectionRuntime", d => { ports = d; return original(d); });
    const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
    const config = { livingConflictEnabled: true, ...(setting === undefined ? {} : { livingHelpCallTrueSpeedEnabled: setting }) };
    const runtime = createLivingUniverseRuntime({ config });
    assert.equal(ports.callTrueSpeed(), expected, "call engine (pick ETA)");
    assert.equal(typeof ports.estimatePath, "function", "the shared real-clock helper is handed in");
    assert.equal(runtime.createExternalTravelPorts({ getState: () => ({}) }).callTrueSpeed(), expected, "mover ports");
  });
}
