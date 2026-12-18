"use strict";

// Help calls for attacked haulers and miners (owner answers, 28 Oct 2026).
//
// 1. A loss report whose attackers are known carries their strength. Before, an ambient kill
//    filed `loss:` with strength null (no encounterID), and one unknown strength blocked every
//    help call for the corporation's flights on that route for 30 minutes.
// 2. Response size by ship class: the response needs at least one wing whose hulls are at least
//    the attacker's class (frigate < destroyer < cruiser < battlecruiser < battleship < capital);
//    T2 or faction attackers count one step up, so a wing one class higher (or the same class
//    in T2/faction) is preferred when one is free and in reach. Several attackers: the highest.
//    The 1.25x power rule and the 4-wing limit still apply. With no wing of the needed class,
//    the strongest available wings go anyway (owner answer b, 03:38 ).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createProtectionRuntime } = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
const hullClass = require("../src/space/npc/ambientTraffic/livingHullClass");
const reference = require("./helpers/referenceData").linkWorldData();

const GUARD_CORP = 1000127, CLIENT_CORP = 1000141, PLAYER = 990001;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;
const FRIGATE = { rank: 0, effective: 0 }, CRUISER = { rank: 2, effective: 2 }, T2_CRUISER = { rank: 2, effective: 3 },
  BATTLECRUISER = { rank: 3, effective: 3 };

function fixture(wings) {
  const territory = corp => ({ corporationID: corp, pirateTerritory: { claimedSystemIDs: [1, 2, 3, 4] },
    bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: [1, 2, 3, 4] }] });
  const state = { flights: {}, corporateTerritories: { corporations: [territory(GUARD_CORP), territory(CLIENT_CORP)] } };
  const journeys = {
    pathTo: (a, b, f) => a === b ? [a] : Array.from({ length: (f?.distance || 1) + 1 }, (_, i) => i ? b : a),
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert: () => ({ success: true }), returnHome: () => ({ success: true }),
  };
  function add(id, family, role, corp, system, extra = {}) {
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, operationalBaseStationID: corp * 10, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      phase: family === "police" ? "virtual_transit" : "physical_transit", ...extra });
  }
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    hullClass: f => f.hullClass || null,
    available: f => !f.grounded, system: () => ({ security: -0.3, factionID: 1 }), journeys,
    freightRisk: () => null, hasFreightWork: f => Boolean(f.freightJobID), routeSystems: () => [1, 2],
    destination: f => ({ systemID: f.currentSystemID, anchorID: 1777 }),
    attackersPresent: (systemID, ids) => ids, engageAttackers() {}, meets: () => [] };
  const p = createProtection(d);
  for (const [id, wing] of Object.entries(wings)) {
    add(id, "police", "police", GUARD_CORP, 3, { force: wing.power, hullClass: wing.cls, distance: wing.distance || 1 });
  }
  const victim = add("victim", "hauler", "hauler", CLIENT_CORP, 1, { freightJobID: "cargo" });
  const attack = (attackerClass, strength = 3.3) => p.report(victim, { id: "aggression:victim:1", source: "witness",
    systemID: 1, anchorID: 1777, strength, attackerEntityIDs: [PLAYER], attackerClass,
    lifetimeMs: POLICY.maxAssignmentMs }, 1000);
  return { p, state, victim, attack };
}

test("a frigate attacker is answered by the nearest frigate wing", () => {
  const f = fixture({ frig: { cls: FRIGATE, power: 5, distance: 1 }, cru: { cls: CRUISER, power: 5, distance: 3 } });
  f.attack(FRIGATE, 1);
  f.p.tick(2000);
  assert.deepEqual(f.victim.securityAssignment?.flightIDs, ["frig"]);
});

test("a cruiser attacker needs a wing of cruisers or bigger, even if a nearer frigate wing has the power", () => {
  const f = fixture({ frig: { cls: FRIGATE, power: 6, distance: 1 }, cru: { cls: CRUISER, power: 6, distance: 3 } });
  f.attack(CRUISER);
  f.p.tick(2000);
  assert.ok(f.victim.securityAssignment?.flightIDs.includes("cru"),
    `a cruiser wing must answer a cruiser, got ${f.victim.securityAssignment?.flightIDs}`);
});

