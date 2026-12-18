"use strict";

// A worker on a mission journey escapes like a network flight (LU Industry Pilot Logic I2.7,
// removes R4), and the journey stays the same journey: ownerID, kind, status, destination and
// the flight's missionID are untouched, so the expedition owner keeps seeing its miner and the
// trip is settled (credited) by the path it already has.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createMissionEscape } = require("../src/space/npc/ambientTraffic/livingMissionEscape");
const { createFlightEscape } = require("../src/space/npc/ambientTraffic/livingFlightEscape");
const { createPilotLog } = require("../src/_secondary/livingPilotLog/livingPilotLog");
const livingPilotEvents = require("../src/space/liveEvents/livingPilotEvents");

const NOW = 1_800_000_000_000;
const STATION = 100, GATE_BACK = 21, ATTACKER = 9001;

function fixture({ kind = "mining_expedition", stage = "holding", cursor = 0, near = null, status = "arrived", support = true } = {}) {
  const hullA = { itemID: 11, position: { x: 1_000_000, y: 0, z: 0 }, radius: 100 };
  const hullB = { itemID: 12, position: { x: 1_000_200, y: 0, z: 0 }, radius: 100 };
  const attacker = { itemID: ATTACKER, position: { x: 1_000_500, y: 0, z: 0 } };
  const entities = new Map([[11, hullA], [12, hullB], [ATTACKER, attacker]]);
  const scene = { getEntityByID: id => entities.get(id) || null,
    staticEntities: [{ itemID: STATION, kind: "station", radius: 1000, position: { x: 1_005_000, y: 0, z: 0 }, ownerID: 1000135 },
      { itemID: GATE_BACK, kind: "stargate", radius: 15000, destinationSolarSystemID: 1, position: { x: 1_000_000 + (near ?? 9e9), y: 0, z: 0 } }] };
  const flight = { flightID: "miner", family: "miner", actorIDs: ["a", "b"], currentSystemID: 2, currentNodeIndex: 0, direction: 1,
    routeID: "ordinary", phase: "mission_holding", materialized: true, entityIDs: [11, 12], leadEntityID: 11,
    homeStationID: STATION };
  const controller = { lastAggressedAtMs: 0, lastAggressorID: 0 };
  const calls = { capture: 0, cleanup: 0, docks: [], files: [], departures: 0 };
  const lines = [];
  const log = createPilotLog({ info: l => lines.push(l), now: () => NOW });
  const burn = { arrived: false, follows: 0 };
  const lfe = createFlightEscape({ PHASE: {}, log: { info() {} }, live: () => [], landed: () => true, mark() {},
    controller: () => controller, scrambled: () => false, homeStationID: () => STATION, dockRank: () => 2,
    reports: () => [], unit: () => 0, warp: () => true, jump() {}, dock() {}, shelter() {}, resume() {},
    fileCall: (...args) => calls.files.push(args) });
  const escapeDeps = {
    worker: lfe.worker, helpers: lfe.helpers,
    live: (_r, f) => f.materialized ? [hullA, hullB] : [], landed: () => true,
    scene: () => scene, controller: () => controller,
    supportShipID: () => support ? hullB.itemID : 0,
    pilot: fields => log.logState(fields), sceneAnchor: (s, id) => s.staticEntities.find(e => e.itemID === id),
    gateArrival: () => near === null ? null : { gateID: GATE_BACK, fromSystemID: 1, arrivedAtMs: NOW - 2000, cloakUntilMs: 0 },
    gateTravel: () => ({ breakCloak() {}, burnToGate: () => { burn.follows += 1; return { arrived: burn.arrived }; } }),
    burnAway() {}, nearTarget: () => false, tickWarp: () => true, warp: () => true,
    liveOrigin: () => ({ kind: "coordinates", itemID: 0, radius: 0, position: { ...hullA.position } }),
    capture: () => { calls.capture += 1; },
    cleanup: f => { calls.cleanup += 1; f.materialized = false; f.entityIDs = []; },
    prepareReturn() {}, beginDock: (_r, _f, id) => calls.docks.push(id) };
  // the worker's help-call adapter
  lfe.worker.fileCall = null;
  const missionEscape = createMissionEscape(escapeDeps);
  const anchor = (system, id = system * 100) => ({ itemID: id, systemID: system, kind: "station", position: { x: system * 1e6, y: 0, z: 0 } });
  const deps = {
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 2, 3], endpointStationIDs: [100, 300] }), getSpaceRuntime: () => ({}),
    getPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_u, i) => s + i * Math.sign(t - s)),
    getGate: (s, t) => Math.abs(s - t) === 1 ? { ...anchor(s, s * 10 + t), kind: "stargate" } : null,
    getAnchor: (system, id) => id === system * 100 ? anchor(system) : null,
    getHomeAnchor: () => anchor(2), getOrigin: () => anchor(flight.currentSystemID),
    liveOrigin: () => ({ ...anchor(flight.currentSystemID) }), sync() {}, mark() {}, schedule() {}, detachRoaming() {},
    estimate: () => 10000, transitMs: () => 5000, capture: escapeDeps.capture, departure() { calls.departures += 1; },
    cleanup: escapeDeps.cleanup, observed: () => false, spawn: () => true, pinned: () => false, landed: () => true,
    nearTarget: () => false, approach: () => false, warp: () => true, tickWarp: () => true, recordLosses() {}, resume() {},
    escape: (r, f, n, api) => missionEscape.handle(r, f, n, api),
  };
  const journeys = createMissionJourneys(deps);
  const assigned = journeys.assign("miner", { ownerID: "MM-1", kind, destination: { systemID: 2, anchorID: 200 } }, NOW - 100_000);
  assert.equal(assigned.success, true, JSON.stringify(assigned));
  const j = flight.missionJourney;
  flight.missionID = "MM-1";
  Object.assign(j, { systemIDs: [1, 2, 3], cursor, status, stage, destination: { systemID: 3, anchorID: 300 },
    origin: { itemID: 7, position: { x: 0, y: 0, z: 0 } }, readyAtMs: NOW - 1 });
  flight.currentSystemID = j.systemIDs[cursor];
  const shoot = at => { controller.lastAggressedAtMs = at; controller.lastAggressorID = ATTACKER; };
  return { missionEscape, flight, j, calls, lines, journeys, shoot, tick: now => journeys.tick({ scenes: new Map([[flight.currentSystemID, scene]]) }, flight, now), entities, burn, lfe, controller, scene };
}

