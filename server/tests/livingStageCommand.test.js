"use strict";
// /population stage: the command side of the Gridcheck staging (options parsed, ship moved, reply).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const spaceRuntime = require("../src/space/runtime");
// The runtime facade's members are non-configurable getters: the command module gets a thin
// object over it whose stageFlightsForPresence is the test's.
const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const realRuntime = require(runtimePath);
let stageStub = () => [];
const fakeRuntime = Object.create(realRuntime, {
  stageFlightsForPresence: { value: (...args) => stageStub(...args) },
});
require.cache[runtimePath].exports = fakeRuntime;
const { handleLivingUniverseCommand } = require("../src/services/chat/commands/livingUniverse");
require.cache[runtimePath].exports = realRuntime;

function setup(t, staged) {
  const gates = [
    { itemID: 7001, kind: "stargate", position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } },
    { itemID: 7002, kind: "stargate", radius: 1000, position: { x: 900_000, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 } },
  ];
  const ship = { position: { x: 5, y: 0, z: 0 } };
  const scene = { staticEntities: gates, getShipEntityForSession: () => ship };
  const calls = { stage: [], teleport: [] };
  // spaceRuntime's methods may be inherited: define an own property, then restore or delete it.
  const stub = (target, name, value) => {
    const original = Object.getOwnPropertyDescriptor(target, name);
    Object.defineProperty(target, name, { value, configurable: true, writable: true, enumerable: true });
    t.after(() => (original ? Object.defineProperty(target, name, original) : delete target[name]));
  };
  stub(spaceRuntime, "getSceneForSession", () => scene);
  stub(spaceRuntime, "teleportSessionShipToPoint", (session, point, options) => {
    calls.teleport.push({ point, options });
    return { success: true };
  });
  stageStub = (...args) => {
    calls.stage.push(args);
    return staged(args);
  };
  const reply = (text) => handleLivingUniverseCommand({ solarsystemid2: 30000001 }, text,
    { sendSystemMessage() {}, sendChatMessage() {} }, { emitChatFeedback: false });
  return { calls, reply };
}

function result(flightIDs, extra = {}) {
  const out = [...flightIDs];
  for (const [key, value] of Object.entries({ rejected: {}, launchedFromDock: [], ...extra })) {
    Object.defineProperty(out, key, { value, enumerable: false });
  }
  return out;
}

test("gate ... busiest asks for the busiest gate and moves the ship beside the gate it names", (t) => {
  const { calls, reply } = setup(t, () => result(["f1", "f2"], { gateID: 7002 }));
  const answer = reply("stage gate 2 20 busiest");
  assert.equal(calls.stage.length, 1);
  const [, systemID, count, , , park, options] = calls.stage[0];
  assert.equal(systemID, 30000001, "the caller's own system");
  assert.equal(count, 2);
  assert.equal(park, true);
  assert.deepEqual(options, { busiestGate: true, parkSeconds: 20 });
  assert.deepEqual(calls.teleport.length, 1);
  assert.deepEqual(calls.teleport[0].point, { x: 902_500, y: 0, z: 0 });
  assert.deepEqual(calls.teleport[0].options.direction, { x: -1, y: 0, z: 0 }, "never undefined: static gates have no direction");
  assert.match(JSON.stringify(answer), /busiest gate 7002/);
});

test("busiest in any position after the count is accepted; no flights staged leaves the ship where it is", (t) => {
  const { calls, reply } = setup(t, () => result([], { gateID: 0 }));
  reply("stage gate 1 busiest");
  assert.deepEqual(calls.stage[0][6], { busiestGate: true, parkSeconds: 120 });
  assert.equal(calls.teleport.length, 0);
});

test("a plain gate stage stays at the gate beside the caller and never moves the ship", (t) => {
  const { calls, reply } = setup(t, () => result(["f1"]));
  reply("stage gate 1 20");
  assert.deepEqual(calls.stage[0][6], { gateID: 7001, parkSeconds: 20 });
  assert.equal(calls.teleport.length, 0);
});

