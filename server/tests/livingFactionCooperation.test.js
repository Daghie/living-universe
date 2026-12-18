"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");
const { createProtection, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createFlightAssignments } = require("../src/space/npc/ambientTraffic/livingFlightAssignments");
const { summarize } = require("../src/space/npc/ambientTraffic/livingFactionCooperationView");

function fixture(saved) {
  const state = saved || { actors: {}, flights: {}, corporateTerritories: { corporations: [] } };
  const anchor = id => ({ itemID: id * 100, kind: "station", position: { x: 0, y: 0, z: 0 } });
  const paths = [];
  const d = { getFlight: id => state.flights[id], getRoute: () => ({ systemIDs: [1, 2, 3] }),
    getAnchor: (s, id) => ({ ...anchor(s), itemID: id }), getHomeAnchor: f => anchor(f.currentSystemID),
    getOrigin: f => anchor(f.currentSystemID), getSpaceRuntime: () => ({}), pinned: () => false,
    getPath: (a, b, f) => { paths.push(f); return a === b ? [a] : [a, b]; },
    validatePath: (f, route) => !!f && route.every(id => id !== 3), getGate: (a, b) => anchor(b),
    capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {}, cleanup() {}, resume() {},
    transitMs: () => 1, estimate: () => 1, observed: () => false };
  const journeys = createMissionJourneys(d);
  function add(id, specialty, factionID = 500001) {
    const e = forSpecialty(factionID, specialty), role = specialty === "mining" ? "miner" : specialty === "industry" ? "hauler" :
      specialty === "escort" ? "escort" : "police";
    const f = { flightID: id, actorIDs: [id], homeCorporationID: e.corporationID,
      family: e.families[0], operationalBaseStationID: 100, homeSystemID: 1, homeNodeIndex: 0,
      routeID: "test", currentSystemID: 1, phase: specialty === "mining" ? "mining" : "docked", force: 4 };
    state.flights[id] = f;
    state.actors[id] = { actorID: id, corporationID: e.corporationID, factionID, role };
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === e.corporationID)) {
      state.corporateTerritories.corporations.push({ corporationID: e.corporationID,
        geography: { unservedSystemIDs: [2] },
        bases: [{ stationID: 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }] });
    }
    return f;
  }
  const deps = { state: () => state, actors: f => f.actorIDs.map(id => state.actors[id]), mark() {},
    journeys, power: f => f.force, available: f => !f.grounded,
    system: () => ({ security: 0.8 }), destination: f => ({ systemID: f.currentSystemID, anchorID: 100 * f.currentSystemID }),
    hasFreightWork: f => Boolean(f.cargo),
    freightRisk: f => f.cargoRisk || null };
  const p = createProtection(deps);
  function arrive(f, now = 1001) { journeys.tick({}, f, now); journeys.tick({}, f, now + 1001); }
  return { state, add, p, journeys, paths, deps, arrive };
}

test("specialist escorts protect sister miners without taking patrol or defence flights", () => {
  const { add, p, state, arrive } = fixture();
  const miner = add("miner", "mining"), escort = add("escort", "escort");
  const patrol = add("patrol", "patrol"), defence = add("defence", "defence");
  p.tickAndPark(1000);
  assert.deepEqual(miner.securityAssignment.flightIDs, [escort.flightID]);
  assert.equal(patrol.missionJourney, undefined);
  assert.equal(defence.missionJourney, undefined);
  assert.notEqual(state.actors.miner.corporationID, state.actors.escort.corporationID);
  assert.equal(p.hold(miner, 1001), true);
  arrive(escort);
  assert.equal(p.hold(miner, 2003), false);
  assert.equal(miner.securityStatus, "protection-on-station");
});

test("a patrol's witnessed threat dispatches defence from its base and stands down on expiry", () => {
  const { add, p, arrive } = fixture();
  const patrol = add("patrol", "patrol"), defence = add("defence", "defence"), escort = add("escort", "escort");
  p.report(patrol, { id: "contact", source: "witness", systemID: 1, strength: 2, lifetimeMs: 60_000 }, 1000);
  p.tick(1001);
  assert.deepEqual(patrol.securityAssignment.flightIDs, [defence.flightID]);
  assert.equal(defence.missionJourney.kind, "security_response");
  assert.equal(escort.missionJourney, undefined);
  assert.equal(patrol.missionJourney, undefined);
  arrive(defence);
  p.tick(61001);
  assert.equal(patrol.securityAssignment, null);
  assert.equal(defence.missionJourney.pending.returning, true);
});

