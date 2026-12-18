"use strict";

require("./helpers/testEnv")();

// Hotfix 261214.2: the live server hung (main loop 100% CPU) on a refused flight rally.
//   (1) loop: a refused rally set rallyRetryAtMs but nextDueOf used only the past rallyAtMs, so processDue
//       popped the same op again and again at one clock. (2) the refusal was always: issueFlightRally asked
//       members.getMember, which the real member service does not have (members live in the store).
// Every pop is counted; a spin throws SPIN so the RED run on 71214053f ends instead of hanging.

const test = require("node:test");
const assert = require("node:assert/strict");

const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { buildOps, member, advanceTo, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const STATION_HOME = 60003760;
const STATION_RALLY = 60009999;
const POP_CAP = 100;
const WORK_OWNER = (characterID) => `corp_work:${characterID}`;

function countingQueue(counter, options = {}) {
  return class CountingQueue extends DeadlineQueue {
    popDue(nowMs) {
      counter.pops += 1;
      if (counter.pops > POP_CAP) throw new Error("SPIN: processDue popped more than " + POP_CAP + " times");
      return super.popDue(nowMs);
    }
    schedule(key, dueAtMs, payload) {
      (counter.sched = counter.sched || []).push({ key, dueAtMs });
      // Simulates another path that re-queues an op in the past: a far retry is pulled back to "now".
      if (options.clampTo && dueAtMs >= options.clampTo() + 30_000) return super.schedule(key, options.clampTo(), payload);
      return super.schedule(key, dueAtMs, payload);
    }
  };
}

function fakeFlights(roster, behaviour) {
  const movers = new Map();
  const calls = { assign: [], divert: [] };
  return {
    movers, calls,
    get: (characterID) => movers.get(characterID) || null,
    ensure(memberRow) {
      if (behaviour.refuse) return null; // PLAYER_CORP_FLIGHT_UNAVAILABLE: any refusal reaches the same retry path
      const mover = { characterID: memberRow.characterID, flightID: `corp:${memberRow.characterID}`, corpID: CORP_ID,
        currentSystemID: memberRow.homeSystemID, stationID: memberRow.homeStationID, phase: "docked",
        materialized: false, missionJourney: null, intent: null, opID: null, nextTransitionAtMs: 0 };
      movers.set(memberRow.characterID, mover);
      return mover;
    },
    assign(characterID, request, at) {
      calls.assign.push({ characterID, request: JSON.parse(JSON.stringify(request)), at });
      movers.get(characterID).missionJourney = { ownerID: request.ownerID, kind: request.kind, destination: { ...request.destination }, status: "outbound", at };
      return { success: true };
    },
    divert: () => ({ success: true }),
    returnHome: () => ({ success: true }),
    saveFlight(characterID, patch) { Object.assign(movers.get(characterID), patch); return { success: true }; },
    timing: () => ({ jumps: 2, etaMs: 10 * MINUTE }),
  };
}

const freeSimulation = {
  describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }),
  beginOp: () => ({ success: true, data: { cutAtMs: 0 } }),
  endOp: () => ({ success: true, data: { held: false } }),
};

function harnessOf(behaviour, options = {}) {
  const counter = { pops: 0 };
  const roster = [member(90000010, "Pilot Ten")];
  const flights = fakeFlights(roster, behaviour);
  const harness = buildOps({
    roster, corpFlights: flights, flightsEnabled: () => true, stagingStationOf: () => STATION_RALLY,
    simulation: freeSimulation, DeadlineQueue: countingQueue(counter, options),
    ...(options.log ? { log: options.log } : {}),
    ...(options.repo ? { repo: options.repo } : {}),
  });
  return { ...harness, flights, counter, roster };
}

function draftAndCall(harness) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  return { opID, op: called.data.op };
}