test("crossing <n>s leaves n seconds of the crossing; a percent still works", (t) => {
  const crossings = [{ flightID: "f1", durationMs: 80_000, remainingMs: 75_000 }];
  const { calls, reply } = setup(t, () => result(["f1"], { crossings }));
  const answer = reply("stage crossing 1 75s");
  assert.deepEqual(calls.stage[0][6], { remainingSeconds: 75 });
  assert.match(JSON.stringify(answer), /80\/75/);
  reply("stage crossing 1 60");
  assert.equal(calls.stage[1][3], 60);
  assert.deepEqual(calls.stage[1][6], {});
});

test("fewer flights than asked is a failed reply that names the gates the flights leave by", (t) => {
  const { reply } = setup(t, () => result(["f1"], { rejected: { "other-outgoing-gate": 3 }, gateCounts: { 7002: 3, 7001: 1 } }));
  const answer = reply("stage gate 2 20");
  assert.equal(answer.success, false, "1 of 2 staged: the scenario's setup must fail");
  assert.match(answer.message, /Staged 1 of 2/);
  assert.match(answer.message, /other-outgoing-gate=3/);
  assert.match(answer.message, /Eligible flights leave by: gate 7002 \(7002\) x3, gate 7001 \(7001\) x1/);
});

test("the exact count asked is a successful reply", (t) => {
  const { reply } = setup(t, () => result(["f1", "f2"]));
  assert.equal(reply("stage gate 2 20").success, true);
});

test("celestial parks (hold >= 90 s), takes no gate filter, puts the caller 15 km from the flight and names it", (t) => {
  const placement = { flightID: "f1", systemID: 30000001, point: { x: 1_000_000, y: 0, z: 0 }, anchorID: 40000002,
    anchorKind: "planet", nearestGate: { itemID: 7001, meters: 123_456 }, nearestStation: { itemID: 60000001, meters: 98_765 } };
  const { calls, reply } = setup(t, () => result(["f1"], { placements: [placement] }));
  const answer = reply("stage gate 1 20 celestial");
  const [, , , , , park, options] = calls.stage[0];
  assert.equal(park, true);
  assert.deepEqual(options, { celestial: true, parkSeconds: 90 }, "a short hold is raised to 90 s, no gateID");
  assert.deepEqual(calls.teleport[0].point, { x: 1_015_000, y: 0, z: 0 }, "15 km from the flight");
  assert.deepEqual(calls.teleport[0].options.direction, { x: -1, y: 0, z: 0 });
  assert.equal(answer.success, true);
  assert.match(answer.message, /Flight f1 sits beside planet 40000002; nearest gate 123\.5 km \(7001\), nearest station 98\.8 km \(60000001\)/);
  reply("stage gate 1 300 celestial");
  assert.equal(calls.stage[1][6].parkSeconds, 300);
  reply("stage crossing 1 45s celestial");
  assert.equal(calls.stage[2][5], true, "a crossing is parked too");
  assert.deepEqual(calls.stage[2][6], { celestial: true, parkSeconds: 120, remainingSeconds: 45 });
});

test("celestial that placed nothing is a failed reply; busiest or a system name with it is refused", (t) => {
  const { calls, reply } = setup(t, () => result(["f1"], { placements: [], rejected: { "no-celestial-point": 1 } }));
  const answer = reply("stage gate 1 20 celestial");
  assert.equal(answer.success, false);
  assert.equal(calls.teleport.length, 0);
  assert.equal(reply("stage gate 1 20 celestial busiest").success, false);
  assert.equal(calls.stage.length, 1);
});

