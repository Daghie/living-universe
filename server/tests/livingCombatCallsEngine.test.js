"use strict";
// calls.js bound to the real protection runtime (combat-w1 item 9): an engine hit and a worker-style
// id-only report file the SAME victim report as before, and both reach onAttack; a virtual
// encounter response emits source=virtual.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtectionRuntime } = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
const { calls } = require("../src/_secondary/livingCombatPilots/calls");

const owner = owners.EMPLOYERS.find(row => row.pirate);
const PLAYER_CHAR = 140000009, PLAYER_SHIP = 9001;

function fixture() {
  const flight = { flightID: "haul1", homeCorporationID: owner.corporationID, family: "hauler",
    currentSystemID: 30004708, materialized: true, phase: "physical_transit", actorIDs: ["a1"],
    routeID: "r", securityReports: [] };
  const state = { flights: { haul1: flight }, actors: { a1: { actorID: "a1", flightID: "haul1", role: "hauler",
    corporationID: owner.corporationID, factionID: owner.factionID, liveEntityID: 7 } },
    corporateTerritories: { corporations: [] } };
  const runtime = createProtectionRuntime({ section: (_n, fn) => fn(), log: { info() {}, warn() {} },
    enabled: () => true, state: () => state, actors: f => f.actorIDs.map(id => state.actors[id]),
    lossActors: f => f.actorIDs.map(id => state.actors[id]), live: () => [], route: () => null,
    itemType: () => ({ mass: 4_000_000 }), mark() {}, journeys: {}, gate: () => null });
  return { flight, state, runtime };
}

test("reportHit files the same victim report as protection.aggression and emits onAttack once per throttle window", () => {
  calls.reset();
  const { flight, runtime } = fixture();
  const events = [];
  const off = calls.onAttack.subscribe(e => events.push(e));
  try {
    const target = { itemID: 7, systemID: 30004708, livingUniverseFlightID: "haul1", livingUniverseActorID: "a1" };
    const attacker = { itemID: PLAYER_SHIP, typeID: 1, session: {} };
    runtime.reportHit(target, attacker, 1_000_000, { playerCharacterID: PLAYER_CHAR });
    runtime.reportHit(target, attacker, 1_000_500, { playerCharacterID: PLAYER_CHAR });
    assert.equal(flight.securityReports.length, 1, "one witnessed report row, updated in place, as before");
    assert.equal(flight.securityReports[0].id, "aggression:haul1:30004708");
    assert.deepEqual(flight.securityReports[0].attackerEntityIDs, [PLAYER_SHIP]);
    assert.equal(events.length, 1);
    assert.equal(events[0].factionID, owner.factionID);
    assert.equal(events[0].attackerCharacterID, PLAYER_CHAR);
    assert.equal(events[0].source, "player");
    // combat-w3: the engine hit now opens the attacker's one help call, and the event names it (w1 had callID null until then).
    assert.match(events[0].callID, /^call-\d+$/);
  } finally { off(); calls.reset(); }
});

test("an LU attacker (no player) is reported by flight id; with no identity at all the old filing still runs", () => {
  calls.reset();
  const { flight, runtime } = fixture();
  const events = [];
  calls.onAttack.subscribe(e => events.push(e));
  try {
    const target = { itemID: 7, systemID: 30004708, livingUniverseFlightID: "haul1", livingUniverseActorID: "a1" };
    runtime.reportHit(target, { itemID: 8801, typeID: 1, livingUniverseFlightID: "raider9" }, 5_000_000);
    assert.equal(events[0].attackerFlightID, "raider9");
    assert.equal(events[0].source, "npc");
    runtime.reportHit(target, { itemID: 8802, typeID: 1 }, 5_000_100);
    assert.equal(events.length, 1, "no identity: nothing emitted");
    assert.deepEqual(flight.securityReports[0].attackerEntityIDs, [8801, 8802]);
  } finally { calls.reset(); }
});

test("a worker-style id-only report resolves the live victim and the player's ship and files the same row", () => {
  calls.reset();
  const sessions = require("../src/services/chat/sessionRegistry");
  const original = sessions.findSessionByCharacterID;
  sessions.findSessionByCharacterID = id => ({ characterID: id, _space: { shipID: PLAYER_SHIP } });
  process.once("beforeExit", () => { sessions.findSessionByCharacterID = original; });
  const { flight } = fixture();
  // fixture() built a runtime, which bound its resolvers into calls.
  const events = [];
  calls.onAttack.subscribe(e => events.push(e));
  try {
    const result = calls.report({ factionID: owner.factionID, victimFlightID: "haul1", victimRole: "hauler",
      attackerCharacterID: PLAYER_CHAR, attackerShipTypeID: 1, systemID: 30004708, position: { x: 0, y: 0, z: 0 },
      atMs: 2_000_000 });
    assert.equal(result.filed, true);
    assert.equal(flight.securityReports.length, 1);
    assert.equal(events.length, 1);
  } finally { calls.reset(); }
});

test("a mass-only report counts the named mass as strength", () => {
  calls.reset();
  const sessions = require("../src/services/chat/sessionRegistry");
  const original = sessions.findSessionByCharacterID;
  sessions.findSessionByCharacterID = id => ({ characterID: id, _space: { shipID: PLAYER_SHIP } });
  const { flight } = fixture();
  try {
    calls.report({ factionID: owner.factionID, victimFlightID: "haul1", victimRole: "hauler",
      attackerCharacterID: PLAYER_CHAR, mass: 9_000_000, systemID: 30004708, atMs: 3_000_000 });
    assert.equal(flight.securityReports[0].strength, 3);
  } finally { sessions.findSessionByCharacterID = original; calls.reset(); }
});