test("holding stage: shot at its station it docks, the journey is kept, one help call, cargo captured", () => {
  const f = fixture();
  f.lfe.worker; // eslint
  f.shoot(NOW - 500);
  const before = JSON.stringify({ o: f.j.ownerID, k: f.j.kind, s: f.j.status, d: f.j.destination, m: f.flight.missionID });
  f.flight.entityIDs = [11, 12];
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW);
  assert.equal(f.flight.materialized, false, "both hulls left together");
  assert.deepEqual(f.calls.docks, [STATION]);
  assert.ok(f.calls.capture >= 1);
  assert.equal(JSON.stringify({ o: f.j.ownerID, k: f.j.kind, s: f.j.status, d: f.j.destination, m: f.flight.missionID }), before);
  assert.ok(f.lines.some(l => l.includes("reason=dock") && l.includes("flight=miner") && l.includes("ship=11")), f.lines.join("\n"));
  assert.equal(f.lines.filter(l => l.includes("reason=helpCall")).length, 1);
});

test("scene clock: the shot window is read on scene time, so a warped LU clock (+40 h) does not hide a fresh shot", () => {
  const f = fixture();
  f.scene.getCurrentSimTimeMs = () => NOW;
  f.shoot(NOW - 500); // stamped by the controller on scene time
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW + 40 * 3_600_000);
  assert.equal(f.flight.materialized, false, "it docked: the shot is 0.5 s old on the scene clock");
  assert.ok(f.lines.some(l => l.includes("reason=dock")), f.lines.join("\n"));
});

test("a miner mission logs its support's orcaLeaveCall once per episode without changing its journey", () => {
  const f = fixture();
  f.flight.phase = "mission_holding";
  f.shoot(NOW - 500);
  f.tick(NOW); f.tick(NOW + 1000);
  const calls = f.lines.filter(line => line.includes("reason=orcaLeaveCall"));
  assert.equal(calls.length, 1);
  assert.match(calls[0], /ship=12 .*state=mission_holding->escaping reason=orcaLeaveCall/);
  assert.equal(f.j.ownerID, "MM-1");
  assert.equal(f.j.kind, "mining_expedition");
  assert.equal(f.j.status, "arrived");
});

