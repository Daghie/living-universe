"use strict";

require("./helpers/testEnv")();

// Rally batch 1 (owner playtest 15 Dec item 6/8/9; AUDIT-rally-20261215 B1/B2/B3/G5/G10 + diagnostics).
// RED first on 7545cd5ef. Custody rows: no flight is claimed twice, no claim of ANOTHER op is cleared, no ship moves
// on a clear / retry / start-without.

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
    simulation, log, ...MAP, ...(options.repo ? { repo: options.repo, startMs: options.startMs } : {}),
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

function described(harness, index = 0) {
  const result = harness.ops.describe({ corporationID: CORP_ID, characterID: harness.base.requestedByCharacterID });
  assert.equal(result.success, true, result.errorMsg);
  return result.data.ops[0].attendees[index];
}

// ---------------------------------------------------------------- B1

test("B1.1 an op that ends while the member's flight is unloaded still clears the claim on the saved row", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const a = call(harness);
  reachRunning(harness, a.opID, [id]);
  assert.equal(String(harness.flights.get(id).opID), String(a.opID), "the op holds the flight");
  harness.flights.unload(id);
  closeAndFinish(harness, a.opID);
  const row = JSON.parse(harness.flights.saved.get(id));
  assert.equal(row.opID || null, null, "the saved row no longer names the closed op");
});

test("B1.2 a claim left by a CLOSED op is cleared; the next op's rally is issued and claims the flight", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const a = call(harness);
  reachRunning(harness, a.opID, [id]);
  closeAndFinish(harness, a.opID);
  const gone = harness.ops.getOp(CORP_ID, a.opID);
  assert.ok(!gone || !["rallying", "running", "returning"].includes(gone.status), "the finished op is closed or already pruned from the row");
  harness.flights.get(id).opID = a.opID; // the stale claim a restart left behind
  harness.flights.persist(id);
  const before = harness.flights.calls.assign.length + harness.flights.calls.divert.length;
  const b = call(harness);
  advanceTo(harness, b.opID, harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length + harness.flights.calls.divert.length, before + 1, "the rally flight is sent");
  assert.equal(String(harness.flights.get(id).opID), String(b.opID), "the new op owns the claim");
  assert.ok(harness.lines.some((line) => /stale claim .* cleared/.test(line) && line.includes(String(a.opID))), harness.lines.join("\n"));
});

test("B1.4 the owner's shape: the claim names an op that is ABSENT from the saved row (closed and pruned, id below the corp's next serial)", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const a = call(harness);
  reachRunning(harness, a.opID, [id]);
  closeAndFinish(harness, a.opID);
  assert.equal(harness.ops.getOp(CORP_ID, a.opID), null, "op A is gone from the row");
  harness.flights.get(id).opID = a.opID;
  harness.flights.persist(id);
  const b = call(harness);
  advanceTo(harness, b.opID, harness.clock.nowMs);
  assert.equal(String(harness.flights.get(id).opID), String(b.opID), "the pruned op's claim no longer blocks the next op");
});

test("B1.3 a claim of an OPEN op is never cleared: the member is refused at the call, with the holder op in the reason", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const open = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  const mover = harness.flights.ensure(harness.roster[0]);
  mover.opID = open.data.op.opID;
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  const called = harness.ops.callOp({ ...harness.base, opID: created.data.op.opID });
  const refusedList = (called.data && called.data.refused) || [];
  const refusal = refusedList.find((entry) => entry.characterID === id);
  assert.ok(refusal, "the member is refused at the call, not drafted into a rally that cannot fly");
  assert.match(refusal.reason, /held by op/);
  assert.match(refusal.reason, new RegExp(String(open.data.op.opID)));
  assert.equal(String(harness.flights.get(id).opID), String(open.data.op.opID), "the open op's claim is untouched");
  assert.equal(harness.flights.calls.clearOp.length, 0);
});

// ---------------------------------------------------------------- B2

