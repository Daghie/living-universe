"use strict";

require("./helpers/testEnv")();

// Rally F3 (Opus FINAL follow-up): a flight ISSUED but never ARRIVING must not hold the op in rallying for ever.
// Bound: twice the flight's own planned time, at least 10 minutes. Then the pilot leaves the op (its own claim is released,
// nothing is lost or duplicated), the op starts without it, with an event line.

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
    timing: () => ({ jumps: 2, etaMs: options.etaMs || ETA_MS }),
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



test("F3 an issued rally flight that never arrives: after 2x its planned time (min 10 min) the op starts without the pilot, with an event line", () => {
  const harness = build({ roster: [member(90000010, "Pilot Ten"), member(90000011, "Pilot Eleven")] });
  const [fine, lost] = [90000010, 90000011];
  const { opID } = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  harness.flights.land(fine);
  step(harness, opID, 6);
  assert.equal(harness.ops.getOp(CORP_ID, opID).status, "rallying", "still waiting for the pilot whose flight is in the air");
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[fine].state, "staged");
  step(harness, opID, 8); // 14 min after the issue: past the 10 min bound (planned 5 min x 2)
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "running", "the op starts without the late pilot");
  assert.notEqual(op.attendees[lost].state, "travelling");
  assert.ok(op.events.some((entry) => entry.text.includes("did not reach the rally") && entry.text.includes("goes on without")), JSON.stringify(op.events));
  assert.ok(harness.lines.some((l) => l.includes(`${lost} leaves the op`)), "the log names the pilot");
  step(harness, opID, 3);
  assert.equal(harness.flights.get(lost).opID, null, "the pilot's own claim is released when it leaves");
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[fine].state, "staged", "the pilot that arrived is untouched");
});

test("F3 a flight that arrives inside the bound is not ejected", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const { opID } = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  step(harness, opID, 9);
  harness.flights.land(id);
  step(harness, opID, 3);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.attendees[id].state, "staged");
  assert.equal(op.status, "running");
});

test("F3 the Squads card of the pilot that was given up on names the reason", () => {
  const harness = build();
  const { opID } = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  step(harness, opID, 12);
  const shown = harness.ops.describe({ corporationID: CORP_ID, characterID: harness.base.requestedByCharacterID }).data.ops[0].attendees[0];
  assert.match(shown.presence.text, /^Left op: flight did not arrive/);
});

test("Join R3: the 10-minute floor - a flight planned for 1 minute that is late is not given up on before 10 minutes", () => {
  const harness = build({ etaMs: MINUTE });
  const id = harness.roster[0].characterID;
  const { opID } = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  step(harness, opID, 6); // 2 x planned = 2 min would already be over; the floor keeps the pilot to 10 min
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "still waiting at 6 min");
  step(harness, opID, 6);
  assert.notEqual(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "given up on after the floor");
});

test("F3 a belt order sends the flight again: the late limit counts from the order, not from the first rally", () => {
  const BELT = 40009001;
  const MINER = { ...member(90000010, "Miner Ten", "miner", 32880), state: "active" };
  const ladder = { miner: [{ index: 0, hullTypeID: 32880, modules: [], charges: [] }] };
  const harness = build({ roster: [MINER], deps: { ladders: { isAvailable: () => true, getLadder: (role) => ladder[role] || [],
    listCareers: () => ["miner"], listHullDoctrines: () => [{ doctrine: { doctrineID: "d1", shipTypeID: 32880 }, careerRole: "miner" }] },
  belts: (systemID) => (systemID === SYSTEM_ID ? [{ itemID: BELT, itemName: "Belt" }] : []), typeVolume: () => 0.1, oreValue: () => 20 } });
  const id = MINER.characterID;
  const created = harness.ops.create({ ...harness.base, type: "mining", stagingSystemID: SYSTEM_ID });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  assert.equal(harness.ops.callOp({ ...harness.base, opID }).success, true);
  reachRunning(harness, opID, [id]);
  step(harness, opID, 20);
  const sent = harness.ops.orderSquad({ ...harness.base, opID, squadID: "miner", order: "mine", beltID: BELT });
  assert.equal(sent.success, true, sent.errorMsg);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling");
  step(harness, opID, 8);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "inside the bound (10 min) it still waits");
  step(harness, opID, 4); // the flight never lands: 12 min after the order
  assert.notEqual(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "it leaves the op like any late flight");
});

test("F3 a fleet op that moves sends its flights again: the late limit counts from the move, not from the first rally", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const { opID } = call(harness);
  reachRunning(harness, opID, [id]);
  step(harness, opID, 40); // running for 40 minutes
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: SYSTEM_ID + 1 });
  assert.equal(moved.success, true, moved.errorMsg);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling");
  step(harness, opID, 8);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "inside the bound (10 min) it still waits");
  step(harness, opID, 4); // the flight never lands: 12 min after the move
  assert.notEqual(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "travelling", "it leaves the op like any late flight");
});