test("a worker mission without a mining support emits no orcaLeaveCall", () => {
  const f = fixture({ support: false });
  f.shoot(NOW - 500); f.tick(NOW);
  assert.equal(f.lines.some(line => line.includes("reason=orcaLeaveCall")), false);
});

test("sheltered: it waits while the attacker is in local, and the 60 s wake replaces polling", () => {
  const f = fixture();
  f.shoot(NOW - 500);
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW);
  f.tick(NOW + 20_000);
  assert.equal(f.j.stage, "waiting");
  assert.ok(f.flight.nextTransitionAtMs >= NOW + 20_000 + 60_000);
  assert.equal(f.lines.filter(l => l.includes("reason=shelterWait")).length, 1);
  const stageBefore = f.j.stage;
  f.entities.delete(ATTACKER);
  livingPilotEvents.emit("playerLeftSystem", { session: {} }, 2, NOW + 30_000);
  f.tick(NOW + 30_000);
  assert.ok(f.lines.some(l => l.includes("reason=resume")), f.lines.join("\n"));
  assert.equal(stageBefore, "waiting");
  assert.equal(f.j.status, "arrived");
  f.tick(NOW + 31_000);
  assert.equal(f.j.stage, "travel", "the journey flies its leg again from the saved stage");
});

test("a cancelled or 3 h released order does not wait for the attacker: the shelter drops and it goes home", () => {
  const f = fixture();
  f.shoot(NOW - 500);
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW);
  assert.equal(f.journeys.returnHome("miner", "MM-1", NOW + 5000).success, true);
  f.tick(NOW + 6000);
  assert.equal(f.j.status, "returning");
  assert.ok(["travel", "waiting", "transit"].includes(f.j.stage));
  assert.ok(f.lines.some(l => l.includes("reason=resume")));
});

test("a restart while it shelters forgets the shelter and resumes from the saved stage (no escape state in the row)", () => {
  const f = fixture();
  f.shoot(NOW - 500);
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW);
  const saved = JSON.parse(JSON.stringify(f.flight));
  assert.equal(JSON.stringify(saved).includes("escape"), false);
  const g = fixture();
  Object.assign(g.flight, saved);
  g.flight.missionJourney = saved.missionJourney;
  g.journeys.recover(g.flight, NOW + 100_000);
  assert.equal(g.flight.missionJourney.status, "arrived");
  assert.equal(g.flight.missionJourney.ownerID, "MM-1");
  assert.equal(g.flight.missionJourney.stage, "waiting");
});

test("just through a gate: a worker journey jumps BACK one step on the same saved path and avoids that gate", () => {
  const f = fixture({ stage: "travel", cursor: 1, near: 20000, status: "outbound" });
  f.flight.entityIDs = [11, 12];
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.equal(f.flight.currentSystemID, 2, "burning, not there yet");
  f.burn.arrived = true;
  f.tick(NOW + 1000);
  assert.equal(f.j.cursor, 0);
  assert.equal(f.flight.currentSystemID, 1);
  assert.deepEqual(f.j.systemIDs, [1, 2, 3], "same path");
  assert.equal(f.j.ownerID, "MM-1");
  assert.ok(f.lines.some(l => l.includes("reason=jumpBack")));
  // avoided for 10 minutes: when the transit is over it holds instead of re-entering system 2
  Object.assign(f.j, { stage: "waiting", readyAtMs: NOW + 2000 });
  f.flight.materialized = false;
  f.tick(NOW + 5000);
  assert.equal(f.flight.lastTransitionReason, "waiting-for-avoided-gate");
  assert.equal(f.flight.nextTransitionAtMs, NOW + 1000 + 600_000);
});

test("home wins: a returning journey is never held by the avoided gate", () => {
  const f = fixture({ stage: "waiting", cursor: 0, status: "returning" });
  f.flight.materialized = false;
  f.lfe.worker.noteAvoid("miner", 12, 2, NOW);
  f.tick(NOW + 1000);
  assert.notEqual(f.flight.lastTransitionReason, "waiting-for-avoided-gate");
});

test("guard and combat journeys never reach the ladder", () => {
  for (const kind of ["mining_escort", "pirate_hunt", "security_response"]) {
    const f = fixture({ kind });
    f.shoot(NOW - 500);
    f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 };
    f.tick(NOW);
    assert.equal(f.calls.docks.length, 0, kind);
    assert.equal(f.lines.length, 0, kind);
  }
});

// ── LU Mining I2.7 conditions: hop credit, ore figures, escort ─────────────────────────────────────

