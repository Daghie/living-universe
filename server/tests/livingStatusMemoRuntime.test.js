"use strict";

// b22 A1b: the seam. The runtime must (a) report touched actors/flights to the
// status memo from the same hooks that mark rows dirty for persistence, (b) serve
// getStatus through the memo, and (c) answer verifyStatus() with drift 0 when the
// hooks were honest. The memo's own correctness is livingStatusMemo.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skipWithoutWorld = world.available ? false : world.reason;
const livingUniverseRuntime = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));

const universe = livingUniverseRuntime.createLivingUniverseRuntime();
const { setRuntimeStateForTest } = universe._testing;

function build(count) {
  const state = { schemaVersion: 1, actors: {}, flights: {}, encounters: {}, retirements: {}, createdAtMs: 1, metrics: {} };
  for (let i = 0; i < count; i += 1) {
    state.flights[`f-${i}`] = {
      flightID: `f-${i}`, family: "hauler", phase: "virtual_transit", materialized: false,
      actorIDs: [`a-${i}`], currentSystemID: 30_000_142, homeFactionName: "Amarr Empire",
    };
    state.actors[`a-${i}`] = {
      actorID: `a-${i}`, role: i % 2 ? "miner" : "hauler", profileID: "p", shipTypeID: 648,
      currentSystemID: 30_000_142, corporationName: "C", factionName: "Amarr Empire", factionID: 500003, flightID: `f-${i}`,
      pilot: { characterID: 98_000_000 + i, characterName: `P${i}` },
    };
  }
  return state;
}

test("status is served through the memo, and a verify read reports drift 0", { skip: skipWithoutWorld }, () => {
  setRuntimeStateForTest(build(60), 1);
  const first = universe.getStatus(1_000, { });
  const second = universe.getStatus(2_000, { });
  const work = second.populationCensus.work.statusMemo;
  assert.ok(work, "the census says it used the memo");
  assert.ok(work.reused > 0 && work.recomputed === 0, `second read re-asks nobody: ${JSON.stringify(work)}`);
  assert.equal(first.actorCount, second.actorCount);
  assert.equal(typeof second.statusTiming.totalMs, "number", "the status carries its phase split");
  const verified = universe.verifyStatus(3_000);
  assert.equal(verified.drift, 0, JSON.stringify(verified.differences));
  assert.equal(verified.verifiedAtMs, 3_000);
  assert.equal(typeof verified.fullWalkMs, "number");
  setRuntimeStateForTest(null, 1);
});

test("a retirement list in the status is a summary of at most 20", { skip: skipWithoutWorld }, () => {
  const state = build(5);
  for (let i = 0; i < 80; i += 1) {
    state.retirements[`r-${i}`] = {
      operationID: `r-${i}`, outgoingFlightID: "f-0", state: "retirement_pending",
      createdAtMs: 1 + i, blockers: [], heldEquipment: [],
    };
  }
  setRuntimeStateForTest(state, 1);
  const status = universe.getStatus(1_000);
  assert.ok(status.populationAllocation.retirements.length <= 20);
  assert.equal(status.populationAllocation.retirementCount, 80);
  assert.equal(status.populationCensus.migration.retirementCount, 80);
  setRuntimeStateForTest(null, 1);
});

test("the served answer equals a full re-walk field by field, except the listed intended changes", { skip: skipWithoutWorld }, () => {
  setRuntimeStateForTest(build(80), 1);
  universe.getStatus(1_000);
  const served = universe.getStatus(2_000);
  const full = universe.getStatus(2_000, { verify: true });
  // Intended differences (documented in docs/BOT-PANEL.md): bookkeeping that
  // describes the memo itself, and the replacement-coverage slice timing.
  const drop = (status) => {
    const copy = JSON.parse(JSON.stringify(status));
    delete copy.populationCensus.work;
    for (const key of ["capturedAtMs", "ageMs", "auditDurationMs"]) delete copy.replacementCoverage[key];
    delete copy.persistence;     // counters move between two reads
    delete copy.scheduler;
    return copy;
  };
  assert.deepEqual(drop(served), drop(full));
  setRuntimeStateForTest(null, 1);
});

test("a status hook that throws never breaks the game transition", { skip: skipWithoutWorld }, () => {
  setRuntimeStateForTest(build(10), 1);
  const { statusMemo, coverageTotals, markActorDirtyForTest, markFlightDirtyForTest } = universe._testing;
  const originals = [statusMemo.touchActor, statusMemo.touchFlight, coverageTotals.touch];
  statusMemo.touchActor = () => { throw new Error("memo boom"); };
  statusMemo.touchFlight = () => { throw new Error("memo boom"); };
  coverageTotals.touch = () => { throw new Error("coverage boom"); };
  try {
    assert.doesNotThrow(() => markActorDirtyForTest("a-1"));
    assert.doesNotThrow(() => markFlightDirtyForTest("f-1"));
  } finally {
    [statusMemo.touchActor, statusMemo.touchFlight, coverageTotals.touch] = originals;
    setRuntimeStateForTest(null, 1);
  }
});
