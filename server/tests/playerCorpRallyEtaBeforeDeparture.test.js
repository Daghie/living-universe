"use strict";

require("./helpers/testEnv")();

// Rally batch 2b (G4, owner 15 Dec item 6): a pilot who is still finishing its work and unloading shows the
// planned route time BEFORE it leaves: "leaves in X + flight Y", labelled projected / after unloading. The
// flight time comes from flights.plannedTiming (the journey engine's own route price); pricing books nothing
// (no claim, no journey, no cargo moved). Without a price the old "unknown + why" stays.

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOps, member, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const STATION_RALLY = 60009999;

function build({ plannedTiming, taskEndsInMs = 10 * MINUTE } = {}) {
  const roster = [member(90000010, "Pilot Ten")];
  const mover = { characterID: 90000010, flightID: "corp:90000010", corpID: CORP_ID, currentSystemID: SYSTEM_ID + 5,
    stationID: 60000001, phase: "docked", missionJourney: null, intent: null, opID: null, nextTransitionAtMs: 0 };
  const calls = { planned: [], assign: 0, claim: 0 };
  const flyer = {
    get: id => (id === mover.characterID ? mover : null), ensure: () => mover,
    assign() { calls.assign++; return { success: true }; }, divert() { calls.assign++; return { success: true }; },
    returnHome: () => ({ success: true }),
    claimOp() { calls.claim++; return { success: true }; }, saveFlight: () => ({ success: true }),
    timing: () => null,
    ...(plannedTiming ? { plannedTiming(id, dest) { calls.planned.push({ id, dest }); return plannedTiming(id, dest); } } : {}),
  };
  const harness = buildOps({
    roster, corpFlights: flyer, flightsEnabled: () => true, stagingStationOf: () => STATION_RALLY,
    simulation: {
      describeMemberWindow: () => ({ nextWindowInSeconds: Math.round(taskEndsInMs / 1000),
        inProgress: { stage: "working", activity: "ratting" }, onOp: null, lastWindow: null }),
      beginOp: (_c, _o, atMs) => ({ success: true, data: { cutAtMs: Number(atMs) + taskEndsInMs } }),
      endOp: () => ({ success: true, data: { held: false } }),
    },
  });
  return { ...harness, calls, mover };
}

function described(harness) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  assert.equal(harness.ops.callOp({ ...harness.base, opID }).success, true);
  const result = harness.ops.describe({ corporationID: CORP_ID, characterID: harness.base.requestedByCharacterID });
  return result.data.ops[0].attendees[0];
}

test("G4: before departure the ETA is leaves-in + the planned flight, labelled projected / after unloading", () => {
  const h = build({ plannedTiming: () => ({ jumps: 3, etaMs: 7 * MINUTE }) });
  const attendee = described(h);
  assert.equal(attendee.eta.kind, "travelling");
  assert.equal(attendee.eta.seconds, 17 * 60, "10 min of work + 7 min of flight");
  assert.equal(attendee.eta.leavesInSeconds, 600);
  assert.equal(attendee.eta.flightSeconds, 420);
  assert.equal(attendee.eta.projected, true);
  assert.equal(attendee.eta.afterUnloading, true);
  assert.equal(h.calls.planned.length > 0, true);
  assert.equal(h.calls.planned[0].dest.systemID, SYSTEM_ID, "priced to the rally point");
});

test("G4: pricing is read-only: no flight order, no extra claim", () => {
  const h = build({ plannedTiming: () => ({ jumps: 1, etaMs: MINUTE }) });
  described(h);
  assert.equal(h.calls.assign, 0, "no journey is created before the pilot leaves");
  assert.equal(h.mover.missionJourney, null);
});

test("G4: an unroutable pilot keeps the honest 'unknown + why' (never an invented number)", () => {
  const h = build({ plannedTiming: () => null });
  const attendee = described(h);
  assert.equal(attendee.eta.kind, "unknown");
  assert.equal(attendee.eta.seconds, null);
  assert.equal(attendee.eta.leavesInSeconds, 600);
});