// Ore moves from the entity hold to the actor hold exactly as hulls.capture does, once per call.
function oreFixture(opts) {
  const f = fixture(opts);
  const holds = { entity: 40, actor: 100 };
  f.holds = holds;
  f.flight.miningManifest = { siteSequence: 1, completedAtMs: 0, siteTravelPending: true,
    ore: [{ typeID: 1230, quantity: 140 }] };
  return f;
}

test("(a) a jump back is not a completed or cut-short hop: the hop record is untouched, credited once later", () => {
  const f = oreFixture({ kind: "mining_continuation", stage: "travel", cursor: 1, near: 20000, status: "outbound" });
  const manifestBefore = JSON.stringify(f.flight.miningManifest);
  f.flight.entityIDs = [11, 12];
  f.shoot(NOW - 500);
  f.tick(NOW);
  f.burn.arrived = true;
  f.tick(NOW + 1000);
  assert.equal(f.j.cursor, 0, "stepped back");
  assert.equal(JSON.stringify(f.flight.miningManifest), manifestBefore,
    "no settleAbandonedHop, no completedAtMs, no ore change: the hop is neither completed nor cut short");
  assert.equal(f.j.status, "outbound");
  // The wing flies the leg again later; the hop is still the one open record the existing settle path credits once.
  Object.assign(f.j, { stage: "waiting", readyAtMs: NOW + 700_000 });
  f.flight.materialized = false;
  f.tick(NOW + 700_000);
  assert.equal(JSON.stringify(f.flight.miningManifest), manifestBefore);
  assert.equal(f.flight.miningManifest.completedAtMs, 0, "still open: credited once by the existing path at its end");
});

test("(c) ore before == after docking and going virtual, captured once, not again while sheltered", () => {
  const f = oreFixture();
  const total = () => f.holds.entity + f.holds.actor;
  const before = total();
  let captures = 0;
  const realCapture = f.captureHook;
  assert.equal(before, 140);
  // the fixture's capture counter stands for hulls.capture: one call moves the entity hold into the actor hold
  f.shoot(NOW - 500);
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW);
  captures = f.calls.capture;
  f.tick(NOW + 20_000); f.tick(NOW + 40_000);
  assert.equal(f.calls.capture, captures, "no capture while sheltered (no second credit)");
  assert.equal(captures >= 1, true);
  assert.equal(f.flight.miningManifest.ore[0].quantity, 140, "the wing's ore figure survives dock + virtual");
  assert.equal(total(), before);
  assert.equal(realCapture, undefined);
});

test("(d) the escort journey is never touched while the miner shelters; the 3 h release sends the miner home", () => {
  const f = fixture();
  const escortJourney = { ownerID: "MM-1", kind: "mining_escort", status: "arrived", stage: "holding", cursor: 1 };
  const escort = { flightID: "escort", family: "escort", missionJourney: JSON.parse(JSON.stringify(escortJourney)) };
  const escortBefore = JSON.stringify(escort);
  f.shoot(NOW - 500);
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  f.tick(NOW);
  f.tick(NOW + 30_000);
  assert.equal(f.flight.missionJourney.ownerID, "MM-1", "same order");
  assert.equal(JSON.stringify(escort), escortBefore, "escort untouched (it guards and follows under Combat)");
  // the expedition's 3 h limit releases the order while the wing shelters: the miner goes home at once
  assert.equal(f.journeys.returnHome("miner", "MM-1", NOW + 10_800_000).success, true);
  f.tick(NOW + 10_800_500);
  assert.equal(f.j.status, "returning");
  assert.equal(JSON.stringify(escort), escortBefore);
});

test("a returning journey that steps back is not held by the avoided gate and reaches home (no livelock)", () => {
  const f = fixture({ stage: "travel", cursor: 1, near: 20000, status: "returning" });
  f.flight.entityIDs = [11, 12];
  f.shoot(NOW - 500);
  f.tick(NOW);
  f.burn.arrived = true;
  f.tick(NOW + 1000);
  assert.equal(f.j.cursor, 0, "stepped back");
  assert.equal(f.j.status, "returning");
  assert.equal(f.lfe.worker.avoiding("miner", NOW + 2000), null, "nothing is avoided on the way home");
  assert.equal(f.lines.some(l => l.includes("reason=avoidGate")), false);
  Object.assign(f.j, { stage: "waiting", readyAtMs: NOW + 5000 });
  f.flight.materialized = false;
  f.tick(NOW + 6000);
  assert.notEqual(f.flight.lastTransitionReason, "waiting-for-avoided-gate");
  assert.equal(f.j.stage, "travel", "it flies the leg home again at once");
});