test("a T2 cruiser (Muninn) attacker gets a battlecruiser wing when one is free and in reach", () => {
  const f = fixture({ frig: { cls: FRIGATE, power: 6, distance: 1 }, cru: { cls: CRUISER, power: 6, distance: 2 },
    bc: { cls: BATTLECRUISER, power: 6, distance: 4 } });
  f.attack(T2_CRUISER);
  f.p.tick(2000);
  assert.deepEqual(f.victim.securityAssignment?.flightIDs, ["bc"]);
});

test("a T2 cruiser attacker with no bigger wing free still gets a cruiser wing at minimum", () => {
  const f = fixture({ frig: { cls: FRIGATE, power: 6, distance: 1 }, cru: { cls: CRUISER, power: 6, distance: 2 },
    bc: { cls: BATTLECRUISER, power: 6, distance: 4 } });
  f.state.flights.bc.grounded = true;
  f.attack(T2_CRUISER);
  f.p.tick(2000);
  assert.deepEqual(f.victim.securityAssignment?.flightIDs, ["cru"]);
});

test("with no wing of the needed class, the strongest available wings go anyway", () => {
  const f = fixture({ weak: { cls: FRIGATE, power: 2, distance: 1 }, strong: { cls: FRIGATE, power: 5, distance: 2 } });
  f.attack(CRUISER);
  f.p.tick(2000);
  assert.equal(f.victim.securityAssignment?.flightIDs[0], "strong", "the strongest wing first");
});

test("the power rule still applies on top of the class rule", () => {
  const f = fixture({ cru: { cls: CRUISER, power: 2, distance: 1 }, cru2: { cls: CRUISER, power: 3, distance: 2 } });
  f.attack(CRUISER, 3.3);
  f.p.tick(2000);
  assert.deepEqual([...f.victim.securityAssignment.flightIDs].sort(), ["cru", "cru2"], "1.25 x 3.3 needs both");
});

test("reports without an attacker class keep the old mass-only sizing", () => {
  const f = fixture({ frig: { cls: FRIGATE, power: 6, distance: 1 }, cru: { cls: CRUISER, power: 6, distance: 3 } });
  f.attack(undefined);
  f.p.tick(2000);
  assert.deepEqual(f.victim.securityAssignment?.flightIDs, ["frig"]);
});

// ---------------------------------------------------------------- the loss report

function runtimeFixture() {
  const state = { flights: {}, actors: {} };
  const victim = { flightID: "victim", family: "hauler", routeID: "r", currentSystemID: 30001045,
    homeCorporationID: CLIENT_CORP, actorIDs: ["a1"], securityReports: [] };
  const sister = { flightID: "sister", family: "hauler", routeID: "r", currentSystemID: 30001044,
    homeCorporationID: CLIENT_CORP, actorIDs: ["a2"], securityReports: [] };
  state.flights = { victim, sister };
  const actors = { a1: { actorID: "a1", flightID: "victim", role: "hauler", corporationID: CLIENT_CORP, factionID: factionOf(CLIENT_CORP), currentSystemID: 30001045 },
    a2: { actorID: "a2", flightID: "sister", role: "hauler", corporationID: CLIENT_CORP, factionID: factionOf(CLIENT_CORP), currentSystemID: 30001044 } };
  state.actors = actors;
  const d = { state: () => state, actors: f => f.actorIDs.map(id => actors[id]), lossActors: f => f.actorIDs.map(id => actors[id]),
    mark() {}, enabled: () => true, route: () => ({ routeID: "r", kind: "network", systemIDs: [30001044, 30001045] }),
    outgoingGate: () => 50002840, itemType: () => null, live: () => [], entity: () => null,
    system: () => ({ security: 0.3 }), journeys: { pathTo: () => null }, available: () => true };
  return { rt: createProtectionRuntime(d), state, victim, sister, actors };
}

test("a loss after an observed attack keeps the attacker's known strength", () => {
  const { rt, victim, actors } = runtimeFixture();
  rt.report(victim, { id: "aggression:victim:30001045", source: "witness", systemID: 30001045, anchorID: 50002840,
    strength: 3.32, attackerEntityIDs: [PLAYER], lifetimeMs: POLICY.maxAssignmentMs }, 1000);
  rt.loss(actors.a1, "destroyed", { nowMs: 2000, systemID: 30001045, encounterID: null });
  const loss = victim.securityReports.find(r => r.source === "loss");
  assert.ok(loss, "the loss is filed");
  assert.equal(loss.strength, 3.32, "strength carried from the attack report, not null");
  assert.equal(rt.threat(victim, 3000).unknown, false, "a known loss does not block help calls");
});

