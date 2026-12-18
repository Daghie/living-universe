"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");

// b29 review R9 (non-blocking note): a live raise of the pilot count swaps in a reconciled population whose flight
// rows are copies, while an economy pulse paused between its work slices still holds the old population object.
// The raise is refused while a pulse runs, as reset is (LIVING_ECONOMY_RESET_PULSE_ACTIVE). No world data: the
// refusal comes before any plan is built, so a hand-made two-pilot world is enough. The world is complete enough
// that, without the guard, the raise goes through (with reference data) and row 1 fails at its asserts (R9 MUST).
const T1 = 1_700_000_000_000;
function world() {
  return {
    populationSize: 2,
    pendingStockReturns: [],
    retirements: {},
    actors: { living_actor_0001: { actorID: "living_actor_0001", flightID: "f1" },
      living_actor_0002: { actorID: "living_actor_0002", flightID: "f1" } },
    flights: { f1: { flightID: "f1", actorIDs: ["living_actor_0001", "living_actor_0002"], freightJobID: null } },
  };
}
function runtimeWith(economy) {
  const quiet = { info() {}, warn() {}, error() {}, debug() {}, log() {}, success() {} };
  return require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    log: quiet, livingEconomyRuntime: economy });
}

test("a live raise is refused while an economy pulse runs; the population object and the target stay", () => {
  let pulse = new Promise(() => {});
  const api = runtimeWith({ getPulsePromise: () => pulse });
  const saved = world();
  api._testing.setRuntimeStateForTest(saved, T1);
  const targetBefore = api._testing.clampReaders.populationTarget();
  // Without the guard the raise swaps the population and then dies later in this stub world (its status read
  // needs a real economy); the swap is what this row is about, so it is asserted first, whatever came after it.
  let answer = null, thrown = null;
  try { answer = api.resizePopulation(1000, T1 + 1); } catch (error) { thrown = error; }
  assert.equal(api._testing.getRuntimeStateForTest(), saved, "the population the pulse holds is still the live one");
  assert.equal(api._testing.clampReaders.populationTarget(), targetBefore, "the refused count did not become the live target");
  assert.ifError(thrown);
  assert.equal(answer.refused, true);
  assert.match(answer.refusal, /middle of a pulse: try the new pilot count again in a few seconds/);
  assert.equal(answer.actorCount, 2);
  assert.equal(answer.flightCount, 1);
  pulse = null;
});

test("a lower count keeps the restart refusal, pulse or not", () => {
  const api = runtimeWith({ getPulsePromise: () => new Promise(() => {}) });
  api._testing.setRuntimeStateForTest({ ...world(), populationSize: 5000 }, T1);
  assert.match(api.resizePopulation(2000, T1 + 1).refusal, /next server start/);
});

test("an economy without getPulsePromise (old stubs) is not refused by the guard", () => {
  const api = runtimeWith({});
  api._testing.setRuntimeStateForTest(world(), T1);
  let answer = null;
  try { answer = api.resizePopulation(1000, T1 + 1); } catch (_error) { /* the plan needs world data; not this row */ }
  assert.ok(!answer || !/middle of a pulse/.test(String(answer.refusal || "")));
});