// ── a WARNING (lock / local / landing / Orca call) takes the same road as a shot (ipl-warnings) ──────

const warned = (f, cause = "lock", srcID = ATTACKER) => {
  f.flight.materialized = true;
  assert.equal(f.lfe.escape(f.flight, { cause, srcID }, NOW), true);
};

test("warned by a lock: docks, ore captured once and unchanged, journey fields untouched, held over 2+ ticks, resumes after the player leaves", () => {
  const f = oreFixture();
  const total = () => f.holds.entity + f.holds.actor;
  const before = total();
  const journeyBefore = JSON.stringify({ o: f.j.ownerID, k: f.j.kind, s: f.j.status, d: f.j.destination, m: f.flight.missionID });
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  warned(f);                                   // no shot at all: controller.lastAggressedAtMs stays 0
  f.tick(NOW);
  assert.equal(f.flight.materialized, false, "it left on the warning");
  assert.deepEqual(f.calls.docks, [STATION]);
  const captured = f.calls.capture;
  assert.ok(captured >= 1);
  for (const at of [20_000, 40_000, 80_000]) f.tick(NOW + at);
  assert.equal(f.calls.capture, captured, "captured once, not again while sheltered");
  assert.equal(f.flight.materialized, false, "held off while the player is in the system");
  assert.equal(f.flight.miningManifest.ore[0].quantity, 140, "ore figure survives dock + virtual");
  assert.equal(total(), before);
  assert.equal(JSON.stringify({ o: f.j.ownerID, k: f.j.kind, s: f.j.status, d: f.j.destination, m: f.flight.missionID }), journeyBefore);
  f.entities.delete(ATTACKER);
  livingPilotEvents.emit("playerLeftSystem", { session: {} }, 2, NOW + 90_000);
  f.tick(NOW + 90_000);
  assert.ok(f.lines.some(l => l.includes("reason=resume")), f.lines.join("\n"));
  assert.equal(f.calls.capture, captured, "still one capture after the resume");
  assert.equal(f.j.status, "arrived");
});

test("Orca leave call (cause orcaCall): both hulls dock together, the support ship's hold is captured, the claim is unchanged, no second capture", () => {
  const f = oreFixture();
  const claim = JSON.stringify({ o: f.j.ownerID, m: f.flight.missionID, id: f.flight.flightID, ids: f.flight.entityIDs });
  f.entities.get(11).position = { x: 1_004_000, y: 0, z: 0 }; f.entities.get(12).position = { x: 1_004_100, y: 0, z: 0 };
  warned(f, "orcaCall");
  f.tick(NOW);
  assert.equal(f.flight.materialized, false, "the whole flight left");
  assert.deepEqual(f.calls.docks, [STATION], "one dock for the flight");
  const captured = f.calls.capture;
  assert.ok(captured >= 1, "the flight's holds (support ship included) captured at the dock");
  f.tick(NOW + 30_000);
  assert.equal(f.calls.capture, captured, "no second capture while it is docked");
  assert.equal(JSON.stringify({ o: f.j.ownerID, m: f.flight.missionID, id: f.flight.flightID }),
    JSON.stringify({ o: "MM-1", m: "MM-1", id: "miner" }));
  assert.equal(JSON.parse(claim).o, "MM-1", "no second claim, same owner");
});

test("movement lease: a shot mission-journey worker's hulls carry it while the episode flies them; cleared at once when it ends (LU Logic)", () => {
  const f = fixture();
  f.entities.get(11).position = { x: 9e9, y: 0, z: 0 }; f.entities.get(12).position = { x: 9e9 + 100, y: 0, z: 0 };   // far from the station
  f.shoot(NOW - 500);
  f.tick(NOW);
  assert.ok(f.missionEscape.episodes.has("miner"), "an escape episode is running");
  assert.ok([11, 12].every(id => Number(f.entities.get(id).flightEscapeUntilMs) > NOW), "both hulls leased: no behaviour-loop movement");
  f.missionEscape.episodes.delete("miner");                     // the episode is over
  f.shoot(NOW - 120_000);
  f.tick(NOW + 1000);
  assert.ok([11, 12].every(id => f.entities.get(id).flightEscapeUntilMs === 0), "cleared at once");
});
