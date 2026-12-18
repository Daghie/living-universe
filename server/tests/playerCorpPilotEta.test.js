"use strict";

require("./helpers/testEnv")();

// Playtest-1 B (14 Dec 2026): each op pilot in the Squads card carries an ETA to the op's rally point,
// read only from what the op and the pilot's flight already hold (playerCorpOps etaViewOf):
//   - flight source: the live flights.timing() of the pilot's own journey (else the ETA the flight gave
//     when it was sent); an unknown ETA says WHY and is never a made-up number;
//   - the op's clock trip is only the "estimate" source (flights off);
//   - describe({ ceoSystemID }) says whether the CEO sits at the rally system (null when not told).
// Red on 27107ea6d: attendee.eta and op.ceoAtStaging do not exist, so every row below fails.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, advanceTo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const STATION_RALLY = 60009999;
const OTHER_SYSTEM = SYSTEM_ID + 77;

function fakeFlights(roster, timingOf) {
  const movers = new Map();
  const moverOf = (row) => {
    let mover = movers.get(row.characterID);
    if (!mover) {
      mover = { characterID: row.characterID, flightID: `corp:${row.characterID}`, corpID: CORP_ID,
        currentSystemID: row.homeSystemID, stationID: row.homeStationID, phase: "docked", missionJourney: null,
        intent: null, opID: null, nextTransitionAtMs: 0 };
      movers.set(row.characterID, mover);
    }
    return mover;
  };
  return {
    movers,
    get: (id) => movers.get(id) || null,
    ensure: (row) => moverOf(row),
    assign(id, request) {
      const mover = movers.get(id);
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound" };
      mover.phase = "mission_waiting";
      return { success: true };
    },
    divert(id, ownerID, destination) {
      const mover = movers.get(id);
      mover.missionJourney = { ...mover.missionJourney, destination: { ...destination }, status: "outbound" };
      return { success: true };
    },
    returnHome: () => ({ success: true }),
    claimOp(id, opID) { movers.get(id).opID = opID; return { success: true }; },
    saveFlight(id, patch) { Object.assign(movers.get(id), patch); return { success: true }; },
    ...(timingOf ? { timing: timingOf } : {}),
    land(id) {
      const mover = movers.get(id);
      mover.stationID = STATION_RALLY;
      mover.currentSystemID = SYSTEM_ID;
      mover.phase = "docked";
      mover.missionJourney = { ...mover.missionJourney, destination: { systemID: SYSTEM_ID, anchorID: STATION_RALLY }, status: "arrived" };
    },
  };
}

function build({ flights = true, timingOf = () => ({ jumps: 2, etaMs: 10 * MINUTE }), taskEndsInMs = 0 } = {}) {
  const roster = [member(90000010, "Pilot Ten")];
  const flyer = flights ? fakeFlights(roster, timingOf) : null;
  const harness = buildOps({
    roster,
    ...(flyer ? { corpFlights: flyer, flightsEnabled: () => true } : {}),
    stagingStationOf: () => STATION_RALLY,
    simulation: {
      describeMemberWindow: () => ({ nextWindowInSeconds: Math.round(taskEndsInMs / 1000),
        inProgress: taskEndsInMs ? { stage: "working", activity: "ratting" } : null, onOp: null, lastWindow: null }),
      beginOp: (characterID, opID, atMs) => ({ success: true, data: { cutAtMs: Number(atMs) + taskEndsInMs } }),
      endOp: () => ({ success: true, data: { held: false } }),
    },
  });
  return { ...harness, flyer, roster };
}

function call(harness) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return opID;
}

function described(harness, extra = {}) {
  const result = harness.ops.describe({ corporationID: CORP_ID, characterID: harness.base.requestedByCharacterID, ...extra });
  assert.equal(result.success, true, result.errorMsg);
  const op = result.data.ops[0];
  return { op, attendee: op.attendees[0] };
}

test("ETA row 1 (unknown, with a reason): a pilot finishing its task first has no ETA, says why and when it leaves", () => {
  const harness = build({ taskEndsInMs: 10 * MINUTE });
  call(harness);
  const { attendee } = described(harness);
  assert.equal(attendee.state, "travelling");
  assert.equal(attendee.eta.kind, "unknown");
  assert.equal(attendee.eta.seconds, null, "no made-up number");
  assert.match(attendee.eta.why, /finishing its current work first/);
  assert.equal(attendee.eta.leavesInSeconds, 600);
});

test("ETA row 2 (flight, live): once sent, the ETA is the pilot's own flights.timing, and it follows the flight", () => {
  let etaMs = 7 * MINUTE;
  const harness = build({ timingOf: () => ({ jumps: 3, etaMs }) });
  const opID = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  let { attendee } = described(harness);
  assert.equal(attendee.eta.kind, "travelling");
  assert.equal(attendee.eta.source, "flight");
  assert.equal(attendee.eta.seconds, 420);
  etaMs = 4 * MINUTE;
  ({ attendee } = described(harness));
  assert.equal(attendee.eta.seconds, 240, "the live flight clock, not the number saved when it was sent");
});