test("escorts follow real freight and return when cargo work finishes", () => {
  const { add, p, arrive } = fixture();
  const freight = add("freight", "industry"), escort = add("escort", "escort");
  p.tick(1000); assert.equal(freight.securityAssignment, undefined);
  freight.freightJobID = "cargo-job";
  p.tick(1001); assert.equal(freight.securityAssignment, undefined, "a stale job ID is no physical work");
  freight.cargo = true;
  freight.cargoRisk = { valueISK: 2_000_000_000, riskBand: "highsec" };
  p.tick(1002); assert.ok(freight.securityAssignment);
  arrive(escort, 1003);
  freight.currentSystemID = 2;
  p.tick(2005);
  assert.equal(escort.missionJourney.pending.destination.systemID, 2);
  freight.cargo = false;
  p.tick(2006);
  assert.equal(freight.securityAssignment, null);
  assert.equal(escort.missionJourney.pending.returning, true);
});

test("cheap highsec cargo sails alone; an exposed shipment keeps one escort regardless of value", () => {
  const { add, p } = fixture();
  const freight = add("freight", "industry");
  const escort = add("escort", "escort"), spare = add("spare", "escort");
  freight.cargo = true;
  freight.freightJobID = "cargo-job";

  // Inside empire space and under the floor, a shipment is not worth a pilot.
  freight.cargoRisk = { valueISK: 400_000_000, riskBand: "highsec" };
  p.tick(1000);
  assert.equal(freight.securityAssignment, undefined, "cheap highsec freight flies alone");

  // The same cargo leaving highsec is escorted whatever it is worth.
  freight.cargoRisk = { valueISK: 400_000_000, riskBand: "lowsec" };
  p.tick(1001);
  assert.ok(freight.securityAssignment, "anything leaving highsec is escorted");
  const lowsecCover = freight.securityAssignment.coveredPower;
  assert.deepEqual(freight.securityAssignment.flightIDs, [escort.flightID]);
  assert.equal(spare.missionJourney, undefined);

  // Owner, 8 October: one escort wing per shipment, regardless of value.
  assert.ok(lowsecCover > 0);
  freight.cargoRisk = { valueISK: 20_000_000_000, riskBand: "lowsec" };
  p.tick(1002);
  assert.deepEqual(freight.securityAssignment.flightIDs, [escort.flightID]);
  assert.equal(freight.securityAssignment.coveredPower, lowsecCover);
  assert.equal(spare.missionJourney, undefined);
});

test("docking miners release cover and orphaned journeys return after restart", () => {
  const { add, p, state } = fixture();
  const miner = add("miner", "mining"), escort = add("escort", "escort");
  p.tick(1000); miner.phase = "docked"; p.tick(1001);
  assert.equal(miner.securityAssignment, null);
  assert.equal(escort.missionJourney.pending.returning, true);
  delete state.flights.miner;
  const restarted = fixture(JSON.parse(JSON.stringify(state)));
  restarted.p.tick(11000);
  assert.equal(restarted.state.flights.escort.missionJourney.pending.returning, true);
});

test("escort custody survives restart and refuses strategic or second assignments", () => {
  const { add, p, state } = fixture();
  add("miner", "mining"); add("escort", "escort"); p.tick(1000);
  const restarted = fixture(JSON.parse(JSON.stringify(state)));
  restarted.add("second", "mining"); restarted.p.tick(11000);
  assert.equal(restarted.state.flights.second.securityAssignment, undefined);
  const port = createFlightAssignments({ available: () => true, journeys: restarted.journeys });
  assert.equal(port.claim(restarted.state.flights.escort, { ownerID: "strategic", destination: { systemID: 1, anchorID: 100 } }).success, false);
});

test("a foreign or mixed-identity employer cannot obtain faction protection", () => {
  const { add, p, state } = fixture();
  const miner = add("miner", "mining", 500002); add("escort", "escort");
  p.tick(1000); assert.equal(miner.securityAssignment, undefined);
  state.actors.miner.factionID = 500001;
  p.tick(1001); assert.equal(miner.securityAssignment, undefined);
});

test("dispatch passes flight authority into legal path search and refuses foreign hops", () => {
  const { add, p, paths } = fixture();
  const miner = add("miner", "mining"), escort = add("escort", "escort");
  miner.currentSystemID = 3;
  p.tick(1000); assert.equal(miner.securityAssignment, undefined);
  assert.ok(paths.includes(escort));
  miner.currentSystemID = 2;
  p.tick(1001); assert.ok(miner.securityAssignment);
});

