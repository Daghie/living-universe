"use strict";

require("./helpers/testEnv")();

// Rally batch 1 follow-up rows (Opus FINAL FINAL-rally-b1-20261215): three guards the batch had no committed row for.
// Each row fails when its hunk is reverted (shown in the commit message). Custody: no flight claimed twice, no claim
// of another OPEN op cleared, no ship moves on a clear/retry.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, advanceTo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const STATION_RALLY = 60009999;
const ETA_MS = 5 * MINUTE;
const MAP = { neighbours: (systemID) => [systemID + 1, systemID - 1], systemExists: () => true };

function fakeFlights(options = {}) {
  const movers = new Map();
  const saved = new Map(); // the saved flight rows (survive an unload)
  const calls = { assign: [], divert: [], clearOp: [] };
  const flights = {
    movers, saved, calls, divertFails: options.divertFails || 0,
    get: (id) => movers.get(id) || null,
    ensure(row) {
      let mover = movers.get(row.characterID);
      if (!mover) {
        mover = saved.has(row.characterID) ? JSON.parse(saved.get(row.characterID)) : {
          characterID: row.characterID, flightID: `corp:${row.characterID}`, corpID: CORP_ID,
          currentSystemID: row.homeSystemID, stationID: row.homeStationID, phase: "docked",
          materialized: false, missionJourney: null, intent: null, opID: null, nextTransitionAtMs: 0,
        };
        movers.set(row.characterID, mover);
      }
      return mover;
    },
    persist(id) { saved.set(id, JSON.stringify(movers.get(id))); },
    unload(id) { flights.persist(id); movers.delete(id); },
    claimOp(id, opID) {
      const mover = movers.get(id);
      if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
      if (mover.opID && String(mover.opID) !== String(opID)) return { success: false, errorMsg: "CORP_FLIGHT_IN_OTHER_OP" };
      mover.opID = opID; flights.persist(id);
      return { success: true };
    },
    clearOp(id) {
      const mover = movers.get(id);
      if (!mover) return { success: false, errorMsg: "CORP_FLIGHT_UNKNOWN" };
      calls.clearOp.push(id); mover.opID = null; flights.persist(id);
      return { success: true };
    },
    assign(id, request, at) {
      const mover = movers.get(id);
      calls.assign.push({ id, request: JSON.parse(JSON.stringify(request)), at });
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound" };
      mover.phase = "mission_waiting"; flights.persist(id);
      return { success: true };
    },
    divert(id, ownerID, destination, at) {
      calls.divert.push({ id, ownerID, destination: { ...destination }, at });
      if (flights.divertFails > 0) { flights.divertFails -= 1; return { success: false, errorMsg: "JOURNEY_NOT_OWNED" }; }
      const mover = movers.get(id);
      mover.missionJourney = { ...mover.missionJourney, destination: { ...destination }, status: "outbound" };
      flights.persist(id);
      return { success: true };
    },
    returnHome: () => ({ success: true }),
    saveFlight(id, patch) { Object.assign(movers.get(id), patch); flights.persist(id); return { success: true }; },
    timing: () => ({ jumps: 2, etaMs: ETA_MS }),
    land(id, systemID = SYSTEM_ID) {
      const mover = movers.get(id);
      mover.stationID = STATION_RALLY; mover.currentSystemID = systemID; mover.phase = "docked";
      mover.missionJourney = { ...(mover.missionJourney || {}), destination: { systemID, anchorID: STATION_RALLY }, status: "arrived" };
      flights.persist(id);
    },
  };
  return flights;
}

const idleSim = (extra = {}) => ({
  ended: [],
  describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }),
  beginOp: () => ({ success: true, data: { cutAtMs: 0 } }),
  endOp(characterID, opID) { this.ended.push({ characterID, opID }); return { success: true, data: { held: false } }; },
  ...extra,
});