test("ETA row 3 (flight, saved): with no live timing the ETA the flight gave when sent still counts down", () => {
  const harness = build();
  const opID = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  delete harness.flyer.timing;
  harness.clock.nowMs += 2 * MINUTE;
  const stored = harness.ops.describe({ corporationID: CORP_ID, characterID: harness.base.requestedByCharacterID });
  const eta = stored.data.ops[0].attendees[0].eta;
  assert.equal(eta.kind, "travelling");
  assert.equal(eta.source, "flight");
  assert.equal(eta.seconds, 480, "10 min ETA minus the 2 min that passed");
});

test("ETA row 4 (arrived): a pilot docked at the rally reads arrived, 0 s", () => {
  const harness = build();
  const opID = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  harness.flyer.land(90000010);
  advanceTo(harness, opID, harness.clock.nowMs + 11 * MINUTE);
  const { attendee } = described(harness);
  assert.equal(attendee.state, "staged");
  assert.deepEqual(attendee.eta, { kind: "arrived", seconds: 0, source: "op" });
});

test("ETA row 5 (no timer fallback): with the corp flights off there is no real travel, so the ETA is unknown with a reason", () => {
  const harness = build({ flights: false });
  call(harness);
  const { attendee } = described(harness);
  if (attendee.state === "travelling") {
    assert.equal(attendee.eta.kind, "unknown");
    assert.equal(attendee.eta.seconds, null, "the op's clock trip is never shown as an ETA");
    assert.match(attendee.eta.why, /corp flights are off/);
  } else {
    assert.equal(attendee.eta.kind, "arrived", "a member living in the staging system is already there");
  }
});

test("ceoAtStaging: true at the rally system, false elsewhere, null when the caller did not say", () => {
  const harness = build();
  call(harness);
  assert.equal(described(harness, { ceoSystemID: SYSTEM_ID }).op.ceoAtStaging, true);
  assert.equal(described(harness, { ceoSystemID: OTHER_SYSTEM }).op.ceoAtStaging, false);
  assert.equal(described(harness).op.ceoAtStaging, null);
});

test("ETA row 6 (no fake zero): a flight whose timing answers null is never shown as arriving in 0 s", () => {
  // Finding (not changed, decision logic): issueFlightRally reads a null timing as 0 ms, so the saved ETA is "now".
  // The window must not turn that into "Arrives in 0s": past due and not arrived reads unknown, with a reason.
  const harness = build({ timingOf: () => null });
  const opID = call(harness);
  const issued = advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(issued.success, true, issued.errorMsg);
  const { attendee } = described(harness);
  assert.ok(attendee.eta.kind !== "travelling" || attendee.eta.seconds > 0, JSON.stringify(attendee.eta));
  assert.equal(attendee.eta.kind, "unknown");
  assert.match(attendee.eta.why, /late or re-routed/);
});

test("ETA row 7 (live leg): the part of the current leg already flown is taken off the flight's own estimate", () => {
  const harness = build({ timingOf: () => ({ jumps: 1, etaMs: 10 * MINUTE }) });
  const opID = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  const mover = harness.flyer.get(90000010);
  mover.missionJourney = { ...mover.missionJourney, stage: "travel", legStartedAtMs: harness.clock.nowMs - 3 * MINUTE, legDurationMs: 5 * MINUTE };
  assert.equal(described(harness).attendee.eta.seconds, 7 * 60);
});

test("ETA row 8 (arrived is arrived): an arrived journey reads 0 s even though timing() still answers a leg estimate", () => {
  const harness = build({ timingOf: () => ({ jumps: 0, etaMs: 35_000 }) });
  const opID = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(described(harness).attendee.eta.seconds, 35, "in flight it counts");
  const mover = harness.flyer.get(90000010);
  mover.missionJourney = { ...mover.missionJourney, status: "arrived", stage: "holding" };
  const eta = described(harness).attendee.eta;
  assert.deepEqual(eta, { kind: "arrived", seconds: 0, source: "flight" });
});

test("ETA row 9 (returning guard): a pilot whose release is pending still holds the rally journey, so its ETA is unknown, never the rally leg", () => {
  const harness = build({ timingOf: () => ({ jumps: 0, etaMs: 35_000 }) });
  const opID = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(described(harness).attendee.eta.seconds, 35, "in flight it counts");
  // The op ends but the flight refuses the release: the attendee is returning with flightReleasePending and
  // the mover keeps its outbound rally journey and opID (timing() would answer the rally leg: 35 s).
  harness.flyer.returnHome = () => ({ success: false, errorMsg: "refused" });
  harness.flyer.assign = () => ({ success: false, errorMsg: "refused" });
  const recalled = harness.ops.recall({ ...harness.base, opID });
  assert.equal(recalled.success, true, recalled.errorMsg);
  const { attendee } = described(harness);
  assert.equal(attendee.state, "returning");
  assert.equal(harness.flyer.get(90000010).missionJourney.status, "outbound", "the rally journey is still held");
  assert.deepEqual(attendee.eta, { kind: "unknown", seconds: null, why: "its flight home has no travel time to read" });
});
