"use strict";

require("./helpers/testEnv")();

// Item 87 lane C, design §3 A1 + §3b, review BC3: the NORMAL op draft flies the member's real corp flight.
//   - the hold starts at the current task's end (never a mid-window cut) and the rally is sent then;
//   - a flying member is diverted with the SAME corp work owner (one id per member), a docked one is assigned;
//   - the flight is the one truth: the op waits for it, its ETA is corpJourneys.timing(flight).etaMs;
//   - the op claim lives on the flight row (a second op is refused with a reason);
//   - op end diverts the flight back to its saved pre-op target, never returnHome;
//   - a member outside the op's own jump range is not drafted and says why.
// RED first: on c5c8a9344 the attendee is "travelling" on the clock (arrivesAtMs = now + travelMs) at call time,
// no flight call exists at all, so every row below fails.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { buildOps, member, advanceTo, CORP_ID, CEO_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const STATION_HOME = 60003760;
const STATION_RALLY = 60009999;
const WORK_SYSTEM = 30000999;
const WORK_ANCHOR = 700001;
const ETA_MS = 10 * MINUTE;
const WORK_OWNER = (characterID) => `corp_work:${characterID}`;

function fakeFlights(roster, options = {}) {
  const movers = new Map();
  const calls = { assign: [], divert: [], returnHome: [], saveFlight: [] };
  const etaMs = Number(options.etaMs) || ETA_MS;
  function moverOf(memberRow) {
    const characterID = memberRow.characterID;
    let mover = movers.get(characterID);
    if (!mover) {
      mover = {
        characterID, flightID: `corp:${characterID}`, corpID: CORP_ID,
        currentSystemID: memberRow.homeSystemID, stationID: memberRow.homeStationID,
        phase: "docked", materialized: false, missionJourney: null, intent: null, opID: null,
        nextTransitionAtMs: 0,
      };
      movers.set(characterID, mover);
    }
    return mover;
  }
  return {
    movers, calls,
    get: (characterID) => movers.get(characterID) || null,
    ensure: (memberRow) => moverOf(memberRow),
    assign(characterID, request, at) {
      const mover = movers.get(characterID);
      calls.assign.push({ characterID, request: JSON.parse(JSON.stringify(request)), at });
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind,
        destination: { ...request.destination }, status: "outbound", at };
      mover.phase = "mission_waiting";
      return { success: true };
    },
    divert(characterID, ownerID, destination, at) {
      const mover = movers.get(characterID);
      calls.divert.push({ characterID, ownerID, destination: { ...destination }, at });
      if (!mover.missionJourney) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      if (mover.missionJourney.ownerID !== ownerID) return { success: false, errorMsg: "JOURNEY_NOT_OWNED" };
      mover.missionJourney.destination = { ...destination };
      mover.missionJourney.status = "outbound";
      mover.phase = "mission_waiting";
      return { success: true };
    },
    returnHome(characterID, ownerID, at) {
      calls.returnHome.push({ characterID, ownerID, at });
      return { success: true };
    },
    saveFlight(characterID, patch) {
      calls.saveFlight.push({ characterID, patch: JSON.parse(JSON.stringify(patch)) });
      Object.assign(movers.get(characterID), patch);
      return { success: true };
    },
    timing: () => ({ jumps: 2, etaMs }),
    // Test helpers: the flight's own progress.
    arrive(characterID, destination) {
      const mover = movers.get(characterID);
      mover.currentSystemID = destination.systemID;
      mover.missionJourney = { ...(mover.missionJourney || {}), destination: { ...destination }, status: "arrived" };
      mover.phase = "mission_holding";
      return mover;
    },
    dockAtRally(characterID) {
      // The journey stays with its owner (status arrived): lane A's squad hand-off keeps custody, not the op.
      const mover = movers.get(characterID);
      mover.stationID = STATION_RALLY;
      mover.currentSystemID = SYSTEM_ID;
      mover.phase = "docked";
      if (mover.missionJourney) {
        mover.missionJourney = { ...mover.missionJourney, destination: { systemID: SYSTEM_ID, anchorID: STATION_RALLY }, status: "arrived" };
      }
      return mover;
    },
    startTask(characterID, destination) {
      const rosterEntry = roster.find((entry) => entry.characterID === characterID);
      const mover = movers.get(characterID) || moverOf(rosterEntry || { characterID, homeSystemID: SYSTEM_ID, homeStationID: STATION_HOME });
      mover.currentSystemID = destination.systemID;
      mover.stationID = 0;
      mover.phase = "mission_holding";
      mover.missionJourney = { ownerID: WORK_OWNER(characterID), kind: "corp_work", destination: { ...destination }, status: "arrived" };
      return mover;
    },
  };
}

