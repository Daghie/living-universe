"use strict";
// L14 / #274 review N1: the production pirate pass on a fresh 5k world, cut into 1 ms slices,
// launches the same wings to the same sites as one unbounded pass (slice 0) of the same world.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
const T = 1800000000000;
let population;
function freshPopulation() {
  population ||= require(root + "livingUniverseRuntime").createLivingUniverseRuntime()
    .plan.buildPopulationPlan(5000, T);
  return structuredClone(population);
}

function run(sliceMs, deposits = null) {
  const store = require(root + "livingUniverseState"), state = freshPopulation();
  if (deposits) state.pirateHomeDeposits = structuredClone(deposits);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    // No corporation stock: every crew counts as supplied (the stock gate is not under test here),
    // and no generic idle missions take docked wings.
    config: { ...require("../src/config"), livingUniversePirateMiningSliceMs: sliceMs,
      livingUniverseCorporationStockEnabled: false, miningMissionsEnabled: false },
    spaceRuntime: { scenes: new Map() },
    // No economy: no shortfalls (home trips only) and nothing held for replacement freight.
    livingEconomyRuntime: { getPirateMiningShortfalls: () => [], getLowsecMiningShortfalls: () => [],
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      shouldHoldFreightFlight: () => false, hasReplacementPriorityFreightWork: () => false },
    // Fits are not under test: every crew may depart (a fresh plan has not drawn its fits yet).
    deploymentSupply: { canDepart: () => true, createDeparturePass: () => () => true,
      // H-1 tri-state pass the runtime now takes (livingDeploymentSupply.js:586): "yes" = supplied.
      createDepartureStatePass: () => () => "yes" },
    livingStateStore: { ...store, writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) },
  });
  universe._testing.setRuntimeStateForTest(state, T);
  universe.expeditions.dispatchPirates(T);
  let at = T;
  while (universe.expeditions.pirateMiningMetrics().open && at < T + 900_000) {
    at += 1_000;
    universe.expeditions.resumePirates(at);
  }
  const launched = Object.values(state.flights).filter(f => f.pirateMining && f.lowsecExpedition?.pirate)
    .map(f => `${f.flightID}@${f.lowsecExpedition.site.systemID}:${f.lowsecExpedition.site.anchorID}`).sort();
  return { state, launched, metrics: universe.expeditions.pirateMiningMetrics() };
}

test("a fresh world's first pirate pass in 1 ms and 10 ms slices makes the same launches as one whole pass", { skip }, t => {
  const whole = run(0);
  assert.ok(whole.launched.length >= 5, `whole pass launched ${whole.launched.length}`);
  assert.equal(whole.metrics.slices, 1);
  for (const sliceMs of [1, 10]) {
    const sliced = run(sliceMs, whole.state.pirateHomeDeposits);
    t.diagnostic(`L14 world sliceMs=${sliceMs}: ${JSON.stringify(sliced.metrics.lastPass)} maxSliceMs=` +
      `${sliced.metrics.maxSliceMs.toFixed(1)} (whole pass: ${whole.metrics.maxSliceMs.toFixed(1)} ms, ${whole.launched.length} launches)`);
    assert.ok(sliced.metrics.cutSlices >= 3, `cut ${sliced.metrics.cutSlices} times`);
    assert.equal(sliced.metrics.open, false, "the pass finished");
    assert.equal(sliced.metrics.passes, 1, "one pass, one plan: the age limit followed the work");
    assert.equal(sliced.metrics.rolledPasses, 0);
    assert.deepEqual(sliced.launched, whole.launched);
  }
});