test("station asks for ONE hauler parked >= 90 s near the caller, puts the caller 12 km from it, and names flight + distance", (t) => {
  const placement = { flightID: "h1", systemID: 30000001, stationID: 60000001, surfaceMeters: 3_000, centerMeters: 4_500, point: { x: 2_000_000, y: 0, z: 0 } };
  const { calls, reply } = setup(t, () => result(["h1"], { placements: [placement] }));
  const answer = reply("stage station 1 20");
  const [, systemID, count, , , park, options] = calls.stage[0];
  assert.equal(systemID, 30000001);
  assert.equal(count, 1);
  assert.equal(park, true);
  assert.deepEqual(options, { station: true, parkSeconds: 90, nearPoint: { x: 5, y: 0, z: 0 } }, "a short hold is raised to 90 s");
  assert.deepEqual(calls.teleport[0].point, { x: 2_012_000, y: 0, z: 0 }, "12 km from the hauler: its berth may not be the caller's station");
  assert.deepEqual(calls.teleport[0].options.direction, { x: -1, y: 0, z: 0 });
  assert.equal(answer.success, true);
  assert.match(answer.message, /Flight h1 sits 3\.0 km off station 60000001 \(4\.5 km from its centre\) undocked \(station departure\); you are 12 km from it; held 90s/);
  reply("stage station 1");
  assert.equal(calls.stage[1][6].parkSeconds, 120);
});

test("station that placed nothing is a failed reply; a count other than 1, celestial or a system name is refused", (t) => {
  const { calls, reply } = setup(t, () => result([], { placements: [], rejected: { "family-miner": 2 } }));
  const answer = reply("stage station 1 120");
  assert.equal(answer.success, false);
  assert.match(answer.message, /family-miner=2/);
  assert.equal(reply("stage station 2 120").success, false);
  assert.equal(reply("stage station 1 120 celestial").success, false);
  assert.equal(reply("stage station 1 120 Jita").success, false);
  assert.equal(calls.stage.length, 1);
});

// stage-arrive (1 Nov 2026): `stage arrive N S [busiest|gateID]` and `faction=empire|pirate|<factionID>`.
test("arrive N S busiest asks for the real jump-in at the busiest incoming gate, does not move the ship, and names gate + flights", (t) => {
  const arrivals = [{ flightID: "f1", gateID: 7002, fromSystemID: 30000009, holdSeconds: 40, shipIDs: [1, 2] }];
  const { calls, reply } = setup(t, () => result(["f1", "f2"], { gateID: 7002, arrivals, gateCounts: { 7002: 2 } }));
  const answer = reply("stage arrive 2 40 busiest");
  assert.equal(calls.stage.length, 1);
  const [, systemID, count, , , park, options] = calls.stage[0];
  assert.equal(systemID, 30000001, "the caller's own system");
  assert.equal(count, 2);
  assert.equal(park, true);
  assert.deepEqual(options, { arrive: true, parkSeconds: 40, busiestGate: true });
  assert.equal(calls.teleport.length, 0, "the pilot stays where they are");
  assert.equal(answer.success, true);
  assert.match(answer.message, /Staged 2 of 2 flight\(s\) arriving through gate 7002 \(gate 7002\) in system 30000001: f1, f2\./);
  assert.match(answer.message, /Jumped in from system 30000009 by the real jump-in/);
  assert.match(answer.message, /held 40s/);
});

test("arrive with a gate ID, and with nothing (busiest, 120 s), builds the options", (t) => {
  const { calls, reply } = setup(t, () => result(["f1"], { gateID: 7001, arrivals: [{ fromSystemID: 1 }] }));
  reply("stage arrive 1 30 7001");
  assert.deepEqual(calls.stage[0][6], { arrive: true, parkSeconds: 30, gateID: 7001 });
  reply("stage arrive 1");
  assert.deepEqual(calls.stage[1][6], { arrive: true, parkSeconds: 120, busiestGate: true });
  reply("stage arrive 1 faction=pirate 25 busiest");
  assert.deepEqual(calls.stage[2][6], { arrive: true, parkSeconds: 25, busiestGate: true, faction: "pirate" }, "the faction word can stand anywhere");
});

