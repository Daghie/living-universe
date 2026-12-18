"use strict";

// Issue 16: the spawn-cost breakdown. These rows pin the contract the live log
// and the status block depend on -- a phase is recorded under its own name, one
// hull is counted per hull, a slow spawn is reported with its phases but not
// once per spawn, and reset() starts the world over.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const npcSpawnCost = require(path.join(__dirname, "../src/space/npc/npcSpawnCost"));
const log = require(path.join(__dirname, "../src/utils/logger"));

function withCapturedWarnings(fn) {
  const warnings = [];
  const originalWarn = log.warn;
  const originalInfo = log.info;
  log.warn = (line) => warnings.push(String(line));
  log.info = (line) => warnings.push(String(line));
  try {
    fn();
  } finally {
    log.warn = originalWarn;
    log.info = originalInfo;
  }
  return warnings;
}

test("a spawn records its phases, its hull count and the worst hull", () => {
  npcSpawnCost.reset();
  const trace = npcSpawnCost.begin({ flightID: "living_flight_1", family: "police", systemID: 30000142 });
  npcSpawnCost.phase("lu.cargo", () => {});
  npcSpawnCost.phase("native.entity", () => {
    npcSpawnCost.phase("native.materialize", () => {});
  });
  npcSpawnCost.noteHull(2.5);
  npcSpawnCost.noteHull(7.5);
  npcSpawnCost.end(trace);

  const metrics = npcSpawnCost.getMetrics();
  assert.equal(metrics.spawns, 1);
  assert.equal(metrics.hulls, 2);
  assert.equal(metrics.slowSpawns, 0);
  assert.deepEqual(metrics.lastContext, {
    flightID: "living_flight_1",
    family: "police",
    systemID: 30000142,
  });
  assert.ok(metrics.lastBreakdown["lu.cargo"] >= 0);
  assert.ok(metrics.lastBreakdown["native.entity"] >= 0);
  assert.ok(metrics.lastBreakdown["native.hull.max"] >= 7.5);
  assert.ok(metrics.lastTotalMs >= 0);
  assert.ok(metrics.phaseMax["native.entity"] >= 0);
  assert.equal(metrics.familyMax.police.maxMs, metrics.lastTotalMs);
});

test("a slow spawn logs its breakdown, rate-limited to one warning per window", () => {
  npcSpawnCost.reset();
  const warnings = withCapturedWarnings(() => {
    for (let index = 0; index < 2; index += 1) {
      const trace = npcSpawnCost.begin({ flightID: `living_flight_${index}`, family: "hauler" });
      npcSpawnCost.phase("native.scene", () => {
        // Real work: the phase has to take measurable time, and the spawn has
        // to cross the slow bar, or this row would pass on a broken recorder.
        const until = performance.now() + npcSpawnCost.SLOW_SPAWN_MS + 5;
        while (performance.now() < until) { /* measured work */ }
      });
      npcSpawnCost.end(trace);
    }
  });

  const slowLines = warnings.filter((line) => line.includes("hull spawn slow"));
  assert.equal(slowLines.length, 1, warnings.join("\n"));
  assert.match(slowLines[0], /family=hauler/);
  assert.match(slowLines[0], /native\.scene=/);
  const metrics = npcSpawnCost.getMetrics();
  assert.equal(metrics.spawns, 2);
  // The count is kept even when the warning is suppressed by the rate limit.
  assert.equal(metrics.slowSpawns, 2);
});

test("a fast spawn stays out of the warnings and keeps its metrics", () => {
  npcSpawnCost.reset();
  const warnings = withCapturedWarnings(() => {
    const trace = npcSpawnCost.begin({ flightID: "living_flight_fast" });
    npcSpawnCost.phase("lu.cargo", () => {});
    npcSpawnCost.end(trace);
  });
  assert.equal(warnings.filter((line) => line.includes("hull spawn slow")).length, 0);
  assert.equal(npcSpawnCost.getMetrics().slowSpawns, 0);
});

test("phase() runs fn untraced and returns its value when no spawn is open", () => {
  npcSpawnCost.reset();
  const value = npcSpawnCost.phase("native.scene", () => 42);
  assert.equal(value, 42);
  assert.equal(npcSpawnCost.isTracing(), false);
  assert.equal(npcSpawnCost.getMetrics().spawns, 0);
});

test("a nested begin joins the open trace instead of starting another", () => {
  npcSpawnCost.reset();
  const outer = npcSpawnCost.begin({ flightID: "living_flight_outer" });
  const inner = npcSpawnCost.begin({ flightID: "living_flight_inner" });
  assert.equal(inner, null);
  npcSpawnCost.phase("native.scene", () => {});
  npcSpawnCost.end(inner); // a declined begin must not close the outer trace
  assert.equal(npcSpawnCost.isTracing(), true);
  npcSpawnCost.noteHull(1); // a trace with no hull is a refusal, not a spawn
  npcSpawnCost.end(outer);
  assert.equal(npcSpawnCost.getMetrics().spawns, 1);
  assert.equal(npcSpawnCost.getMetrics().lastContext.flightID, "living_flight_outer");
});

test("a refusal is not recorded as a spawn, but a slow failed attempt is", () => {
  npcSpawnCost.reset();
  const refused = npcSpawnCost.begin({ flightID: "living_flight_refused" });
  npcSpawnCost.phase("native.context", () => {});
  npcSpawnCost.end(refused);
  assert.equal(npcSpawnCost.getMetrics().spawns, 0, "a refusal with no hull must not count as a spawn");

  const slowFailure = npcSpawnCost.begin({ flightID: "living_flight_failed" });
  npcSpawnCost.phase("native.scene", () => {
    const until = performance.now() + npcSpawnCost.SLOW_SPAWN_MS + 5;
    while (performance.now() < until) { /* measured work */ }
  });
  npcSpawnCost.end(slowFailure);
  // A spawn that did real work and then failed before a hull still reports.
  assert.equal(npcSpawnCost.getMetrics().spawns, 1);
  assert.equal(npcSpawnCost.getMetrics().slowSpawns, 1);
});

test("reset() clears the metrics for a new world", () => {
  // Order-independent: this row records its own spawn. A begin()/end() with no
  // hull and no real work is a refusal and records nothing (by design), so the
  // hull is marked; the old assert only passed on the previous test's state.
  npcSpawnCost.reset();
  const trace = npcSpawnCost.begin({ flightID: "living_flight_before_reset" });
  npcSpawnCost.noteHull(1);
  npcSpawnCost.end(trace);
  assert.equal(npcSpawnCost.getMetrics().spawns, 1, "a recorded spawn exists before reset");
  npcSpawnCost.reset();
  const metrics = npcSpawnCost.getMetrics();
  assert.equal(metrics.spawns, 0);
  assert.equal(metrics.hulls, 0);
  assert.equal(metrics.slowSpawns, 0);
  assert.equal(metrics.lastBreakdown, null);
  assert.deepEqual(metrics.phaseMax, {});
});
