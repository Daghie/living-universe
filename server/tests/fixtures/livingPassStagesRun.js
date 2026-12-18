"use strict";
// L5 (b29 perf) fixture: runs one 400-pilot world for N passes in one of several
// shapes and prints a digest of the resulting population state plus the
// scheduler counters. Each shape runs in its own process (own store, own module
// state), so two runs cannot leak into each other. Used by
// tests/livingPassStagesEquivalence.test.js.
//
//   reference      the descriptor's old one-call tick: runCapsuleers -> runPopulation
//                  -> expeditions.tick, between open and close (runPass's shape)
//   stages         the new stages, one after another, flight stage until done
//   sliced         the new stages with a slice boundary (suspend/resume) after
//                  every call and a flight stage given no slice time (one
//                  flight per call)
//
// EVEJS_TEST_PASS_SHAPE picks the shape; EVEJS_TEST_FLIGHT_PER_THOUSAND the
// flight budget mode (0 = fixed, the old budget).
require("../helpers/testEnv")({ livingUniverse: true });
const crypto = require("node:crypto");
const reference = require("../helpers/referenceData").linkWorldData();
if (!reference.available) {
  console.log(`SKIP ${reference.reason}`);
  process.exit(0);
}
const config = require("../../src/config");
config.livingUniverseFlightBudgetPerThousandMs = Number(process.env.EVEJS_TEST_FLIGHT_PER_THOUSAND || 0);
// The runs must be bounded by flight COUNT (what is due), never by how fast this
// machine is, or two runs could differ by timing: a small count cap, and a
// performance clock that crawls (a millionth of a ms per read), so no time
// budget is ever spent while every "elapsed" stays a real, growing number.
config.livingUniverseSchedulerBudgetMs = 50;
config.livingUniverseMaxDueFlightsPerTick = 16;
let crawl = 0;
if (process.env.EVEJS_TEST_NO_CRAWL !== "1") performance.now = () => { crawl += 0.000001; return crawl; };

const START_MS = 1_700_000_000_000;
const PASSES = Number(process.env.EVEJS_TEST_PASSES || 40);
// Deterministic Math.random: any code that reads it reads the same sequence in
// every shape. (Date.now is NOT frozen: the save worker's waits need a moving
// wall clock; every pass is driven with an explicit nowMs.)
let seed = 0x5eed;
Math.random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 0x100000000;
};

const root = "../../src/space/npc/ambientTraffic/";
const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
const population = universe.plan.buildPopulationPlan(400, START_MS);
universe._testing.setRuntimeStateForTest(population, START_MS);
// Every flight due now, so the passes have real flight work to share out.
for (const flight of Object.values(population.flights || {})) flight.nextTransitionAtMs = START_MS - 1_000;
universe.machines.rebuildFlightSchedule(START_MS, "l5-equivalence");
const space = { scenes: new Map() };
const shape = String(process.env.EVEJS_TEST_PASS_SHAPE || "reference");
const pass = universe.pass;

function stagesOnce(now, sliced) {
  const boundary = () => { if (sliced) { pass.suspend(); pass.resume(); } };
  pass.runCapsuleersStage(space, now); boundary();
  let calls = 0;
  while (pass.runFlightSlice(space, now, false, sliced ? 0 : Infinity) === true) {
    calls += 1; boundary();
    if (calls > 10_000) throw new Error("flight stage never finished");
  }
  boundary();
  pass.runHostility(space, now); boundary();
  pass.runDroneEngagement(space, now); boundary();
  pass.runPilotPresence(); boundary();
  universe.expeditions.tickLowsec(now); boundary();
  universe.expeditions.launchIdleSafely(now); boundary();
  universe.expeditions.tickIce(now); boundary();
  return calls;
}

let flightCalls = 0;
for (let index = 0; index < PASSES; index += 1) {
  const now = START_MS + index * 1_000;
  const { passStartedAtMs } = pass.open(now);
  if (shape === "reference") {
    const budget = pass.runCapsuleers(space, now);
    pass.runPopulation(space, now, passStartedAtMs, false, budget);
    universe.expeditions.tick(now);
  } else {
    flightCalls += stagesOnce(now, shape === "sliced");
  }
  pass.close(now, passStartedAtMs, shape === "sliced" ? { passWorkMs: 1, tickElapsedMs: 0 } : null);
}

const state = universe._testing.getRuntimeStateForTest();
const metrics = universe.getSchedulerStatus(START_MS + PASSES * 1_000).metrics;
const digest = crypto.createHash("sha1").update(JSON.stringify(state)).digest("hex");
console.log(`RESULT ${JSON.stringify({
  digest,
  flights: Object.keys(state.flights || {}).length,
  dueFlightsProcessed: metrics.dueFlightsProcessed,
  generalDueFlightsProcessed: metrics.generalDueFlightsProcessed,
  replacementPriorityDueFlightsProcessed: metrics.replacementPriorityDueFlightsProcessed,
  observedFlightsProcessed: metrics.observedFlightsProcessed,
  deferredDuePasses: metrics.deferredDuePasses,
  flightCalls,
})}`);
process.exit(0);
