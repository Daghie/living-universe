"use strict";

require("./helpers/testEnv")();

// rally Batch 3 / G7: a roam op moves on the pilots' real flights (stop by stop), not on the op clock.
// The flights are sent to the next stop when the dwell ends, the leg ends when the flights have landed, and the
// clock stays the fallback for a pilot whose flight cannot be sent. No ship, cargo, ISK or ore is created or lost.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { JUMP_MS, WARP_MS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { buildOps, member, advanceTo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const PILOT_A = 90000010;
const PILOT_B = 90000011;
const FLIGHT_ETA = 11 * MINUTE;          // deliberately not JUMP_MS + WARP_MS
const anchorOf = (systemID) => systemID * 10 + 1;

function fakeFlights(opts = {}) {
  const movers = new Map();
  const calls = { assign: [], divert: [] };
  const moverOf = (row) => {
    if (!movers.has(row.characterID)) {
      movers.set(row.characterID, { characterID: row.characterID, flightID: `corp:${row.characterID}`, corpID: CORP_ID,
        currentSystemID: row.homeSystemID, stationID: row.homeStationID, phase: "docked", missionJourney: null, opID: null });
    }
    return movers.get(row.characterID);
  };
  const fly = (characterID, destination) => {
    movers.get(characterID).missionJourney = { destination: { ...destination }, status: "outbound" };
    return { success: true };
  };
  return {
    calls, movers,
    get: (id) => movers.get(id) || null,
    ensure: (row) => moverOf(row),
    assign(characterID, request) {
      calls.assign.push({ characterID, destination: { ...request.destination } });
      return fly(characterID, request.destination);
    },
    divert(characterID, owner, destination) {
      calls.divert.push({ characterID, destination: { ...destination } });
      if (opts.refuseDivertFor === characterID) return { success: false, errorMsg: "JOURNEY_ROUTE_UNAVAILABLE" };
      return fly(characterID, destination);
    },
    returnHome: () => ({ success: true }),
    claimOp: (id, opID) => { movers.get(id).opID = opID; return { success: true }; },
    clearOp: () => ({ success: true }),
    saveFlight: (id, patch) => { Object.assign(movers.get(id), patch); return { success: true }; },
    timing: () => ({ jumps: 1, etaMs: FLIGHT_ETA }),
    // the world: the journey lands
    land(characterID) {
      const mover = movers.get(characterID);
      const dest = mover.missionJourney.destination;
      mover.currentSystemID = dest.systemID; mover.stationID = dest.anchorID; mover.missionJourney.status = "arrived";
    },
  };
}

function roam(opts = {}) {
  const flights = fakeFlights(opts);
  const lines = [];
  const harness = buildOps({
    roster: [member(PILOT_A, "Pilot A"), member(PILOT_B, "Pilot B")],
    neighbours: (systemID) => [systemID + 1, systemID - 1], systemExists: () => true,
    corpFlights: flights, flightsEnabled: () => true,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error() {} },
    stagingStationOf: () => anchorOf(SYSTEM_ID), stationSystemOf: () => SYSTEM_ID,
    stationInSystem: (systemID) => anchorOf(systemID),
    simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }),
      beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true, data: { held: false } }) },
  });
  const created = harness.ops.create({ ...harness.base, type: "roam", stagingSystemID: SYSTEM_ID, roamLength: 3, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  assert.equal(harness.ops.callOp({ ...harness.base, opID }).success, true);
  // the rally flights land, the roam starts
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  for (const id of [PILOT_A, PILOT_B]) flights.land(id);
  advanceTo(harness, opID, harness.clock.nowMs + FLIGHT_ETA + MINUTE);
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "running", `roam running: ${JSON.stringify(lines)}`);
  return { harness, flights, lines, opID };
}

const dwellEnd = (harness, opID) => Number(harness.ops.getOp(CORP_ID, opID).route.dwellUntilMs);