function fakeSimulation(taskEndsInMs) {
  const begun = [];
  return {
    begun,
    describeMemberWindow: (characterID) => ({
      nextWindowInSeconds: Math.round(taskEndsInMs / 1000),
      inProgress: { stage: "working", activity: "ratting" },
      onOp: null,
      lastWindow: null,
    }),
    beginOp(characterID, opID, atMs) {
      const cutAtMs = Number(atMs) + taskEndsInMs;
      begun.push({ characterID, opID, atMs, cutAtMs });
      return { success: true, data: { cutAtMs } };
    },
    endOp: () => ({ success: true, data: { held: false } }),
  };
}

function buildHarness(options = {}) {
  const roster = options.roster || [member(90000010, "Pilot Ten")];
  const flights = options.flights || fakeFlights(roster);
  const simulation = options.simulation || fakeSimulation(10 * MINUTE);
  const harness = buildOps({
    roster,
    corpFlights: flights,
    flightsEnabled: () => true,
    stagingStationOf: () => STATION_RALLY,
    simulation,
    ...(options.wings ? { wings: options.wings } : {}),
  });
  return { ...harness, flights, simulation };
}

function draftAndCall(harness, request = {}) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0, ...request });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return { opID, op: called.data.op };
}

test("the draft keeps the task running, then diverts the same-owner flight to the rally; the op waits for it", () => {
  const harness = buildHarness();
  const memberRow = harness.roster[0];
  const taskEndsInMs = 10 * MINUTE;
  harness.flights.startTask(memberRow.characterID, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  const { opID, op } = draftAndCall(harness);
  const attendee = op.attendees[memberRow.characterID];
  assert.equal(op.status, "rallying");
  assert.equal(attendee.state, "travelling");
  assert.equal(attendee.flightRally, true);
  assert.equal(attendee.rallyAtMs, harness.clock.nowMs + taskEndsInMs, "hold starts at the task's end");
  assert.equal(harness.flights.calls.divert.length, 0, "nothing is diverted at call time (no mid-window cut)");
  assert.equal(harness.flights.calls.assign.length, 0);

  // Before the task ends: still waiting, no flight order.
  advanceTo(harness, opID, harness.clock.nowMs + 5 * MINUTE);
  assert.equal(harness.flights.calls.divert.length, 0, "the task is still running");

  // The task ends: the rally is sent through journeys.divert with the member's corp work owner.
  const rallyAt = harness.clock.nowMs + 5 * MINUTE;
  const issued = advanceTo(harness, opID, rallyAt);
  assert.equal(issued.success, true, issued.errorMsg);
  assert.equal(harness.flights.calls.divert.length, 1, "one divert, at the task's end");
  const divert = harness.flights.calls.divert[0];
  assert.equal(divert.ownerID, WORK_OWNER(memberRow.characterID), "the journey owner does not change (BC3)");
  assert.deepEqual(divert.destination, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  const issuedAttendee = issued.data.op.attendees[memberRow.characterID];
  assert.equal(issuedAttendee.etaAtMs, rallyAt + ETA_MS, "the op stores timing(flight).etaMs");
  assert.equal(issuedAttendee.arrivesAtMs, rallyAt + ETA_MS);

  // At the ETA the flight is not there: the op waits (no invented arrival).
  const waited = advanceTo(harness, opID, rallyAt + ETA_MS);
  assert.equal(waited.data.op.status, "rallying", "the op waits for the flight");
  assert.ok(Number(waited.data.op.attendees[memberRow.characterID].arrivesAtMs) > rallyAt + ETA_MS);

  // The flight arrives at the rally: the op stops waiting and runs.
  harness.flights.arrive(memberRow.characterID, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  harness.flights.dockAtRally(memberRow.characterID);
  const landed = advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  assert.equal(landed.data.op.attendees[memberRow.characterID].state, "staged");
  assert.equal(landed.data.op.status, "running", "everyone is at the rally");
});

test("a docked member (no task) is journeys.assign()ed to the rally, never a clock trip", () => {
  const harness = buildHarness({ simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }), beginOp: () => ({ success: true, data: { cutAtMs: 0 } }) } });
  const memberRow = harness.roster[0];
  const { opID, op } = draftAndCall(harness);
  assert.equal(op.attendees[memberRow.characterID].rallyAtMs, harness.clock.nowMs, "a free member leaves now");
  assert.equal(harness.flights.calls.assign.length, 0, "the rally is not sent at call time either (saved first)");
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length, 1);
  assert.equal(harness.flights.calls.assign[0].request.ownerID, WORK_OWNER(memberRow.characterID));
  assert.deepEqual(harness.flights.calls.assign[0].request.destination, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
});

