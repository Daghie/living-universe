"use strict";

require("./helpers/testEnv")();

// Rally batch 2a, G6 (audit 15 Dec): at op end a pilot is released properly. Its pre-op work window was cut by the op's
// hold, so it is NOT sent back to the old belt: it flies HOME (journeys.returnHome / assign to its station) from where it
// is, stays "returning" until the flight is really docked, and only then is booked home (hold released).
// RED on an earlier dev build: the release diverts to the saved pre-op belt and books "home" at once.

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


function reachRally(harness, opID, characterID) {
  harness.flights.startTask(characterID, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  advanceTo(harness, opID, harness.clock.nowMs + 1000);
  harness.flights.dockHome(characterID); // G1 leg 1: home first, then the rally
  advanceTo(harness, opID, harness.clock.nowMs + 5 * MINUTE);
  harness.flights.arrive(characterID, { systemID: SYSTEM_ID, anchorID: STATION_RALLY });
  harness.flights.dockAtRally(characterID);
  return advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
}

test("G6 op end: a pilot whose work window the op cut flies HOME, not back to the old belt", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const memberRow = harness.roster[0];
  const id = memberRow.characterID;
  harness.flights.startTask(id, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  const { opID } = draftAndCall(harness);
  reachRally(harness, opID, id);
  const divertsBefore = harness.flights.calls.divert.length;
  const homeBefore = harness.flights.calls.returnHome.length;
  const closed = harness.ops.closeOp({ ...harness.base, opID });
  assert.equal(closed.success, true, closed.errorMsg);
  advanceTo(harness, opID, harness.clock.nowMs);
  const toOldBelt = harness.flights.calls.divert.slice(divertsBefore)
    .filter((entry) => entry.destination.systemID === WORK_SYSTEM && entry.destination.anchorID === WORK_ANCHOR);
  assert.equal(toOldBelt.length, 0, "the op's cut window's belt is not a target");
  const homes = harness.flights.calls.returnHome.slice(homeBefore);
  assert.equal(homes.length, 1, "released: one flight home from where the pilot is");
  assert.equal(homes[0].ownerID, WORK_OWNER(id));
});

test("G6 op end: the pilot stays 'returning' until its flight is docked, then is booked home", () => {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = harness.roster[0].characterID;
  harness.flights.startTask(id, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  const { opID } = draftAndCall(harness);
  reachRally(harness, opID, id);
  harness.ops.closeOp({ ...harness.base, opID });
  const t0 = harness.clock.nowMs;
  const ended = advanceTo(harness, opID, t0);
  const attendee = ended.data.op.attendees[id];
  assert.equal(attendee.state, "returning", "the flight is still flying: not home yet");
  assert.equal(attendee.returnArrivesAtMs, t0 + HOME_ETA_MS, "the ETA home is the flight's own");
  const mid = advanceTo(harness, opID, t0 + HOME_ETA_MS + 1);
  assert.equal(mid.data.op.attendees[id].state, "returning", "the op never invents the landing: the flight is not docked");
  harness.flights.dockHome(id);
  const landed = advanceTo(harness, opID, t0 + HOME_ETA_MS + 2 * MINUTE);
  const done = landed.data && landed.data.op ? landed.data.op.attendees[id] : null;
  assert.ok(!done || done.state === "home", "docked: booked home");
});

// ---- r2 (G6-1): a released pilot whose flight ARRIVED at home is docked and booked home ----

function releasedAwayFromHome() {
  const harness = buildHarness({ simulation: fakeSimulation(0) });
  const id = harness.roster[0].characterID;
  harness.flights.startTask(id, { systemID: WORK_SYSTEM, anchorID: WORK_ANCHOR });
  const { opID } = draftAndCall(harness);
  reachRally(harness, opID, id);
  harness.ops.closeOp({ ...harness.base, opID });
  const t0 = harness.clock.nowMs;
  advanceTo(harness, opID, t0);
  return { harness, id, opID, t0 };
}

test("G6-1 a released pilot whose home leg ARRIVED at its station (never 'docked') is docked there and booked home", () => {
  const { harness, id, opID, t0 } = releasedAwayFromHome();
  const mover = harness.flights.movers.get(id);
  const docks = [];
  harness.flights.dockAt = (characterID, stationID) => {
    docks.push(stationID);
    mover.missionJourney = null; mover.phase = "docked"; mover.stationID = stationID;
    return { success: true };
  };
  mover.currentSystemID = SYSTEM_ID;
  mover.phase = "mission_holding";
  mover.missionJourney = { ...mover.missionJourney, destination: { systemID: SYSTEM_ID, anchorID: STATION_HOME }, status: "arrived" };
  const landed = advanceTo(harness, opID, t0 + HOME_ETA_MS + 2 * MINUTE);
  assert.deepEqual(docks, [STATION_HOME], "docked at home, once");
  assert.equal(mover.phase, "docked");
  const done = landed.data && landed.data.op ? landed.data.op.attendees[id] : null;
  assert.ok(!done || done.state === "home", "booked home");
});

test("G6-1 a released pilot that never docks is booked home after a bounded wait (not 'returning' for ever)", () => {
  const { harness, id, opID, t0 } = releasedAwayFromHome();
  let landed = null;
  for (let minute = 1; minute <= 40; minute += 1) landed = advanceTo(harness, opID, t0 + minute * (MINUTE + 1) + HOME_ETA_MS);
  const done = landed.data && landed.data.op ? landed.data.op.attendees[id] : null;
  assert.ok(!done || done.state === "home", `booked home, state ${done && done.state}`);
});
