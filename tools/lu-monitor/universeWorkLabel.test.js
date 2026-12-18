"use strict";
// b22 A1b: right after a restart some pilots' work status is still being evaluated
// (they read as `unknown`). The panel must say so, so unknown never reads as idle.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const service = require("../../server/src/_secondary/luMonitor/server");
const universe = require("./universe");
const { collectUniverse, invalidateUniverseCache } = service.__testing;

function seams(memo) {
  return {
    config: {},
    livingUniverse: {
      getStatus: () => ({
        enabled: true, populationTarget: 5000, actorCount: 5000,
        populationCensus: { work: memo ? { statusMemo: memo } : {} },
      }),
    },
  };
}

test("the universe answer carries workEvaluation only while pilots are still unknown", () => {
  invalidateUniverseCache();
  assert.deepEqual(collectUniverse(seams({ pending: 3200 }), 1).workEvaluation, { pending: 3200, total: 5000 });
  invalidateUniverseCache();
  assert.equal("workEvaluation" in collectUniverse(seams({ pending: 0 }), 1), false);
  invalidateUniverseCache();
  assert.equal("workEvaluation" in collectUniverse(seams(null), 1), false);
});

test("the panel merge passes workEvaluation (and the verified-at stamp) through, and drops them when absent", () => {
  const offline = { available: true, snapshot: {}, nowMs: 1, population: { pilots: 0, flights: 0, target: 0, byRole: {}, byPhase: {} } };
  const live = {
    online: true, running: true, statusAgeMs: 0, serverTime: 1_800_000_000_000,
    population: { target: 5000, actors: 5000, flights: 1, materializedShips: 0, presence: {}, roles: {}, phases: {}, systemsWithPilots: 0 },
    conflict: {}, replacement: {}, economy: {}, modules: {}, metrics: {}, process: {},
  };
  const withWork = universe.mergeUniverse({ ...live, workEvaluation: { pending: 40, total: 5000 }, statusVerifiedAtMs: 1_799_999_000_000 }, offline);
  assert.deepEqual(withWork.workEvaluation, { pending: 40, total: 5000 });
  assert.equal(withWork.statusVerifiedAtMs, 1_799_999_000_000);
  const without = universe.mergeUniverse(live, offline);
  assert.equal("workEvaluation" in without, false);
});

test("the panel prints 'work status: evaluating N of M pilots' while workEvaluation is present", () => {
  const source = fs.readFileSync(path.join(__dirname, "app", "server.js"), "utf8");
  assert.match(source, /work status: evaluating /);
  assert.match(source, /universeData\.workEvaluation\.pending/);
});
