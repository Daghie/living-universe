"use strict";

require("./helpers/testEnv")();

// Rally batch 2a, G1 (audit 15 Dec, owner order 15 Dec item 6): a recruited pilot whose work window the op's hold cut
// does NOT fly from its work point straight to the rally. It flies HOME first (leg 1: journeys.returnHome to its usual
// station), docks there (the offload point), and only then is sent to the gathering point (leg 2). The hold is the op's own
// (taken once at call); this never touches the window's settle, so ore is booked once, by that settle.
// RED on an earlier dev build: the rally is a direct divert from the work point.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, advanceTo, CORP_ID, CEO_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const STATION_HOME = 60003760;
const STATION_RALLY = 60009999;
const WORK_SYSTEM = 30000999;
const WORK_ANCHOR = 700001;
const ETA_MS = 10 * MINUTE;
const HOME_ETA_MS = 4 * MINUTE;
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
      const mover = movers.get(characterID);
      if (mover && mover.missionJourney) {
        mover.missionJourney = { ...mover.missionJourney, status: "returning" };
        mover.phase = "mission_waiting";
      }
      return { success: true };
    },
    dockAt(characterID, stationID) {
      const mover = movers.get(characterID);
      calls.dockAt = calls.dockAt || [];
      calls.dockAt.push({ characterID, stationID });
      mover.missionJourney = null;
      mover.phase = "docked";
      mover.stationID = stationID;
      return { success: true };
    },
    dockHome(characterID) {
      const mover = movers.get(characterID);
      mover.stationID = STATION_HOME;
      mover.phase = "docked";
      mover.missionJourney = { ...(mover.missionJourney || {}), status: "returned" };
      return mover;
    },
    saveFlight(characterID, patch) {
      calls.saveFlight.push({ characterID, patch: JSON.parse(JSON.stringify(patch)) });
      Object.assign(movers.get(characterID), patch);
      return { success: true };
    },
    timing: (characterID) => {
      const mover = movers.get(characterID);
      const homeward = mover && mover.missionJourney && mover.missionJourney.status === "returning";
      return { jumps: 2, etaMs: homeward ? HOME_ETA_MS : etaMs };
    },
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
      inProgress: null,
      onOp: null,
      // The window the op's hold cut: the pilot's pre-op work is over, its old point is no target (G6).
      lastWindow: { activity: "mining", cutByOp: "op" },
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



function pilot(harness) { return harness.roster[0].characterID; }
function startMiner(harness) {
  const id = pilot(harness);
  harness.flights.startTask(id, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  return id;
}

test("G1 the rally is two legs: home first (returnHome, no divert to the rally), the work point is left at once", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = startMiner(harness);
  const { opID, op } = draftAndCall(harness);
  assert.equal(op.attendees[id].rallyAtMs, harness.clock.nowMs, "the task is cut at the call: leaves at once");
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.returnHome.length, 1, "leg 1: one flight home from the work point");
  assert.equal(harness.flights.calls.returnHome[0].ownerID, WORK_OWNER(id));
  const toRally = [...harness.flights.calls.divert, ...harness.flights.calls.assign]
    .filter((entry) => entry.destination.anchorID === STATION_RALLY);
  assert.equal(toRally.length, 0, "no straight flight from the belt to the rally");
  const attendee = harness.ops.getOp(CORP_ID, opID).attendees[id];
  assert.equal(attendee.state, "travelling");
  assert.equal(attendee.rallyStage, "home");
  assert.equal(harness.flights.movers.get(id).opID, opID, "the pilot is on the op from leg 1 on");
});

test("G1 while leg 1 is flying the rally is not sent; once docked at home leg 2 is assigned to the rally", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = startMiner(harness);
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  advanceTo(harness, opID, harness.clock.nowMs + 2 * MINUTE);
  assert.equal(harness.flights.calls.assign.length, 0, "still flying home: no rally flight yet");
  assert.equal(harness.flights.calls.returnHome.length, 1, "leg 1 is ordered once, not every tick");
  harness.flights.dockHome(id);
  advanceTo(harness, opID, harness.clock.nowMs + 6 * MINUTE);
  assert.equal(harness.flights.calls.assign.length, 1, "leg 2: one flight to the rally");
  assert.deepEqual(harness.flights.calls.assign[0].request.destination, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  assert.equal(harness.flights.calls.assign[0].request.ownerID, WORK_OWNER(id));
  assert.equal(harness.flights.calls.dockAt.length, 1, "the finished home leg is berthed first");
  const attendee = harness.ops.getOp(CORP_ID, opID).attendees[id];
  assert.equal(attendee.rallyStage, "rally");
  assert.ok(attendee.rallyIssuedAtMs > 0);
});

