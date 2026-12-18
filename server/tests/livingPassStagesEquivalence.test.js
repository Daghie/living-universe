"use strict";

// L5 (b29 perf) characterization on the REAL runtime: a 400-pilot world run for
// 40 passes as the old one-call tick, as the new stages back to back, and as the
// new stages with a slice boundary after every call, must end in the same
// population state (sha1 of the whole state) with the same scheduler counts.
//
//   fixed budget (livingUniverseFlightBudgetPerThousandMs = 0): reference ==
//     stages == sliced. The stage split itself changes nothing.
//   sized budget (15 ms per 1,000 flights): stages == sliced, the flight stage
//     taking one flight per call in the sliced run. Budgets are set generous so
//     both runs are bounded by what is due, not by this machine's speed.
//
// Each run is its own process (tests/fixtures/livingPassStagesRun.js): own store,
// own module state, a seeded Math.random and a frozen Date.now.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const fixture = path.join(__dirname, "fixtures/livingPassStagesRun.js");

function run(shape, perThousand) {
  const env = { ...process.env, EVEJS_TEST_PASS_SHAPE: shape, EVEJS_TEST_FLIGHT_PER_THOUSAND: String(perThousand) };
  // Its own store per run, so two runs share nothing on disk.
  delete env.EVEJS_TEST_STORE_ROOT;
  const result = spawnSync(process.execPath, [fixture], {
    env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, String(result.error));
  const line = String(result.stdout).split("\n").find((text) => text.startsWith("RESULT "));
  assert.ok(line, `the ${shape} run reported\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice("RESULT ".length));
}

test("fixed budget: the stages, sliced or not, end where the old one-call tick ends", { skip, timeout: 600_000 }, () => {
  const old = run("reference", 0);
  assert.ok(old.dueFlightsProcessed > 0, "the world had due flights to process");
  const stages = run("stages", 0);
  const sliced = run("sliced", 0);
  assert.deepEqual(stages, { ...old, flightCalls: stages.flightCalls });
  assert.deepEqual(sliced, { ...old, flightCalls: sliced.flightCalls });
});

test("sized budget: a flight stage cut into one-flight calls ends where the unsliced stage ends", { skip, timeout: 600_000 }, () => {
  const stages = run("stages", 15);
  const sliced = run("sliced", 15);
  assert.ok(sliced.flightCalls > stages.flightCalls, `sliced took more calls (${sliced.flightCalls} vs ${stages.flightCalls})`);
  assert.deepEqual({ ...sliced, flightCalls: 0 }, { ...stages, flightCalls: 0 });
});
