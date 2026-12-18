"use strict";
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningMissionAuthority, PHASE } = require("../src/_secondary/miningMissions/miningMissionAuthority");

const copy = value => value == null ? value : structuredClone(value);
function fixture({ delayed = true, family = "ore", phase = PHASE.ASSIGNED } = {}) {
  const initial = { missionID: "MM-retry", phase, resourceFamily: family, typeID: 1230,
    corporationID: 55, stationID: 60000001,
    flightID: "miner-1", requestedUnits: 100, createdAtMs: 1, phaseEnteredAtMs: 1 };
  let staged = copy(initial), durable = copy(initial), blocked = delayed, writes = 0, flushes = 0;
  const releases = [], store = {
    listMissions: () => [copy(staged)], getMission: () => copy(staged),
    listUnsettledMissions: closed => !closed.has(staged.phase) || staged.pendingFlightRelease ? [copy(staged)] : [],
    saveMission(value) { writes++; staged = copy(value); return { success: true }; },
    pruneClosedMissions: () => 0, listDemands: () => [],
    flush() {
      flushes++;
      if (blocked) return { success: false, pending: true, busy: true, timedOut: true, errorMsg: "MISSION_FLUSH_PENDING" };
      durable = copy(staged); return { success: true };
    },
  };
  const authority = createMiningMissionAuthority({ store, now: () => 1000,
    minerFleet: { releaseMiner(id) { releases.push(id); return { success: true }; },
      reportMiner: () => ({ success: true, data: { missionID: initial.missionID } }) } });
  return { authority, store, releases, staged: () => copy(staged), durable: () => copy(durable),
    counts: () => ({ writes, flushes }), ack: () => { blocked = false; durable = copy(staged); },
    restart() { staged = copy(durable); blocked = false; return createMiningMissionAuthority({ store,
      now: () => 1000, minerFleet: { releaseMiner(id) { releases.push(id); return { success: true }; } } }); } };
}
const hold = { lossID: "loss-1", holdUntilMs: 3_600_000, nowMs: 1000, unassign: true };
const returned = { lossID: "loss-1", stationID: 60000001, nowMs: 2000 };

for (const family of ["ore", "ice"]) {
  test(`R1b/R3 ${family}: a pending hold is re-fenced without writes or release, then matches control`, () => {
    const f = fixture({ family }), control = fixture({ family, delayed: false });
    const first = f.authority.holdMission("MM-retry", hold);
    assert.equal(first.success, false);
    assert.equal(first.pending, true);
    const writes = f.counts().writes;
    for (let i = 0; i < 6; i++) {
      const pending = f.authority.holdMission("MM-retry", hold);
      assert.equal(pending.pending, true);
      assert.deepEqual(f.releases, []);
    }
    assert.equal(f.counts().writes, writes, "pending retry never restages unchanged rows");
    f.ack();
    assert.equal(f.authority.holdMission("MM-retry", hold).success, true);
    assert.equal(f.authority.holdMission("MM-retry", hold).success, true);
    assert.deepEqual(f.releases, ["miner-1"], "release occurs exactly once");
    assert.equal(control.authority.holdMission("MM-retry", hold).success, true);
    assert.deepEqual(f.staged(), control.staged());
  });

  test(`R1b/R3 ${family}: pending return retains its receipt, retries without restaging, and completes once`, () => {
    const f = fixture({ family }), control = fixture({ family, delayed: false });
    const deferred = { ...hold, deferRelease: true };
    assert.equal(f.authority.holdMission("MM-retry", deferred).success, false);
    f.ack();
    assert.equal(f.authority.holdMission("MM-retry", deferred).success, true);
    assert.equal(control.authority.holdMission("MM-retry", deferred).success, true);
    // Hold acknowledged; now the separate return receipt waits on the worker.
    f.store.flush = () => ({ success: false, pending: true, busy: true, timedOut: true, errorMsg: "MISSION_FLUSH_PENDING" });
    const first = f.authority.completeCapsuleerReturn("MM-retry", returned);
    assert.equal(first.success, false); assert.equal(first.pending, true);
    const writes = f.counts().writes;
    for (let i = 0; i < 6; i++) assert.equal(f.authority.completeCapsuleerReturn("MM-retry", returned).pending, true);
    assert.equal(f.counts().writes, writes, "return retries fence the same receipt");
    assert.deepEqual(f.releases, [], "return never releases the already-returned miner again");
    f.store.flush = () => ({ success: true });
    assert.equal(f.authority.completeCapsuleerReturn("MM-retry", returned).success, true);
    assert.equal(f.authority.completeCapsuleerReturn("MM-retry", returned).success, true);
    assert.equal(control.authority.completeCapsuleerReturn("MM-retry", returned).success, true);
    assert.deepEqual(f.staged(), control.staged());
  });
}