function encounterFixture(materialized) {
  calls.reset();
  const fx = fixture();
  fx.state.flights.raider9 = { flightID: "raider9", homeCorporationID: owner.corporationID, family: "raider",
    currentSystemID: 30004708, materialized, actorIDs: [] };
  fx.events = [];
  calls.onAttack.subscribe(e => fx.events.push(e));
  fx.encounter = { encounterID: "enc1", defenderFlightID: "haul1", attackerFlightID: "raider9",
    attackerFlightIDs: ["raider9"], distressBeaconActive: true };
  return fx;
}

test("a truly virtual encounter (attackers not materialised) tells onAttack with source virtual, once per attacker flight", () => {
  const { runtime, events, encounter } = encounterFixture(false);
  try {
    runtime.response(encounter, { systemID: 30004708, anchorID: 1 }, 7_000_000);
    runtime.response(encounter, { systemID: 30004708, anchorID: 1 }, 7_001_000);
    assert.equal(events.length, 1);
    assert.equal(events[0].source, "virtual");
    assert.equal(events[0].attackerFlightID, "raider9");
    assert.equal(events[0].factionID, owner.factionID);
  } finally { calls.reset(); }
});

test("an attacker that is really in space is an 'npc' attacker even on the encounter path", () => {
  const { runtime, events, encounter } = encounterFixture(true);
  try {
    runtime.response(encounter, { systemID: 30004708, anchorID: 1 }, 7_000_000);
    assert.equal(events.length, 1);
    assert.equal(events[0].source, "npc");
  } finally { calls.reset(); }
});

test("an engine hit and an id-only report for the same player count his ship once (a character id is never a ship id)", () => {
  calls.reset();
  const sessions = require("../src/services/chat/sessionRegistry");
  const original = sessions.findSessionByCharacterID;
  sessions.findSessionByCharacterID = id => id === PLAYER_CHAR ? { characterID: id, _space: { shipID: PLAYER_SHIP } } : null;
  const { flight, runtime } = fixture();
  try {
    const target = { itemID: 7, systemID: 30004708, livingUniverseFlightID: "haul1", livingUniverseActorID: "a1" };
    runtime.reportHit(target, { itemID: PLAYER_SHIP, typeID: 1 }, 1_000_000, { playerCharacterID: PLAYER_CHAR });
    calls.report({ factionID: owner.factionID, victimFlightID: "haul1", victimRole: "hauler",
      attackerCharacterID: PLAYER_CHAR, attackerShipTypeID: 1, systemID: 30004708, atMs: 1_000_100 });
    assert.deepEqual(flight.securityReports[0].attackerEntityIDs, [PLAYER_SHIP], "one ship id, not the character id as well");
    assert.equal(flight.securityReports[0].strength, 2, "strength counted once (4,000,000 kg = 2)");
  } finally { sessions.findSessionByCharacterID = original; calls.reset(); }
});

test("an id-only report for a player whose ship cannot be resolved is emitted but not filed", () => {
  calls.reset();
  const sessions = require("../src/services/chat/sessionRegistry");
  const original = sessions.findSessionByCharacterID;
  sessions.findSessionByCharacterID = () => null;
  const { flight } = fixture();
  const events = [];
  calls.onAttack.subscribe(e => events.push(e));
  try {
    const result = calls.report({ factionID: owner.factionID, victimFlightID: "haul1", victimRole: "hauler",
      attackerCharacterID: PLAYER_CHAR, attackerShipTypeID: 1, systemID: 30004708, atMs: 2_000_000 });
    assert.equal(result.filed, false);
    assert.equal(result.emitted, true);
    assert.equal(flight.securityReports.length, 0);
  } finally { sessions.findSessionByCharacterID = original; calls.reset(); }
});

// SPEC-wing-cohesion-F1 ADDENDUM 2 (G1 fallback, REQUIRED): a wing that leaves a fight asks for help in its faction. A flight with
// no homeFactionID and no protected home corp (a pirate gang) falls back to its hull actor's faction, as reportHit does; before,
// fighterCall returned null without a word.
test("U9: fighterCall with no homeFactionID and no protected home corp uses the hull actor's faction (not silent)", () => {
  calls.reset();
  const sessions = require("../src/services/chat/sessionRegistry");
  const original = sessions.findSessionByCharacterID;
  sessions.findSessionByCharacterID = id => id === PLAYER_CHAR ? { characterID: id, _space: { shipID: PLAYER_SHIP } } : null;
  const { flight, state, runtime } = fixture();
  flight.homeCorporationID = 1;          // not an employer: protectedFactionID() is 0
  delete flight.homeFactionID;
  state.actors.a1.role = "highsec_pirate";
  const events = [];
  calls.onAttack.subscribe(e => events.push(e));
  try {
    const result = runtime.fighterCall(flight, { attackerEntityID: 0, attackerOwnerID: PLAYER_CHAR }, 30004708);
    assert.ok(result, "a call report is made, not a silent null");
    assert.equal(events.length, 1);
    assert.equal(events[0].factionID, owner.factionID, "the hull actor's faction");
    assert.equal(events[0].attackerCharacterID, PLAYER_CHAR);
  } finally { sessions.findSessionByCharacterID = original; calls.reset(); }
});
