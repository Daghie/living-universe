"use strict";

require("./helpers/testEnv")();

// Playtest-2 F (14 Dec 2026): after "Emergency draft" the op never started its
// rally. The draft wrote its own hold ("op:<opID>:<char>", kind op_emergency)
// over the op's hold ("op:<opID>", kind op); career admission refuses any
// other ref forever ("another or ended simulation hold owns the member"), and
// the op release (endOp / OP_RELEASE_DIFFERENT_HOLD) never found it either.
// The fake simulation below keeps the real beginHold/endHold rules: a hold with
// another ref REPLACES the row's hold (cut kept); endOp only ends its own ref.
// RED on an earlier dev build (rows 1-3); row 4 pins the legacy (no holdOf) cut.

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildOps, member, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const RALLY_STATION = 60009999;
const HOME_STATION = 60003760;
const OFFICE = { officeID: 9001, stationID: RALLY_STATION, flagID: 116 };
const PILOT = 90000010;

function world({ strict }) {
  const holds = new Map();
  const ended = [];
  const sim = {
    describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: 0 }),
    beginHold(id, ref, atMs, kind) {
      const old = holds.get(id);
      if (old && old.ref === ref && !old.endedAtMs) return { success: true, data: { cutAtMs: old.cutAtMs } };
      holds.set(id, { ref, kind: kind || (ref.startsWith("op:") ? "op" : null), cutAtMs: old ? old.cutAtMs : atMs });
      return { success: true };
    },
    beginOp(id, opID, atMs) { return this.beginHold(id, `op:${opID}`, atMs, "op"); },
    endOp(id, opID, atMs) {
      const hold = holds.get(id);
      if (hold && hold.ref === `op:${opID}`) { holds.delete(id); ended.push({ id, opID, atMs }); }
      return { success: true };
    },
  };
  if (strict) sim.holdOf = (id) => holds.get(id) || null;
  const movers = new Map();
  const moverOf = (id) => {
    if (!movers.has(id)) movers.set(id, { characterID: id, flightID: `corp:${id}`, phase: "docked", currentSystemID: SYSTEM_ID, stationID: HOME_STATION, missionJourney: null, opID: null });
    return movers.get(id);
  };
  const flights = {
    get: (id) => movers.get(id) || null,
    ensure: (row) => moverOf(row.characterID),
    claimOp(id, opID) { moverOf(id).opID = opID; return { success: true }; },
    clearOp(id) { moverOf(id).opID = null; return { success: true }; },
    saveFlight(id, patch) { Object.assign(moverOf(id), patch); return { success: true }; },
    assign(id, request) { moverOf(id).missionJourney = { ownerID: request.ownerID, destination: request.destination, status: "outbound" }; return { success: true }; },
    divert() { return { success: true }; },
    returnHome() { return { success: true }; },
    timing: () => ({ jumps: 2, etaMs: 2 * MINUTE }),
  };
  const harness = buildOps({
    roster: [member(PILOT, "Pilot Ten", "industrialist")],
    simulation: sim,
    corpFlights: flights,
    flightsEnabled: () => true,
    stagingStationOf: () => RALLY_STATION,
    home: { officeFor: () => OFFICE },
  });
  return { ...harness, holds, ended, sim };
}

function calledOp(w) {
  const created = w.ops.create({ ...w.base, type: "mining", stagingSystemID: SYSTEM_ID, waitAtHome: true });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  assert.equal(w.ops.callOp({ ...w.base, opID }).success, true);
  return opID;
}

test("op cancel after a draft releases the drafted pilot's hold (no OP_RELEASE_DIFFERENT_HOLD leftover)", () => {
  const w = world({ strict: false });
  const opID = calledOp(w);
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID }).success, true);
  assert.equal(w.holds.get(PILOT).ref, `op:${opID}`);
  assert.equal(w.holds.get(PILOT).kind, "op");
  assert.equal(w.ops.recall({ ...w.base, opID }).success, true);
  for (let step = 0; step < 6 && w.holds.has(PILOT); step += 1) {
    w.clock.nowMs += 2 * MINUTE;
    w.ops.advanceOp(CORP_ID, opID, w.clock.nowMs);
  }
  assert.equal(w.holds.has(PILOT), false, "drafted pilot still held after the op ended");
  assert.equal(w.ended.length, 1);
});

test("without career admission the draft still cuts the member NOW, under the op's own ref", () => {
  const w = world({ strict: false });
  const opID = calledOp(w);
  w.holds.clear();
  w.clock.nowMs += MINUTE;
  assert.equal(w.ops.emergencyDraft({ ...w.base, opID }).success, true);
  assert.deepEqual(w.holds.get(PILOT), { ref: `op:${opID}`, kind: "op", cutAtMs: w.clock.nowMs });
});