test("R3: the planning tick never restores the before-image of a queued ice assignment", () => {
  let row = { missionID: "MM-planning", resourceFamily: "ice", phase: PHASE.PLANNING,
    typeID: 16265, requestedUnits: 100, deliveredUnits: 0, createdAtMs: 1, phaseEnteredAtMs: 1,
    iceClaim: { claimID: "booked", status: "active" },
    icePlan: { systemID: 30000001, routeID: "ice", claim: { claimID: "booked", status: "active" } } }, writes = [], releases = 0;
  const store = { getMission: () => copy(row), listMissions: () => [copy(row)],
    listUnsettledMissions: () => [copy(row)], saveMission: next => { row = copy(next); writes.push(copy(next)); return { success: true }; },
    flush: () => ({ success: false, pending: true, busy: true, timedOut: true, errorMsg: "MISSION_FLUSH_PENDING" }),
    pruneClosedMissions: () => 0, listDemands: () => [] };
  const warnings = [];
  const authority = createMiningMissionAuthority({ store, now: () => 1000, logger: { warn: line => warnings.push(line) },
    minerFleet: { listMinableSystems: () => [{ systemID: 30000001, routeID: "ice", dutyAnchorID: 40000001, resourceFamily: "ice" }],
      beltCarriesType: () => true, claimMiner: () => ({ success: true, data: { flightID: "ice-wing" } }),
      releaseMiner: () => { releases++; return { success: true }; } },
    resourceIntelligence: { systemsForAsteroidType: () => [30000001] } });
  const result = authority.tick({ nowMs: 1000 });
  assert.equal(releases, 0, "a queued assignment retains custody instead of undoing its claim");
  assert.ok(row.flightID, "the staged after-image still owns the miner");
  assert.equal(writes.length, 1, "one queued stage, no before-image rewrite");
  assert.deepEqual(result.advanced, [], "the assignment is not published while pending");
  assert.deepEqual(warnings, [], "retryable pending does not announce a failed mission write");
});

test("R3: closed return receipts awaiting a fence remain in the unsettled work list", () => {
  const f = fixture();
  f.authority.holdMission("MM-retry", { ...hold, deferRelease: true });
  f.ack(); f.authority.holdMission("MM-retry", { ...hold, deferRelease: true });
  const mission = f.staged(); mission.phase = PHASE.COMPLETE; f.store.saveMission(mission);
  let flushes = 0;
  f.store.flush = () => { flushes++; return { success: false, pending: true, errorMsg: "MISSION_FLUSH_PENDING" }; };
  f.authority.completeCapsuleerReturn("MM-retry", returned);
  const before = flushes;
  f.authority.tick({ nowMs: 3000 });
  assert.ok(flushes > before, "closed receipt is still visited until its pending fence resolves");
});

test("R3: a duplicate demand lookup does not publish a pending hold", () => {
  const f = fixture();
  f.authority.holdMission("MM-retry", hold);
  const pending = f.authority.requestMission({ corporationID: 55, stationID: 60000001,
    typeID: 1230, resourceFamily: "ore", requestedUnits: 100,
    reason: "manufacturing-material-requirement", nowMs: 1001 });
  assert.equal(pending.success, false);
  assert.equal(pending.pending, true);
  assert.equal(pending.data, undefined, "no staged hold is published as durable");
});