test("arrive with fewer flights than asked is a failed reply naming the reasons and the gates the flights arrive by", (t) => {
  const { reply } = setup(t, () => result(["f1"], { gateID: 7002, rejected: { "other-incoming-gate": 3 }, gateCounts: { 7002: 1, 7001: 3 },
    arrivals: [{ fromSystemID: 5 }] }));
  const answer = reply("stage arrive 2 20 7002");
  assert.equal(answer.success, false);
  assert.match(answer.message, /Staged 1 of 2/);
  assert.match(answer.message, /other-incoming-gate=3/);
  assert.match(answer.message, /Eligible flights arrive by: gate 7001 \(7001\) x3, gate 7002 \(7002\) x1/);
});

test("arrive that staged nothing is a failed reply", (t) => {
  const { reply } = setup(t, () => result([], { gateID: 0, rejected: { "no-observed-scene": 1 } }));
  const none = reply("stage arrive 1 20");
  assert.equal(none.success, false);
  assert.match(none.message, /Staged 0 of 1 flight\(s\) arriving through gate \(none\)/);
  assert.match(none.message, /no-observed-scene=1/);
});

test("arrive refuses a bad count, seconds, gate word, extra words, celestial or a system name", (t) => {
  const { calls, reply } = setup(t, () => result(["f1"]));
  for (const text of ["stage arrive", "stage arrive 0", "stage arrive 1 x", "stage arrive 1 20 nope", "stage arrive 1 20 7001 Jita", "stage arrive 1 20 busiest celestial"]) {
    assert.equal(reply(text).success, false, text);
  }
  assert.equal(calls.stage.length, 0);
});

test("faction= is passed to gate, crossing, celestial and station staging; a bad value is refused", (t) => {
  const { calls, reply } = setup(t, () => result(["f1"], { placements: [{ flightID: "f1", point: { x: 1, y: 0, z: 0 }, anchorID: 1, anchorKind: "planet",
    stationID: 2, surfaceMeters: 1, centerMeters: 2 }] }));
  reply("stage gate 1 20 faction=pirate");
  assert.deepEqual(calls.stage[0][6], { gateID: 7001, parkSeconds: 20, faction: "pirate" });
  reply("stage gate 1 20 busiest faction=empire");
  assert.deepEqual(calls.stage[1][6], { busiestGate: true, parkSeconds: 20, faction: "empire" });
  reply("stage crossing 1 60 faction=500011");
  assert.deepEqual(calls.stage[2][6], { faction: 500011 });
  reply("stage gate 1 20 celestial faction=pirate");
  assert.deepEqual(calls.stage[3][6], { celestial: true, parkSeconds: 90, faction: "pirate" });
  reply("stage station 1 20 faction=empire");
  assert.equal(calls.stage[4][6].faction, "empire");
  assert.equal(calls.stage[4][6].station, true);
  for (const bad of ["faction=", "faction=pirates", "faction=0", "faction=-5"]) assert.equal(reply(`stage gate 1 20 ${bad}`).success, false, bad);
  assert.equal(calls.stage.length, 5);
});

test("family= is passed to every stage mode, the arrive reply names each flight's family, and an unknown family is refused", (t) => {
  const arrivals = [{ flightID: "f1", family: "hauler", fromSystemID: 3 }];
  const { calls, reply } = setup(t, () => result(["f1"], { gateID: 7001, arrivals }));
  const answer = reply("stage arrive 1 20 7001 family=hauler");
  assert.deepEqual(calls.stage[0][6], { arrive: true, parkSeconds: 20, gateID: 7001, family: "hauler" });
  assert.match(answer.message, /: f1 \(hauler\)\. Jumped in/);
  reply("stage gate 1 20 family=police faction=pirate");
  assert.deepEqual(calls.stage[1][6], { gateID: 7001, parkSeconds: 20, faction: "pirate", family: "police" });
  reply("stage crossing 1 60 family=convoy");
  assert.deepEqual(calls.stage[2][6], { family: "convoy" });
  for (const bad of ["family=", "family=trucks", "family=Hauler2"]) {
    const refused = reply(`stage arrive 1 20 ${bad}`);
    assert.equal(refused.success, false, bad);
    assert.match(refused.message, /family= takes a flight family \(shuttle, hauler,/);
  }
  assert.equal(calls.stage.length, 3);
});