test("B2 one pilot that cannot fly does not hold the op in rallying: after the bound it starts without it, with an event line", () => {
  const stuck = member(90000010, "Pilot Ten");
  const fine = member(90000011, "Pilot Eleven");
  const harness = build({ roster: [stuck, fine] });
  // 98000001-99 is not an op of this corp: the claim cannot be judged stale, so the flight refuses every retry.
  harness.flights.ensure(stuck).opID = "98000001-99";
  const { opID } = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  harness.flights.land(fine.characterID);
  step(harness, opID, 5);
  assert.equal(harness.ops.getOp(CORP_ID, opID).status, "rallying", "inside the bound the op still waits");
  step(harness, opID, 8);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "running", "the op starts without the stuck pilot");
  assert.notEqual(op.attendees[stuck.characterID].state, "travelling");
  assert.equal(op.attendees[fine.characterID].state, "staged");
  assert.ok(op.events.some((entry) => /Pilot Ten/.test(entry.text) && /without|could not|cannot/i.test(entry.text) && /another op|98000001-99/i.test(entry.text)),
    JSON.stringify(op.events));
  // custody: the other op's claim stays, no flight order was sent for the stuck pilot, the sim hold is let go.
  assert.equal(harness.flights.get(stuck.characterID).opID, "98000001-99");
  assert.equal(harness.flights.calls.clearOp.length, 0);
  assert.equal(harness.flights.calls.assign.filter((entry) => entry.id === stuck.characterID).length, 0);
  step(harness, opID, 3);
  assert.ok(harness.simulation.ended.some((entry) => entry.characterID === stuck.characterID && entry.opID === opID), "its work hold is released");
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[stuck.characterID].state, "home");
});

// ---------------------------------------------------------------- B3

test("B3 a refused staging-move divert is retried, not dropped: the pilot reaches the new rally", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  const { opID } = call(harness);
  reachRunning(harness, opID, [id]);
  harness.flights.divertFails = 1;
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: SYSTEM_ID + 1 });
  assert.equal(moved.success, true, moved.errorMsg);
  assert.equal(harness.flights.calls.divert.length, 1, "the first divert was refused");
  step(harness, opID, 3);
  assert.ok(harness.flights.calls.divert.length >= 2, "the divert was sent again");
  assert.equal(harness.flights.calls.divert.at(-1).destination.systemID, SYSTEM_ID + 1);
  harness.flights.land(id, SYSTEM_ID + 1);
  step(harness, opID, 3);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[id].state, "staged", "reached the new rally");
});

// ---------------------------------------------------------------- G5

test("G5 the Squads ETA shows why the flight cannot go, not a bare 'being ordered'", () => {
  const harness = build();
  const id = harness.roster[0].characterID;
  harness.flights.ensure(harness.roster[0]).opID = "98000001-99";
  const { opID } = call(harness);
  advanceTo(harness, opID, harness.clock.nowMs);
  const attendee = described(harness);
  assert.equal(attendee.eta.kind, "unknown");
  assert.match(attendee.eta.why, /another op/i);
  assert.doesNotMatch(attendee.eta.why, /being ordered/);
  assert.equal(attendee.characterID, id);
});

// ---------------------------------------------------------------- G10

test("G10 a staged pilot is not shown as late while the career admission waits", () => {
  const first = build();
  const id = first.roster[0].characterID;
  const { opID } = call(first);
  reachRunning(first, opID, [id]);
  assert.equal(first.ops.getOp(CORP_ID, opID).attendees[id].state, "staged");
  first.flights.get(id).missionJourney = null; // docked at the rally: the journey is over, only the station says it is there
  // Same op rows, now behind a strict career admission (simulation.holdOf present, nothing confirmed yet).
  const strict = build({ roster: first.roster, flights: first.flights, repo: first.repo, startMs: first.clock.nowMs,
    simulation: idleSim({ holdOf: () => null }) });
  const attendee = described(strict);
  assert.equal(attendee.eta.kind, "arrived", JSON.stringify(attendee.eta));
});

// ---------------------------------------------------------------- diagnostics

test("DIAG one INFO line per rally issued, refused (with the reason) and arrived", () => {
  const ok = build();
  const id = ok.roster[0].characterID;
  const { opID } = call(ok);
  advanceTo(ok, opID, ok.clock.nowMs);
  assert.ok(ok.lines.some((line) => line.startsWith("INFO") && line.includes(`${opID} rally flight for ${id} issued`) && /eta \d+s/.test(line)), ok.lines.join("\n"));
  ok.flights.land(id);
  step(ok, opID, 6);
  assert.ok(ok.lines.some((line) => line.startsWith("INFO") && line.includes(`${opID} rally flight for ${id} arrived`)), ok.lines.join("\n"));

  const refused = build();
  refused.flights.ensure(refused.roster[0]).opID = "98000001-99";
  const second = call(refused);
  advanceTo(refused, second.opID, refused.clock.nowMs);
  assert.ok(refused.lines.some((line) => line.startsWith("INFO") && line.includes("refused") && line.includes("PLAYER_CORP_FLIGHT_ON_ANOTHER_OP") && line.includes("98000001-99")), refused.lines.join("\n"));
});
