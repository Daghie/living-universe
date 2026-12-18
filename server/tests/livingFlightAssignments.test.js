"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFlightAssignments, encounterReady, supplyReady } = require("../src/space/npc/ambientTraffic/livingFlightAssignments");

function fixture() {
  const flight = { flightID: "wing", actorIDs: ["pilot"] };
  const calls = [];
  const d = { available: () => true, pinned: f => Boolean(f.pinned), journeys: {
    assign(id, spec) { calls.push(id); flight.missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
    handoff(id, ownerID, spec) { calls.push(ownerID); flight.missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
  } };
  const assignments = createFlightAssignments(d);
  return { flight, d, assignments, calls };
}

test("selection cannot promise custody after another planner or job takes a flight", () => {
  const holds = [{ encounterID: "battle" }, { missionID: "mine" }, { freightJobID: "freight" },
    { dutyRelocation: {} }, { miningManifest: {} }, { replacementDemandIDs: ["hull"] },
    { retirementOperationID: "retirement-1" }, { shipmentEscort: { returning: true } },
    { missionJourney: { ownerID: "other", status: "returning" } }, { pinned: true }, { actorIDs: [] }];
  for (const hold of holds) {
    const { flight, assignments, calls } = fixture();
    assert.equal(assignments.ready(flight, 1), true);
    Object.assign(flight, hold);
    assert.equal(assignments.claim(flight, { ownerID: "raid" }, 2).success, false, JSON.stringify(hold));
    assert.deepEqual(calls, []);
  }
  const { flight, assignments } = fixture();
  assert.equal(assignments.claim(flight, { ownerID: "first" }, 1).success, true);
  assert.equal(assignments.claim(flight, { ownerID: "second" }, 1).success, false);
  assert.equal(assignments.owned(flight, "first"), true);
});

test("standby handoff must still belong to the selected owner and be arrived", () => {
  for (const change of [{ ownerID: "new-owner" }, { status: "returning" }, { pending: {} }]) {
    const { flight, assignments, calls } = fixture();
    flight.missionJourney = { kind: "security_standby", ownerID: "standby", status: "arrived" };
    const options = { handoffOwnerID: "standby" };
    assert.equal(assignments.ready(flight, 1, options), true);
    Object.assign(flight.missionJourney, change);
    assert.equal(assignments.claim(flight, { ownerID: "escort" }, 2, options).success, false);
    assert.deepEqual(calls, []);
  }
  const { flight, assignments, calls } = fixture();
  flight.missionJourney = { kind: "security_standby", ownerID: "standby", status: "arrived" };
  assert.equal(assignments.claim(flight, { ownerID: "escort" }, 2, { handoffOwnerID: "standby" }).success, true);
  assert.deepEqual(calls, ["standby"]);
});

test("availability callbacks cannot change custody or combat state behind a claim", () => {
  for (const mutate of [f => { f.freightJobID = "cargo"; }, f => { f.pinned = true; }]) {
    const { flight, assignments, d, calls } = fixture();
    d.available = f => { mutate(f); return true; };
    assert.equal(assignments.claim(flight, { ownerID: "raid" }, 1).success, false);
    assert.deepEqual(calls, []);
  }
});

test("supply authority rejects recorded losses, replacement holds and unissued fits", () => {
  const actor = {};
  const d = { actors: () => [actor], recordedLoss: a => a.lost,
    replacementHold: f => f.held, issuedFits: f => f.issued };
  const flight = { issued: true };
  assert.equal(supplyReady(flight, d), true);
  actor.lost = true;
  assert.equal(supplyReady(flight, d), false);
  actor.lost = false; flight.held = true;
  assert.equal(supplyReady(flight, d), false);
  flight.held = false; flight.issued = false;
  assert.equal(supplyReady(flight, d), false);
  d.actors = () => [];
  assert.equal(supplyReady(flight, d), false);
});

test("encounter interception differs from voluntary reassignment of working ships", () => {
  const { flight, assignments } = fixture();
  flight.freightJobID = "cargo";
  assert.equal(encounterReady(flight), true);
  assert.equal(assignments.ready(flight, 1), false);
  flight.missionJourney = { ownerID: "escort" };
  assert.equal(encounterReady(flight), false);
  flight.missionJourney = null;
  flight.retirementOperationID = "retirement-1";
  assert.equal(encounterReady(flight), false);
  assert.equal(assignments.ready(flight, 1), false);
});