test("a loss in a system where a sister flight saw the attackers takes that strength", () => {
  const { rt, victim, sister, actors } = runtimeFixture();
  sister.currentSystemID = 30001045;
  rt.report(sister, { id: "aggression:sister:30001045", source: "witness", systemID: 30001045, anchorID: 50002840,
    strength: 2.5, attackerEntityIDs: [PLAYER], lifetimeMs: POLICY.maxAssignmentMs }, 1000);
  rt.loss(actors.a1, "destroyed", { nowMs: 2000, systemID: 30001045, encounterID: null });
  assert.equal(victim.securityReports.find(r => r.source === "loss")?.strength, 2.5);
});

test("a loss nobody measured an attack for stays unknown, as before", () => {
  const { rt, victim, actors } = runtimeFixture();
  rt.loss(actors.a1, "destroyed", { nowMs: 2000, systemID: 30001045, encounterID: null });
  assert.equal(victim.securityReports.find(r => r.source === "loss")?.strength, null);
  assert.equal(rt.threat(victim, 3000).unknown, true, "the empire golden record keeps this rule");
});

// ---------------------------------------------------------------- hull classes

test("hull class ladder from SDE groups, T2/faction one step up", { skip: reference.available ? false : reference.reason }, () => {
  const c = id => hullClass.classOf(id);
  assert.deepEqual(c(587), { rank: 0, effective: 0 }, "Rifter: frigate");
  assert.deepEqual(c(16242), { rank: 1, effective: 1 }, "Thrasher: destroyer");
  assert.deepEqual(c(621), { rank: 2, effective: 2 }, "Caracal: cruiser");
  assert.deepEqual(c(12015), { rank: 2, effective: 3 }, "Muninn: T2 cruiser counts one step up");
  assert.deepEqual(c(24702), { rank: 3, effective: 3 }, "Hurricane: battlecruiser");
  assert.deepEqual(c(638), { rank: 4, effective: 4 }, "Raven: battleship");
  assert.deepEqual(c(17738), { rank: 4, effective: 5 }, "Machariel: faction battleship");
  assert.deepEqual(c(17841), { rank: 0, effective: 1 }, "Federation Navy Comet: faction frigate");
  assert.equal(c(653), null, "a hauler is not a combat class");
  assert.deepEqual(hullClass.highest([c(587), c(12015), null]), { rank: 2, effective: 3 }, "several attackers: the highest");
});

// Owner Q6, tonight's case end to end: a hauler shot by a player its attack report names, then
// killed. The real loss() files the loss; the corporation's next help call must still go out.
// Which losses stay "unknown": only a loss with no live report measuring an attack in that
// system, on this flight or a same-corporation flight on the route (e.g. an unwitnessed kill).
test("tonight's case: a hauler killed by a reported player no longer blocks help calls", () => {
  const { rt, victim, sister, actors } = runtimeFixture();
  rt.report(victim, { id: "aggression:victim:30001045", source: "witness", systemID: 30001045, anchorID: 50002840,
    strength: 3.32, attackerEntityIDs: [PLAYER], lifetimeMs: POLICY.maxAssignmentMs }, 1000);
  rt.loss(actors.a1, "destroyed", { nowMs: 2000, systemID: 30001045, encounterID: null });
  // The sister hauler on the same route reads both reports: none of them is unknown.
  const demand = rt.threat(sister, 3000);
  assert.ok(demand.reports.some(r => r.source === "loss"), "the loss is on the route");
  assert.equal(demand.unknown, false, "no 30-minute 'waiting-for-threat-assessment' block");
  assert.ok(demand.strength > 3, "sized from the measured attack");
  sister.phase = "gate_dwell";
  rt.hold(sister, 3000);
  assert.notEqual(sister.securityStatus, "waiting-for-threat-assessment");

  // The same pair of reports through the dispatcher: a guard wing is sent. With the old
  // strength-less loss, the dispatcher skipped the call.
  for (const lossStrength of [3.32, null]) {
    const f = fixture({ cru: { cls: CRUISER, power: 6, distance: 1 } });
    f.attack(T2_CRUISER);
    f.p.report(f.victim, { id: "loss:a1:2000", source: "loss", systemID: 1, strength: lossStrength }, 1500);
    f.p.tick(2000);
    assert.equal(Boolean(f.victim.securityAssignment), lossStrength !== null,
      lossStrength === null ? "an unmeasured loss still blocks (unchanged rule)" : "a measured loss is answered");
  }
});
