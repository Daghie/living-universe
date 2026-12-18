"use strict";

require("./helpers/testEnv")();

// pt1-rally G2: the op rally anchor must be in the STAGING system.
// Dev 27107ea6d: stagingStationOf = the corp office closest to the staging system (any system) but rallyDestination
// pairs it with the STAGING systemID; the journey looks the anchor up only in that system, so a flight to an office
// in a neighbour system is refused (JOURNEY_ROUTE_UNAVAILABLE) and the op logs "rally flight waits" every 60 s for ever.
// The fake flights below refuse exactly like the journey: an anchor that is not in destination.systemID.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { buildOps, member, advanceTo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const NEIGHBOUR = 30000143;
const OFFICE_STATION = 60001111;   // the corp's nearest office, in the NEIGHBOUR system
const LOCAL_STATION = 60002222;    // a station of the staging system
const GATE = 50003333;             // a stargate of the staging system (the system has no station, no belt)
const STATION_SYSTEM = { [OFFICE_STATION]: NEIGHBOUR, [LOCAL_STATION]: SYSTEM_ID };
const ANCHOR_SYSTEM = { ...STATION_SYSTEM, [GATE]: SYSTEM_ID };

function strictFlights(roster) {
  const movers = new Map();
  const calls = { assign: [] };
  const moverOf = (row) => {
    if (!movers.has(row.characterID)) {
      movers.set(row.characterID, { characterID: row.characterID, flightID: `corp:${row.characterID}`, corpID: CORP_ID,
        currentSystemID: row.homeSystemID, stationID: row.homeStationID, phase: "docked", missionJourney: null, opID: null });
    }
    return movers.get(row.characterID);
  };
  return {
    calls, movers,
    get: (id) => movers.get(id) || null,
    ensure: (row) => moverOf(row),
    assign(characterID, request, at) {
      calls.assign.push(JSON.parse(JSON.stringify(request)));
      // The journey's anchor lookup (livingMissionTravel.getAnchor): the anchor must be in destination.systemID.
      if (ANCHOR_SYSTEM[request.destination.anchorID] !== request.destination.systemID) {
        return { success: false, errorMsg: "JOURNEY_ROUTE_UNAVAILABLE" };
      }
      const mover = movers.get(characterID);
      mover.missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound" };
      return { success: true };
    },
    divert: () => ({ success: false, errorMsg: "JOURNEY_NOT_OWNED" }),
    returnHome: () => ({ success: true }),
    claimOp: () => ({ success: true }),
    clearOp: () => ({ success: true }),
    saveFlight: (id, patch) => { Object.assign(movers.get(id), patch); return { success: true }; },
    timing: () => ({ jumps: 1, etaMs: 5 * MINUTE }),
  };
}

function harnessWith(extraDeps) {
  const roster = [member(90000010, "Pilot Ten")];
  const flights = strictFlights(roster);
  const harness = buildOps({
    roster,
    corpFlights: flights,
    flightsEnabled: () => true,
    stagingStationOf: () => OFFICE_STATION,       // what production's office lookup answers: a neighbour system's office
    simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }),
      beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true, data: { held: false } }) },
    ...extraDeps,
  });
  return { ...harness, flights, roster };
}

function callOp(harness) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return opID;
}

test("G2: the nearest office is in a neighbour system -> the rally is a station OF the staging system, the flight is issued", () => {
  const harness = harnessWith({
    stationSystemOf: (stationID) => STATION_SYSTEM[stationID] || 0,
    stationInSystem: (systemID) => (systemID === SYSTEM_ID ? LOCAL_STATION : 0),
  });
  const opID = callOp(harness);
  const result = advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length, 1, "the rally flight was sent");
  assert.deepEqual(harness.flights.calls.assign[0].destination, { systemID: SYSTEM_ID, anchorID: LOCAL_STATION });
  const attendee = result.data.op.attendees[harness.roster[0].characterID];
  assert.ok(attendee.rallyIssuedAtMs, "the rally is issued (no 'waits' loop)");
  assert.ok(!attendee.rallyError, `no rally error: ${attendee.rallyError}`);
});

test("G2: the office is IN the staging system -> it stays the rally (nothing changes for the normal case)", () => {
  const harness = harnessWith({
    stagingStationOf: () => LOCAL_STATION,
    stationSystemOf: (stationID) => STATION_SYSTEM[stationID] || 0,
    stationInSystem: () => 0,
  });
  const opID = callOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.deepEqual(harness.flights.calls.assign[0].destination, { systemID: SYSTEM_ID, anchorID: LOCAL_STATION });
});

test("F1: a fleet op in a system with no station and no belt (office in a neighbour system) -> the rally is the system's stargate, the flight is issued (red on 53c432656: waits for ever)", () => {
  const harness = harnessWith({
    stationSystemOf: (stationID) => STATION_SYSTEM[stationID] || 0,
    stationInSystem: () => 0,
    fallbackAnchorInSystem: (systemID) => (systemID === SYSTEM_ID ? GATE : 0),
  });
  const opID = callOp(harness);
  const result = advanceTo(harness, opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length, 1, "the rally flight was sent");
  assert.deepEqual(harness.flights.calls.assign[0].destination, { systemID: SYSTEM_ID, anchorID: GATE });
  assert.ok(!result.data.op.attendees[harness.roster[0].characterID].rallyError);
});

test("F1: a station of the system still beats the stargate fallback", () => {
  const harness = harnessWith({
    stationSystemOf: (stationID) => STATION_SYSTEM[stationID] || 0,
    stationInSystem: () => LOCAL_STATION,
    fallbackAnchorInSystem: () => GATE,
  });
  const opID = callOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  assert.deepEqual(harness.flights.calls.assign[0].destination, { systemID: SYSTEM_ID, anchorID: LOCAL_STATION });
});

test("F1 production wiring: fallbackAnchorInSystem reads the stargates, then the belts, of the system", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "wiring.js"), "utf8");
  const at = src.indexOf("fallbackAnchorInSystem: (systemID) =>");
  assert.ok(at > 0, "fallbackAnchorInSystem is wired");
  const body = src.slice(at, at + 700);
  assert.match(body, /getStargatesForSystem/);
  assert.match(body, /getAsteroidBeltsForSystem/);
});

test("G2: production wiring passes stationSystemOf and stationInSystem to the ops (a unit dep production never wires proves nothing)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "wiring.js"), "utf8");
  const at = src.indexOf("stagingStationOf: (op) =>");
  assert.ok(at > 0, "stagingStationOf is wired");
  const near = src.slice(Math.max(0, at - 900), at);
  assert.match(near, /stationSystemOf:\s*\(stationID\)/, "stationSystemOf wired beside stagingStationOf");
  assert.match(near, /stationInSystem:\s*\(systemID\)/, "stationInSystem wired beside stagingStationOf");
  assert.match(near, /worldData\.getStationByID/);
  assert.match(near, /worldData\.getStationsForSystem/);
});
