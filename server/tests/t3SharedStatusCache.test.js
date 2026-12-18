"use strict";

// LU T3b (20 Nov 2026, design .internal-tools/scratch/DESIGN-T3-between-tick-20261120.md, R7 MUST 3): the
// 10 s performance capture ran a census walk every capture (~55 ms at 10k, between ticks). getStatus
// now takes an opt-in maxAgeMs: a copy any read built in that window serves instead of a new walk.
// Callers that opt in: the performance capture (60 s) and the Monitor's light read (its own window).
// Every other caller (admin commands, the chat status command, the Monitor's full read, verify) walks
// as before. What these rows protect:
// - opt-in only: no maxAgeMs -> a new walk every read;
// - a light request may take a full copy, a full request never takes a light one;
// - the window is wall clock and expires; verify/drain reads are never served from it nor stored;
// - a replaced population (restart, reset, world change: configureResponseState) never serves the
//   old copy;
// - switching the living universe off or on without a state replacement drops the copy (R7 nit);
// - serving never writes to the shared copy (frozen here) and each caller gets its own top level;
// - the capture asks for 60 s and reports statusAgeMs; its scheduler block stays fresh.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { setTimeout: delay } = require("node:timers/promises");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime"));

const universe = runtimeModule.createLivingUniverseRuntime();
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

// A served copy shares the walked census object; a new walk builds a new one.
const sameWalk = (left, right) => left.populationCensus === right.populationCensus;

test("T3b: opt-in only - without maxAgeMs every read walks", { skip }, () => {
  setRuntimeStateForTest(build(20), 1);
  const first = universe.getStatus(1_000, { roleWork: false });
  const second = universe.getStatus(2_000, { roleWork: false });
  assert.equal(sameWalk(first, second), false, "two walks");
  assert.equal(second.statusAgeMs, undefined, "a walked status carries no age");
  setRuntimeStateForTest(null, 1);
});

test("T3b: a light read with maxAgeMs takes the last copy; a full read never takes a light one", { skip }, () => {
  setRuntimeStateForTest(build(20), 1);
  const light = universe.getStatus(1_000, { roleWork: false });
  const served = universe.getStatus(2_000, { roleWork: false, maxAgeMs: 60_000 });
  assert.equal(sameWalk(light, served), true, "served from the copy");
  assert.ok(served.statusAgeMs >= 0, "the copy says how old it is");
  assert.equal(typeof served.scheduler, "object", "a fresh scheduler block");
  const full = universe.getStatus(3_000, { maxAgeMs: 60_000 });
  assert.equal(sameWalk(light, full), false, "a full request walked: the copy was light");
  const lightAgain = universe.getStatus(4_000, { roleWork: false, maxAgeMs: 60_000 });
  assert.equal(sameWalk(full, lightAgain), true, "a light request takes the full copy (a superset)");
  setRuntimeStateForTest(null, 1);
});

test("T3b: the window expires, and verify/drain reads are neither served nor stored", { skip }, async () => {
  setRuntimeStateForTest(build(20), 1);
  const first = universe.getStatus(1_000, { roleWork: false });
  await delay(15);
  const expired = universe.getStatus(2_000, { roleWork: false, maxAgeMs: 5 });
  assert.equal(sameWalk(first, expired), false, "older than maxAgeMs: a new walk");
  const verified = universe.getStatus(3_000, { verify: true, maxAgeMs: 60_000 });
  assert.equal(sameWalk(expired, verified), false, "verify always walks");
  const after = universe.getStatus(4_000, { roleWork: false, maxAgeMs: 60_000 });
  assert.equal(sameWalk(expired, after), true, "the verify read did not replace the stored copy");
  setRuntimeStateForTest(null, 1);
});

test("T3b: a replaced population never serves the old copy", { skip }, () => {
  setRuntimeStateForTest(build(20), 1);
  const before = universe.getStatus(1_000, { roleWork: false });
  setRuntimeStateForTest(build(7), 1);
  const after = universe.getStatus(2_000, { roleWork: false, maxAgeMs: 60_000 });
  assert.equal(sameWalk(before, after), false, "the copy was dropped with the old state");
  assert.equal(after.flightCount, 7);
  setRuntimeStateForTest(null, 1);
});

test("T3b: switching the living universe off or on (no state replacement) drops the copy", { skip }, () => {
  const config = require("../src/config");
  const previous = config.livingUniverseEnabled;
  setRuntimeStateForTest(build(20), 1);
  try {
    config.livingUniverseEnabled = true;
    const on = universe.getStatus(1_000, { roleWork: false });
    assert.equal(on.enabled, true);
    config.livingUniverseEnabled = false;
    const off = universe.getStatus(2_000, { roleWork: false, maxAgeMs: 60_000 });
    assert.equal(sameWalk(on, off), false, "a gate flip walks again");
    assert.equal(off.enabled, false, "and reports the new gate");
    const again = universe.getStatus(3_000, { roleWork: false, maxAgeMs: 60_000 });
    assert.equal(sameWalk(off, again), true, "an unchanged gate serves the copy");
  } finally {
    config.livingUniverseEnabled = previous;
    setRuntimeStateForTest(null, 1);
  }
});

test("T3b: serving never writes to the shared copy; each caller gets its own top level", { skip }, () => {
  setRuntimeStateForTest(build(20), 1);
  const walked = universe.getStatus(1_000, { roleWork: false });
  // The stored copy IS the walked object: freeze it and its census (strict mode throws on any write).
  assert.equal(typeof walked.populationCensus, "object");
  Object.freeze(walked);
  Object.freeze(walked.populationCensus);
  const first = universe.getStatus(2_000, { roleWork: false, maxAgeMs: 60_000 });
  assert.equal(sameWalk(walked, first), true, "served from the frozen copy without a write");
  first.callerOwnField = 1;
  const second = universe.getStatus(3_000, { roleWork: false, maxAgeMs: 60_000 });
  assert.equal(sameWalk(walked, second), true);
  assert.equal(second.callerOwnField, undefined, "one caller's top-level change never reaches the next");
  assert.notEqual(first.scheduler, second.scheduler, "a fresh scheduler block per serve");
  setRuntimeStateForTest(null, 1);
});

test("T3b: the performance capture asks for a copy up to 60 s old and reports its age", (t) => {
  const telemetry = require("../src/space/runtimePerformanceTelemetry");
  const calls = [];
  // The module's getStatus is a getter onto the default runtime: mock the runtime it delegates to.
  t.mock.method(runtimeModule.getDefaultLivingUniverseRuntime(), "getStatus", (nowMs, options) => {
    calls.push(options);
    return { statusAgeMs: 12_345, enabled: true, actorCount: 3, flightCount: 2, scheduler: { queueSize: 1 } };
  });
  // Asserted first so the pre-T3 code (no export; the RED run) fails here by assertion, not TypeError.
  assert.equal(typeof telemetry._testing.buildLivingUniverseSummary, "function", "the summary builder is testable");
  const row = telemetry._testing.buildLivingUniverseSummary(1_000);
  assert.deepEqual(calls, [{ roleWork: false, maxAgeMs: 60_000 }]);
  assert.equal(row.statusAgeMs, 12_345);
  assert.equal(row.actorCount, 3);
});
