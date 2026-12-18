"use strict";

// One log line per LU decision a play-test has to be read from (28 Oct 2026, Utopia/Litom: the
// flee path was told from timing alone and the unanswered #329 help call left no trace):
//   [LivingFlee] per flee decision: flight, decision, reason, target;
//   [LivingProtection] help call made ... wings chosen=<flights>: client, attacker class, guards sent;
//   [LivingProtection] help call made ... none, ONCE per call: client, attacker class, guard wings
//   of the call's kind, and why each was passed over.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createFlightEscape } = require("../src/space/npc/ambientTraffic/livingFlightEscape");

function protectionFixture() {
  const owner = owners.EMPLOYERS.find(row => row.pirate);
  const state = { flights: {}, corporateTerritories: { corporations: [{
    corporationID: owner.corporationID, bases: [{ stationID: 101, systemID: 1, operatingSystemIDs: [1, 2, 3] }],
  }] } };
  const add = (id, role, systemID) => (state.flights[id] = { flightID: id, homeCorporationID: owner.corporationID,
    family: role === "escort" ? "convoy" : "hauler", roleSequence: [role, role, role],
    actors: [1, 2, 3].map(i => ({ actorID: `${id}:${i}`, role, corporationID: owner.corporationID,
      factionID: owner.factionID, homeStationID: 101 })), actorIDs: [1, 2, 3].map(i => `${id}:${i}`),
    currentSystemID: systemID, homeSystemID: 1, operationalBaseStationID: 101,
    phase: "docked", routeID: "haul", ...(role === "hauler" ? { freightJobID: "cargo" } : {}) });
  const lines = [], claims = [];
  const d = { state: () => state, actors: f => f.actors, power: f => f.noPower ? 0 : 20, mark() {},
    log: { info: line => lines.push(line) },
    hullClass: () => ({ rank: 1, effective: 1 }),
    available: f => !f.grounded, hasFreightWork: f => Boolean(f.freightJobID),
    prepare: () => true,
    freightRisk: f => f.freightJobID ? { valueISK: 100, riskBand: "lowsec" } : null,
    destination: f => ({ systemID: f.currentSystemID, anchorID: 1000 }),
    system: () => ({ security: 0.3 }), journeys: {
      pathTo: (a, b) => a === b ? [a] : [a, b],
      assign(id, spec) { claims.push(id); state.flights[id].missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
      divert(id, ownerID, destination) { state.flights[id].missionJourney.destination = destination; return { success: true }; },
      returnHome(id) { state.flights[id].missionJourney.status = "returning"; return { success: true }; },
    } };
  return { owner, state, add, lines, claims, protection: createProtection(d) };
}

const unanswered = lines => lines.filter(line => line.startsWith("[LivingProtection] help call made") && line.includes(" none "));

test("a help call no guard answers logs once, with the attacker class and every rejection by reason", () => {
  const { add, lines, claims, protection } = protectionFixture();
  const hauler = add("hauler", "hauler", 2);
  const grounded = add("grounded", "escort", 1); grounded.grounded = true;
  const busy = add("busy", "escort", 1); busy.missionJourney = { ownerID: "mining:other", status: "outbound" };
  const flat = add("flat", "escort", 1); flat.noPower = true;
  const alien = add("alien", "escort", 1); for (const a of alien.actors) a.factionID = 1;
  protection.report(hauler, { id: "aggression:hauler:2", source: "witness", systemID: 2, strength: 5,
    attackerClass: { rank: 2, effective: 3 }, attackerEntityIDs: [9001], lifetimeMs: 60_000 }, 1000);
  protection.tick(1000);
  assert.deepEqual(claims, [], "nobody is sent");
  const [line, ...more] = unanswered(lines);
  assert.ok(line, lines.join("\n"));
  assert.deepEqual(more, []);
  assert.match(line, /client=hauler system=2 attackerClass=2\/3 kind=traffic_escort required=\d+ none wings=4 /);
  assert.match(line, / wrongFaction=1 outsideArea=0 busy=1 notReady=1 shortPower=1 reason=faction$/);
  protection.tick(2000);
  protection.tick(3000);
  assert.equal(unanswered(lines).length, 1, "the same call is not logged again on later ticks");
  protection.report(hauler, { id: "aggression:hauler:2b", source: "witness", systemID: 2, strength: 5,
    attackerClass: { rank: 1, effective: 1 }, attackerEntityIDs: [9002], lifetimeMs: 60_000 }, 4000);
  protection.tick(4000);
  assert.equal(unanswered(lines).length, 2, "a new call is a new line");
});

test("a dispatched help call logs the guards it sent", () => {
  const { add, lines, claims, protection } = protectionFixture();
  const hauler = add("hauler", "hauler", 2), escort = add("escort", "escort", 1);
  protection.report(hauler, { id: "aggression:hauler:2", source: "witness", systemID: 2, strength: 5,
    attackerClass: { rank: 1, effective: 1 }, attackerEntityIDs: [9001], lifetimeMs: 60_000 }, 1000);
  protection.tick(1000);
  assert.deepEqual(claims, [escort.flightID]);
  const answered = lines.filter(line => line.startsWith("[LivingProtection] help call made") && line.includes("wings chosen="));
  assert.equal(answered.length, 1, lines.join("\n"));
  assert.match(answered[0], /client=hauler system=2 attackerClass=1\/1 kind=traffic_escort required=1 to=2\/1000 wings chosen=escort$/);
  assert.deepEqual(unanswered(lines), []);
});

function escapeFixture({ phase, stations = [] }) {
  const PHASE = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").PHASE;
  const ship = { itemID: 7001, position: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map() };
  const scene = { getEntityByID: id => id === 9001 ? { itemID: 9001 } : null,
    staticEntities: [...stations, { itemID: 40001, kind: "planet", radius: 1, position: { x: 9e11, y: 0, z: 0 } }] };
  const runtime = { scenes: new Map([[1, scene]]) };
  const lines = [], calls = [];
  const escape = createFlightEscape({ PHASE, log: { info: line => lines.push(line) }, gateID: () => 50002840,
    live: () => [ship], landed: () => true, mark() {},
    controller: () => ({ lastAggressedAtMs: 999_000, lastAggressorID: 9001 }), scrambled: () => false,
    homeStationID: () => 60001, dockRank: () => 2, reports: () => [], unit: () => 0,
    warp: () => true, jump: (...args) => calls.push(["jump", args[4]]), dock: () => calls.push(["dock"]),
    shelter: () => calls.push(["shelter"]), resume() {} });
  const flight = { flightID: "fleeing", family: "hauler", currentSystemID: 1, currentNodeIndex: 0, direction: 1, phase };
  const route = { kind: "network", systemIDs: [1, 2], edges: [{ sourceGateID: 50002840 }] };
  return { escape, runtime, route, flight, scene, lines, calls, PHASE };
}

test("each flee decision logs one line with flight, decision, reason and target", () => {
  const atGate = escapeFixture({ phase: "gate_dwell" });
  atGate.escape.physical(atGate.runtime, atGate.route, atGate.flight, atGate.scene, 1_000_000);
  assert.deepEqual(atGate.calls, [["jump", "fleeing-gate-jump"]]);
  assert.deepEqual(atGate.lines, ["[LivingFlee] flight=fleeing system=1 decision=jump reason=fleeing-gate-jump target=50002840"]);

  const inSpace = escapeFixture({ phase: "physical_transit",
    stations: [{ itemID: 60001, kind: "station", radius: 1, position: { x: 3e11, y: 0, z: 0 } }] });
  inSpace.escape.physical(inSpace.runtime, inSpace.route, inSpace.flight, inSpace.scene, 1_000_000);
  assert.deepEqual(inSpace.lines, ["[LivingFlee] flight=fleeing system=1 decision=warp-station reason=fleeing-to-station target=60001"]);

  const atStation = escapeFixture({ phase: "station_dwell" });
  atStation.escape.physical(atStation.runtime, atStation.route, atStation.flight, atStation.scene, 1_000_000);
  assert.deepEqual(atStation.calls, [["dock"]]);
  assert.deepEqual(atStation.lines, ["[LivingFlee] flight=fleeing system=1 decision=dock reason=fleeing-station-dwell target=60001"]);
});