test("losses, supply shortages and assignment timeouts release escorts without freeing returning custody", () => {
  for (const condition of ["grounded", "timeout"]) {
    const { add, p, arrive } = fixture();
    const miner = add("miner", "mining"), escort = add("escort", "escort");
    p.tick(1000); arrive(escort);
    if (condition === "grounded") escort.grounded = true;
    // #404: a lone escort (no relief wing) holds its miner to its hard cap (2 x maxAssignmentMs + its 0..5 min stagger).
    p.tick(condition === "timeout" ? 1000 + 2 * POLICY.maxAssignmentMs + POLICY.shiftStaggerMs : 3000);
    assert.equal(miner.securityAssignment, null);
    assert.equal(escort.missionJourney.pending.returning, true);
  }
});

test("failed return planning keeps the assignment for retry", () => {
  const { add, p, journeys } = fixture();
  const miner = add("miner", "mining"), escort = add("escort", "escort");
  p.tick(1000);
  const back = journeys.returnHome;
  journeys.returnHome = () => ({ success: false });
  miner.phase = "docked"; p.tick(1001);
  assert.equal(miner.securityAssignment.releasing, true);
  journeys.returnHome = back; p.tick(1002);
  assert.equal(miner.securityAssignment, null);
  assert.equal(escort.missionJourney.pending.returning, true);
});

test("faction views separate reserves, active assignments, grounded hulls and unstaffed bases", () => {
  const { add, p, state } = fixture();
  add("miner", "mining"); add("escort", "escort"); add("defence", "defence");
  p.tick(1000);
  state.actors.defence.awaitingStockShipTypeID = 999;
  const row = summarize(state).find(f => f.factionID === 500001);
  assert.equal(row.pilots, 3); assert.equal(row.escorts, 1); assert.equal(row.grounded, 1);
  assert.equal(row.shortagePilots, 1); assert.equal(row.specialties.length, 5);
  assert.equal(row.specialties.find(r => r.specialty === "defence").bases[0].grounded, 1);
  assert.equal(row.industryWorkersIncluded, false);
});

test("pooled replacement requirements create no artificial restocking freight", () => {
  const { physicalRequirements } = require("../src/space/npc/ambientTraffic/livingFactionPlanning");
  const rows = [{ corporationID: forSpecialty(500001, "defence").corporationID }, { corporationID: 1000127 }];
  assert.deepEqual(physicalRequirements(rows), []);
});

test("returned specialists pay for recovery before another journey can use their fit", () => {
  const { createProtectionRuntime } = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
  const { add, state, deps } = fixture();
  const miner = add("miner", "mining"), escort = add("escort", "escort");
  escort.journeyHullState = { escort: { spent: true } };
  let held = true, recoveries = 0;
  const p = createProtectionRuntime({ ...deps, live: () => [], itemType: () => ({ mass: 16_000_000 }),
    route: () => ({ kind: "duty", dutyAnchorID: 100 }),
    holdSupply() { recoveries++; return held; } });
  p.tick(1000);
  assert.equal(miner.securityAssignment, undefined);
  assert.ok(escort.journeyHullState, "failed supply leaves condition intact");
  held = false; p.tick(11000);
  assert.ok(miner.securityAssignment);
  assert.equal(escort.journeyHullState, undefined, "paid recovery supersedes the old snapshot");
  assert.equal(recoveries, 2);
  assert.equal(state.actors.escort.corporationID, escort.homeCorporationID);
});

test("escort combat uses only a recent local aggressor and releases only its own orders", () => {
  const { createProtectionCombat } = require("../src/space/npc/ambientTraffic/livingProtectionCombat");
  const controllers = new Map([[1, { lastAggressorID: 3, lastAggressedAtMs: 1000 }], [2, {}]]);
  const sent = [];
  const npc = { getControllerByEntityID: id => controllers.get(id),
    issueManualOrder(id, spec) { sent.push({ id, ...spec });
      controllers.get(id).manualOrder = { ...spec, orderID: sent.length };
      return { success: true, orderID: sent.length }; } };
  const client = { materialized: true, id: 1 }, guard = { id: 2 };
  let visible = true;
  const combat = createProtectionCombat({ npc: () => npc, live: f => [{ itemID: f.id, position: { x: 0, y: 0, z: 0 } }],
    entity: () => visible ? { position: { x: 1000, y: 0, z: 0 } } : null });
  combat.engage(client, [guard], { ownerID: "escort" }, 1001);
  combat.engage(client, [guard], { ownerID: "escort" }, 1002);
  assert.equal(sent.length, 1, "unchanged targets do not flood the order port");
  assert.equal(sent[0].targetID, 3);
  controllers.get(2).manualOrder = { orderID: 999, type: "attack", targetID: 4 };
  visible = false; combat.engage(client, [guard], { ownerID: "escort" }, 1003);
  assert.equal(sent.length, 1, "a replacement order belongs to its new owner");
  visible = true;
  assert.deepEqual(combat.contacts(client, 61001), []);
});