test("op end diverts the flight back to its saved pre-op target with the same owner (never returnHome)", () => {
  const harness = buildHarness();
  const memberRow = harness.roster[0];
  harness.flights.startTask(memberRow.characterID, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
  harness.flights.arrive(memberRow.characterID, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  harness.flights.dockAtRally(memberRow.characterID);
  advanceTo(harness, opID, harness.clock.nowMs);
  const before = harness.flights.calls.divert.length;
  const closed = harness.ops.closeOp({ ...harness.base, opID });
  assert.equal(closed.success, true, closed.errorMsg);
  advanceTo(harness, opID, harness.clock.nowMs);
  const diversions = harness.flights.calls.divert.slice(before);
  assert.equal(diversions.length, 1, "one op-end diversion");
  assert.equal(diversions[0].ownerID, WORK_OWNER(memberRow.characterID));
  assert.deepEqual(diversions[0].destination, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR }, "back to the saved pre-op task");
  assert.equal(harness.flights.calls.returnHome.length, 0, "returnHome would fly to j.home, not the saved task");
});

test("the sim's own hold cut (beginOp) is the rally time when it lands later than the window estimate", () => {
  const sim = {
    describeMemberWindow: () => ({ inProgress: { stage: "working", activity: "ratting" }, nextWindowInSeconds: 300 }),
    beginOp: (characterID, opID, atMs) => ({ success: true, data: { cutAtMs: atMs + 900_000 } }),
    endOp: () => ({ success: true }),
  };
  const harness = buildHarness({ simulation: sim });
  const memberRow = harness.roster[0];
  const { opID } = draftAndCall(harness);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.attendees[memberRow.characterID].rallyAtMs, harness.clock.nowMs + 900_000, "the hold cut wins over the estimate");
  assert.equal(harness.flights.calls.assign.length, 0);
  advanceTo(harness, opID, harness.clock.nowMs + 300_000);
  assert.equal(harness.flights.calls.assign.length, 0, "no rally before the real cut");
  advanceTo(harness, opID, harness.clock.nowMs + 600_000);
  assert.equal(harness.flights.calls.assign.length, 1, "the rally at the real cut");
});

test("a drafted member leaves its wing first (lane D2 breakForOp: one journey owner per member)", () => {
  const calls = [];
  const harness = buildHarness({
    wings: { breakForOp: (ids, request) => { calls.push({ ids, request }); return { success: true }; } },
  });
  const memberRow = harness.roster[0];
  const { opID } = draftAndCall(harness);
  assert.equal(calls.length, 1, "one break for the called op");
  assert.deepEqual(calls[0].ids, [memberRow.characterID]);
  assert.equal(calls[0].request.opID, opID);
});