test("G1 the pilot's sim hold is taken once (the window settle books the ore once; the op never settles or pays ore)", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = startMiner(harness);
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  harness.flights.dockHome(id);
  advanceTo(harness, opID, harness.clock.nowMs + 6 * MINUTE);
  assert.equal(harness.simulation.begun.length, 1, "one hold, one cut: nothing booked twice by the two legs");
});

test("G1 a pilot already docked at its station flies straight to the rally (no home leg)", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.returnHome.length, 0);
  assert.equal(harness.flights.calls.assign.length, 1);
});

test("G1 op ended during leg 1: the claim is released and the flight keeps going home", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = startMiner(harness);
  const { opID } = draftAndCall(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  const closed = harness.ops.closeOp({ ...harness.base, opID });
  assert.equal(closed.success, true, closed.errorMsg);
  advanceTo(harness, opID, harness.clock.nowMs + 5 * MINUTE);
  assert.equal(harness.flights.calls.assign.length, 0, "never sent on to the rally after the op ended");
  harness.flights.dockHome(id);
  advanceTo(harness, opID, harness.clock.nowMs + 6 * MINUTE);
  assert.equal(harness.flights.movers.get(id).opID, null, "the op claim is gone");
});

test("G1 ETA while on the home leg = rest of the home leg + planned flight home -> rally (Opus C1)", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = startMiner(harness);
  const asked = [];
  harness.flights.plannedTiming = (characterID, destination, from) => { asked.push({ characterID, destination, from }); return { etaMs: 7 * MINUTE }; };
  const { opID } = draftAndCall(harness);
  const t0 = harness.clock.nowMs;
  advanceTo(harness, opID, t0);
  const attendee = harness.ops.getOp(CORP_ID, opID).attendees[id];
  assert.equal(attendee.rallyStage, "home");
  const eta = harness.ops.rallyEtaWhileHome(harness.ops.getOp(CORP_ID, opID), attendee, t0);
  assert.equal(eta.homeRestSeconds, 4 * 60, "the flight's own home leg");
  assert.equal(eta.flightSeconds, 7 * 60, "home -> rally is priced from the home berth");
  assert.equal(eta.seconds, 11 * 60, "rest of the home leg + home -> rally");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].from.fromStationID, STATION_HOME);
  assert.deepEqual(asked[0].destination, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
});

test("G1 ETA while on the home leg: no home->rally price means unknown, never a guess", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  startMiner(harness);
  const { opID } = draftAndCall(harness);
  const t0 = harness.clock.nowMs;
  advanceTo(harness, opID, t0);
  const op = harness.ops.getOp(CORP_ID, opID);
  const eta = harness.ops.rallyEtaWhileHome(op, Object.values(op.attendees)[0], t0);
  assert.equal(eta.seconds, null);
  assert.equal(eta.homeRestSeconds, 4 * 60);
});

// ---- r2 (G1-2): a refused home leg falls back to the direct rally ----

test("G1-2 a home leg refused again and again falls back to the direct rally with the reason (never a retry for ever)", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = startMiner(harness);
  harness.flights.returnHome = (characterID, ownerID, at) => {
    harness.flights.calls.returnHome.push({ characterID, ownerID, at });
    return { success: false, errorMsg: "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE" };
  };
  const { opID } = draftAndCall(harness);
  for (let minute = 0; minute < 4; minute += 1) advanceTo(harness, opID, harness.clock.nowMs + MINUTE + 1);
  assert.equal(harness.flights.calls.assign.length, 0, "still retrying: not yet sent to the rally");
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].rallyStage === "rally", false);
  for (let minute = 0; minute < 3; minute += 1) advanceTo(harness, opID, harness.clock.nowMs + MINUTE + 1);
  const refused = harness.flights.calls.returnHome.length;
  assert.ok(refused <= 6, `bounded: ${refused} tries`);
  const toRally = [...harness.flights.calls.divert, ...harness.flights.calls.assign]
    .filter((entry) => (entry.destination || entry.request.destination).anchorID === STATION_RALLY);
  assert.equal(toRally.length, 1, "fell back: one direct flight to the rally");
  const attendee = harness.ops.getOp(CORP_ID, opID).attendees[id];
  assert.equal(attendee.rallyStage, "rally");
  assert.equal(attendee.rallyFallback, "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE", "the reason is kept");
});