test("(a) one refused rally: processDue returns within a few pops and the retry waits", () => {
  const harness = harnessOf({ refuse: true });
  const { opID, op } = draftAndCall(harness);
  const id = harness.roster[0].characterID;
  assert.equal(op.attendees[id].flightRally, true);
  harness.clock.nowMs = op.attendees[id].rallyAtMs;
  const advanced = harness.ops.processDue(harness.clock.nowMs);
  assert.ok(harness.counter.pops <= 5, `pops ${harness.counter.pops}`);
  assert.ok(Array.isArray(advanced));
  const saved = harness.ops.getOp(CORP_ID, opID).attendees[id];
  assert.ok(saved.rallyRetryAtMs > harness.clock.nowMs, "a refused rally has a retry time in the future");
  // Retry time: the rally is sent once the flight can be made.
  harness.flights.ensure = (memberRow) => { harness.flights.movers.set(memberRow.characterID, { characterID: memberRow.characterID, phase: "docked", missionJourney: null, intent: null, opID: null, currentSystemID: SYSTEM_ID, stationID: STATION_HOME }); return harness.flights.movers.get(memberRow.characterID); };
  harness.clock.nowMs = saved.rallyRetryAtMs;
  harness.ops.processDue(harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length, 1, "the retried rally is issued");
});

test("(b) the real member service has no getMember: the flight is still issued (store lookup)", () => {
  const harness = harnessOf({ refuse: false });
  const { op } = draftAndCall(harness);
  const id = harness.roster[0].characterID;
  harness.clock.nowMs = op.attendees[id].rallyAtMs;
  harness.ops.processDue(harness.clock.nowMs);
  assert.equal(harness.flights.calls.assign.length, 1, "PLAYER_CORP_OP_MEMBER_GONE would leave no flight order");
  assert.equal(harness.flights.calls.assign[0].request.ownerID, WORK_OWNER(id));
  assert.ok(harness.counter.pops <= 5);
});

test("(c) a saved live-shaped op (rallying, flightRally, rallyAtMs past, no retry) boots and processDue returns", () => {
  const first = harnessOf({ refuse: true });
  const { opID, op } = draftAndCall(first);
  const id = first.roster[0].characterID;
  assert.equal(op.attendees[id].rallyRetryAtMs, undefined);
  assert.equal(op.status, "rallying");
  // "Restart": a new ops over the same saved rows, the clock long past rallyAtMs.
  const second = harnessOf({ refuse: true }, { repo: first.repo });
  second.clock.nowMs = op.attendees[id].rallyAtMs + 5 * MINUTE;
  assert.equal(second.ops.prepare().success, true);
  assert.doesNotThrow(() => second.ops.resume());
  assert.doesNotThrow(() => second.ops.processDue(second.clock.nowMs));
  assert.ok(second.counter.pops <= 10, `pops ${second.counter.pops}`);
  const saved = second.ops.getOp(CORP_ID, opID);
  assert.equal(saved.status, "rallying");
});

test("(d) spin guard: even if another path re-queues a refused op in the past, processDue holds it (never due at <= now)", () => {
  let nowRef = null;
  const harness = harnessOf({ refuse: true }, { clampTo: () => nowRef.nowMs });
  nowRef = harness.clock;
  const { op } = draftAndCall(harness);
  harness.clock.nowMs = op.attendees[harness.roster[0].characterID].rallyAtMs;
  assert.doesNotThrow(() => harness.ops.processDue(harness.clock.nowMs));
  assert.ok(harness.counter.pops <= 6, `pops ${harness.counter.pops}`);
});

test("(e) nextDueOf alone: a refused rally is re-queued in the future and the spin guard never fires", () => {
  // Pins the nextDueOf fix by itself: the processDue guard (d) would hide a revert of it, so this row
  // asserts the queue entry (> now) and that the guard stayed silent.
  const warns = [];
  const log = { warn: (m) => warns.push(String(m)), info() {}, error: (m) => warns.push("E " + m), debug() {} };
  const harness = harnessOf({ refuse: true }, { log });
  const { opID, op } = draftAndCall(harness);
  const id = harness.roster[0].characterID;
  harness.clock.nowMs = op.attendees[id].rallyAtMs;
  harness.counter.sched = [];
  harness.ops.processDue(harness.clock.nowMs);
  const saved = harness.ops.getOp(CORP_ID, opID).attendees[id];
  assert.ok(saved.rallyRetryAtMs > harness.clock.nowMs, "refused rally has a future retry");
  assert.deepEqual(warns.filter((w) => /spin guard/.test(w)), [], "spin guard fired: " + JSON.stringify(warns));
  const mine = harness.counter.sched.filter((entry) => entry.key === opID);
  assert.ok(mine.length >= 1 && mine.every((entry) => entry.dueAtMs > harness.clock.nowMs), "re-queued at <= now: " + JSON.stringify(mine));
});