test("a member outside the op's own jump range is not drafted and says why; an in-range one is (bite)", () => {
  const near = member(90000010, "Pilot Ten");
  const far = member(90000011, "Pilot Eleven");
  far.homeSystemID = 39999999;
  const harness = buildHarness({
    roster: [near, far],
    simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }), beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true }) },
  });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  const called = harness.ops.callOp({ ...harness.base, opID: created.data.op.opID });
  assert.equal(called.success, true, called.errorMsg);
  const op = harness.ops.getOp(CORP_ID, created.data.op.opID);
  assert.ok(op.attendees[near.characterID], "the in-range member is drafted");
  assert.equal(op.attendees[far.characterID], undefined, "the far member is not drafted");
  const refusal = (called.data.refused || []).find((entry) => entry.characterID === far.characterID);
  assert.ok(refusal, "the far member is in the refused list");
  assert.match(refusal.reason, /more than 0 jumps away/);
  // The bite: the in-range member's flight was actually sent, so this row fails if no flight exists at all.
  advanceTo(harness, created.data.op.opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length, 1, "only the in-range member flies");
  assert.equal(harness.flights.calls.assign[0].characterID, near.characterID);
});

test("a flight already claimed by another op is not claimed twice: the op waits and says why", () => {
  const harness = buildHarness({ simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }), beginOp: () => ({ success: true, data: { cutAtMs: 0 } }) } });
  const memberRow = harness.roster[0];
  const mover = harness.flights.ensure(memberRow);
  mover.opID = "98000001-99";
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  const row = harness.ops.getOp(CORP_ID, opID);
  const attendee = row.attendees[memberRow.characterID];
  assert.equal(attendee.state, "travelling");
  assert.equal(attendee.rallyError, "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP");
  assert.equal(harness.flights.calls.assign.length + harness.flights.calls.divert.length, 0);
});

// ---- Item 87 fixR13 (FINAL-87-R12 F1): a hull lost on the op frees the member's flight claim ----
const idleSim = () => ({ describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }), beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true, data: { held: false } }) });

test("R57 (fixR13 F1) a member that loses its hull on the op is off the op's flight claim at once and after the op; the survivor stays held during the op", () => {
  const lostPilot = member(90000010, "Pilot Ten");
  const survivor = member(90000011, "Pilot Eleven");
  const harness = buildHarness({ roster: [lostPilot, survivor], simulation: idleSim() });
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  for (const row of [lostPilot, survivor]) {
    assert.equal(String(harness.flights.get(row.characterID).opID), String(opID), "the op claims every drafted flight");
    harness.flights.arrive(row.characterID, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
    harness.flights.dockAtRally(row.characterID);
  }
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  const lost = harness.ops.markLost(CORP_ID, opID, lostPilot.characterID);
  assert.equal(lost.success, true, lost.errorMsg);
  // During the op: the lost pilot is free at once, the survivor is still held (mirror).
  assert.equal(harness.flights.get(lostPilot.characterID).opID || null, null, "lost pilot: claim cleared when the loss is applied");
  assert.equal(String(harness.flights.get(survivor.characterID).opID), String(opID), "survivor: still held during the op");
  const closed = harness.ops.closeOp({ ...harness.base, opID });
  assert.equal(closed.success, true, closed.errorMsg);
  for (let i = 0; i < 6; i += 1) advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
  assert.equal(harness.flights.get(lostPilot.characterID).opID || null, null, "lost pilot: still free after the op");
  assert.equal(harness.flights.get(survivor.characterID).opID || null, null, "survivor: released by the normal op end");
});

test("R58 (fixR13 F1) the lost member's claim goes only when it is THIS op's: another op's claim on the flight is left alone", () => {
  const harness = buildHarness({ simulation: idleSim() });
  const id = harness.roster[0].characterID;
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  harness.flights.arrive(id, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  harness.flights.dockAtRally(id);
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  harness.flights.get(id).opID = "98000001-99";
  const lost = harness.ops.markLost(CORP_ID, opID, id);
  assert.equal(lost.success, true, lost.errorMsg);
  assert.equal(harness.flights.get(id).opID, "98000001-99", "a claim that is not this op's stays");
});

test("R59 (fixR13 F1) the live-loss path (markLostLive -> applyLosses) frees the flight claim too", () => {
  const harness = buildHarness({ simulation: idleSim() });
  const id = harness.roster[0].characterID;
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  harness.flights.arrive(id, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  harness.flights.dockAtRally(id);
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  assert.equal(String(harness.flights.get(id).opID), String(opID), "held before the loss");
  const lost = harness.ops.markLostLive(CORP_ID, opID, id);
  assert.equal(lost.success, true, lost.errorMsg);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "lost");
  assert.equal(harness.flights.get(id).opID || null, null, "claim cleared by applyLosses");
});