test("G7: when the dwell ends each pilot's flight is sent to the next stop; the leg is the flight's route time", () => {
  const { harness, flights, opID } = roam();
  const before = flights.calls.divert.length;
  const at = dwellEnd(harness, opID);
  advanceTo(harness, opID, at + 1000);
  const route = harness.ops.getOp(CORP_ID, opID).route;
  assert.equal(route.phase, "jump");
  const sent = flights.calls.divert.slice(before);
  assert.deepEqual(sent.map((c) => c.characterID).sort(), [PILOT_A, PILOT_B]);
  for (const call of sent) assert.deepEqual(call.destination, { systemID: route.systemIDs[1], anchorID: anchorOf(route.systemIDs[1]) });
  assert.equal(route.legArrivesAtMs, at + 1000 + FLIGHT_ETA, "the leg ends at the flight's ETA, not the clock's JUMP+WARP");
  assert.notEqual(FLIGHT_ETA, JUMP_MS + WARP_MS);
});

test("G7: the roam never arrives before its flights land; it moves on the minute they land", () => {
  const { harness, flights, opID } = roam();
  advanceTo(harness, opID, dwellEnd(harness, opID) + 1000);
  const leg = harness.ops.getOp(CORP_ID, opID).route;
  // past the ETA, but the flights are still flying: the roam waits (no invented arrival)
  advanceTo(harness, opID, leg.legArrivesAtMs + MINUTE);
  assert.equal(harness.ops.getOp(CORP_ID, opID).route.phase, "jump", "flights still in the air -> still jumping");
  flights.land(PILOT_A);
  advanceTo(harness, opID, harness.clock.nowMs + 2 * MINUTE);
  assert.equal(harness.ops.getOp(CORP_ID, opID).route.phase, "jump", "one of two landed -> still jumping");
  flights.land(PILOT_B);
  advanceTo(harness, opID, harness.clock.nowMs + 2 * MINUTE);
  const route = harness.ops.getOp(CORP_ID, opID).route;
  assert.equal(route.phase, "dwell");
  assert.equal(route.index, 1);
  assert.equal(route.legFlights, undefined, "the leg's flight record is cleared on arrival");
});

test("G7: custody - the legs claim, create and release nothing; every pilot is still staged on the op", () => {
  const { harness, flights, opID } = roam();
  const assignsBefore = flights.calls.assign.length;
  advanceTo(harness, opID, dwellEnd(harness, opID) + 1000);
  for (const id of [PILOT_A, PILOT_B]) flights.land(id);
  advanceTo(harness, opID, harness.clock.nowMs + FLIGHT_ETA + MINUTE);
  assert.equal(flights.calls.assign.length, assignsBefore, "legs divert the journey in hand; no new journey is assigned");
  const op = harness.ops.getOp(CORP_ID, opID);
  for (const id of [PILOT_A, PILOT_B]) {
    assert.equal(op.attendees[id].state, "staged");
    assert.equal(flights.movers.get(id).opID, op.opID, "the flight keeps the op's own claim");
  }
});

test("G7: a pilot whose flight cannot be sent keeps the clock leg (fallback); the op is not frozen", () => {
  const { harness, flights, lines, opID } = roam({ refuseDivertFor: PILOT_B });
  const at = dwellEnd(harness, opID);
  advanceTo(harness, opID, at + 1000);
  const route = harness.ops.getOp(CORP_ID, opID).route;
  assert.deepEqual(Object.keys(route.legFlights), [String(PILOT_A)], "only the sent flight is waited for");
  assert.ok(lines.some((line) => line.includes("not sent") && line.includes(String(PILOT_B))), "the refusal is logged");
  flights.land(PILOT_A);
  advanceTo(harness, opID, route.legArrivesAtMs + MINUTE);
  assert.equal(harness.ops.getOp(CORP_ID, opID).route.phase, "dwell");
});

test("G7: flights that never land do not freeze the roam for ever (30-minute grace, logged)", () => {
  const { harness, lines, opID } = roam();
  advanceTo(harness, opID, dwellEnd(harness, opID) + 1000);
  const route = harness.ops.getOp(CORP_ID, opID).route;
  for (let at = route.legArrivesAtMs; at < route.legDeadlineMs + MINUTE; at += MINUTE) advanceTo(harness, opID, at);
  advanceTo(harness, opID, route.legDeadlineMs + 2 * MINUTE);
  assert.equal(harness.ops.getOp(CORP_ID, opID).route.phase, "dwell");
  assert.ok(lines.some((line) => line.includes("roam leg flights late")));
});
