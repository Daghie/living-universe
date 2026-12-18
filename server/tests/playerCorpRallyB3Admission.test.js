"use strict";

require("./helpers/testEnv")();

// rally Batch 3 / G9: the career admission save-wait must not block the rally flights of every attendee.
// A pilot whose own checks pass (active member, same hull, the op's ledger claim) is sent at once; a pilot whose
// check fails waits and the op view says why. Flights move no money, ore or ships: the strict admission still gates
// staging, the op start and every payout.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, advanceTo, memoryRepo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");

const STATION = 60002222;
const PILOT_A = 90000010;
const PILOT_B = 90000011;

function fakeFlights() {
  const movers = new Map();
  const calls = { assign: [], claim: [] };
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
    assign(characterID, request) {
      calls.assign.push({ characterID, destination: { ...request.destination } });
      movers.get(characterID).missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound" };
      return { success: true };
    },
    divert: () => ({ success: true }),
    returnHome: () => ({ success: true }),
    claimOp: (id, opID) => { calls.claim.push({ id, opID }); return { success: true }; },
    clearOp: () => ({ success: true }),
    saveFlight: (id, patch) => { Object.assign(movers.get(id), patch); return { success: true }; },
    timing: () => ({ jumps: 1, etaMs: 5 * MINUTE }),
  };
}

// Strict career admission (simulation.holdOf) that never completes: the store has no durable career point, which is
// exactly the "waiting for the saves" state of the log. B's ledger claim is not the op's.
function build({ badClaimFor = null } = {}) {
  const flights = fakeFlights();
  const lines = [];
  const holders = new Map();
  const ledger = {
    claim: (corp, id, hold) => { holders.set(id, hold); return { success: true }; },
    release: (corp, id) => { holders.delete(id); return { success: true }; },
    holder: (corp, id) => (id === badClaimFor ? { kind: "other", ref: "x" } : holders.get(id) || null),
    list: () => [],
  };
  const roster = [{ ...member(PILOT_A, "Pilot A"), state: "active" }, { ...member(PILOT_B, "Pilot B"), state: "active" }];
  const repo = memoryRepo();
  for (const entry of roster) repo.write("playerCorpMembers", `/members/${entry.characterID}`, entry);
  // the career saves never become durable: the admission waits for ever, as in the log
  const store = { ...createPlayerCorpMemberStore({ repo }), captureCareerPersistence: () => ({ success: true, isDurable: () => false }),
    promptCareerPersistence() {} };
  const harness = buildOps({
    roster, repo, store,
    corpFlights: flights, flightsEnabled: () => true, ledger,
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error() {} },
    stagingStationOf: () => STATION, stationSystemOf: () => SYSTEM_ID,
    simulation: { holdOf() {}, describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }),
      beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true, data: { held: false } }) },
  });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return { harness, flights, lines, opID };
}

test("G9: admission still waiting for its saves -> a ready pilot's rally flight is sent at once, once", () => {
  const { harness, flights, opID } = build();
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  const sent = flights.calls.assign.map((c) => c.characterID).sort();
  assert.deepEqual(sent, [PILOT_A, PILOT_B], "both pilots' flights left while the admission saves are pending");
  advanceTo(harness, opID, harness.clock.nowMs + 3 * MINUTE);
  assert.equal(flights.calls.assign.length, 2, "no second assign (no duplicate flight) on later retries");
  assert.equal(flights.calls.claim.length, 2, "each flight claimed by the op exactly once");
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "rallying", "the op does not start until the admission is proven");
  assert.equal(op.attendees[PILOT_A].state, "travelling");
});

test("G9: a pilot whose ledger claim is not the op's does not fly yet; the op view says admission is pending", () => {
  const { harness, flights, opID } = build({ badClaimFor: PILOT_B });
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  assert.deepEqual(flights.calls.assign.map((c) => c.characterID), [PILOT_A], "only the ready pilot flies");
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.ok(!op.attendees[PILOT_B].rallyIssuedAtMs, "B has no flight");
  const shown = harness.ops.describe({ ...harness.base, characterID: harness.base.requestedByCharacterID }).data.ops.find((o) => o.opID === opID);
  assert.equal(shown.careerAdmission.pending, true);
  assert.ok(shown.careerAdmission.reason, "a reason is shown for the waiting pilot");
});

test("G9: a flight that arrives while admission is pending does not stage the pilot (the admission still gates staging)", () => {
  const { harness, flights, opID } = build();
  advanceTo(harness, opID, harness.clock.nowMs + MINUTE);
  for (const mover of flights.movers.values()) { mover.stationID = STATION; mover.currentSystemID = SYSTEM_ID; mover.missionJourney.status = "arrived"; }
  advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.attendees[PILOT_A].state, "travelling", "not staged before the admission is proven");
  assert.equal(op.status, "rallying");
});