function build(options = {}) {
  const roster = options.roster || [member(90000010, "Pilot Ten")];
  const flights = options.flights || fakeFlights(options);
  const lines = [];
  const log = { info: (text) => lines.push(`INFO ${text}`), warn: (text) => lines.push(`WARN ${text}`), error: (text) => lines.push(`ERROR ${text}`) };
  const simulation = options.simulation || idleSim();
  const harness = buildOps({
    roster, corpFlights: flights, flightsEnabled: () => true, stagingStationOf: () => STATION_RALLY,
    simulation, log, ...MAP, ...(options.deps || {}), ...(options.repo ? { repo: options.repo, startMs: options.startMs } : {}),
  });
  return { ...harness, flights, lines, simulation };
}

function call(harness, request = {}) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0, ...request });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return { opID, called };
}

function step(harness, opID, minutes) {
  let result = null;
  for (let i = 0; i < minutes; i += 1) result = advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  return result;
}

function reachRunning(harness, opID, ids) {
  advanceTo(harness, opID, harness.clock.nowMs);
  for (const id of ids) harness.flights.land(id);
  step(harness, opID, 7); // past the ETA the flight gave (5 min): the op then checks the flight is really there
  assert.equal(harness.ops.getOp(CORP_ID, opID).status, "running");
}

function closeAndFinish(harness, opID) {
  const closed = harness.ops.closeOp({ ...harness.base, opID });
  assert.equal(closed.success, true, closed.errorMsg);
  for (let i = 0; i < 8; i += 1) advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
}


test("custody: op A ending never touches a flight now claimed by OPEN op B", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const a = call(harness);
  reachRunning(harness, a.opID, [id]);
  const b = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  const bID = b.data.op.opID;
  harness.flights.get(id).opID = bID;
  harness.flights.persist(id);
  const moves = harness.flights.calls.assign.length + harness.flights.calls.divert.length;
  closeAndFinish(harness, a.opID);
  assert.equal(String(harness.flights.get(id).opID), String(bID), "B keeps its claim");
  assert.equal(harness.flights.calls.clearOp.length, 0, "no claim cleared");
  assert.equal(harness.flights.calls.assign.length + harness.flights.calls.divert.length, moves, "A's end sent no flight order");
});

test("nextSerial boundary: an own-corp claim id == nextSerial (never issued) stays held, nothing cleared", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  const opID = created.data.op.opID; // serial 1 -> nextSerial 2
  const ghost = `${CORP_ID}-2`;
  harness.flights.ensure(harness.roster[0]).opID = ghost;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(harness.flights.get(id).opID, ghost, "never-issued id is not stale");
  assert.equal(harness.flights.calls.clearOp.length, 0);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].rallyError, "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP");
});

test("B3 a refused belt-order divert is retried: the pilot is sent again and reaches the belt", () => {
  const BELT = 40009001;
  const MINER = { ...member(90000010, "Miner Ten", "miner", 32880), state: "active" };
  const ladder = { miner: [{ index: 0, hullTypeID: 32880, modules: [], charges: [] }] };
  const harness = build({ roster: [MINER], deps: { ladders: { isAvailable: () => true, getLadder: (role) => ladder[role] || [],
    listCareers: () => ["miner"], listHullDoctrines: () => [{ doctrine: { doctrineID: "d1", shipTypeID: 32880 }, careerRole: "miner" }] }, belts: (systemID) => (systemID === SYSTEM_ID ? [{ itemID: BELT, itemName: "Belt" }] : []),
    typeVolume: () => 0.1, oreValue: () => 20 } });
  const id = MINER.characterID;
  const created = harness.ops.create({ ...harness.base, type: "mining", stagingSystemID: SYSTEM_ID });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, JSON.stringify(called) + JSON.stringify(harness.lines));
  reachRunning(harness, opID, [id]);
  harness.flights.divertFails = 1;
  const sent = harness.ops.orderSquad({ ...harness.base, opID, squadID: "miner", order: "mine", beltID: BELT });
  assert.equal(sent.success, true, sent.errorMsg);
  assert.equal(harness.flights.calls.divert.length, 1, "the first belt divert was refused");
  step(harness, opID, 3);
  assert.ok(harness.flights.calls.divert.length >= 2, "the belt order was sent again");
  assert.equal(harness.flights.calls.divert.at(-1).destination.anchorID, BELT);
});
