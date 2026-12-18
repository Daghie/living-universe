"use strict";

// b31 save-fence P4a (labels only, no behaviour change). The plain lu.checkpoint
// fence (5 s) is reached from ~30 runtime sites and ports; the 10k log showed
// 0.6-1.3 s lu.checkpoint waits without saying whose. Each site now names
// itself: lu.checkpoint:<module> (budgeted ports: lu.checkpoint:budget.<port>).
//
//   R4.1 a labelled plain checkpoint reaches the store as lu.checkpoint:<label>;
//        unlabelled stays lu.checkpoint, bounded stays lu.checkpoint-bounded
//   R4.1 the checkpoint budget hands its port name to the persist it guards
//   R4.3 every persistStateDurably site in livingUniverseRuntime passes a label

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const A = "../src/space/npc/ambientTraffic/";
const { createRetirementRuntime, createCheckpointBudget } = require(A + "livingRetirementRuntime");

test("R4.1 a labelled plain checkpoint names its module; unlabelled and bounded keep their labels", () => {
  const options = [];
  const retirement = createRetirementRuntime({ persistState: () => true, log: { warn() {} },
    livingStateStore: { flushDurably(value) { options.push(value); return { success: true }; } } });
  assert.equal(retirement.persistStateDurably(100, { label: "ship-fetch" }), true);
  assert.equal(retirement.persistStateDurably(100), true);
  assert.equal(retirement.persistStateDurably(100, { bounded: true }), true);
  assert.deepEqual(options, [{ caller: "lu.checkpoint:ship-fetch" }, { caller: "lu.checkpoint" },
    { caller: "lu.checkpoint-bounded", syncWaitMs: 250 }]);
});

test("R4.1 the checkpoint budget passes its port name to the persist it guards", () => {
  const seen = [];
  const budget = createCheckpointBudget({ persist: (nowMs, port) => { seen.push(port); return true; }, log: null });
  assert.equal(budget.checkpoint("haulerMoveup", 1000), true, "outside a tick: exempt, persists");
  budget.beginTick(2000);
  assert.equal(budget.checkpoint("collections", 2000), true, "first port of the tick holds the budget");
  budget.endTick();
  assert.deepEqual(seen, ["haulerMoveup", "collections"]);
});

test("R4.3 every persistStateDurably site in livingUniverseRuntime passes a label", () => {
  const file = path.resolve(__dirname, A, "livingUniverseRuntime.js");
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const unlabelled = [];
  lines.forEach((line, index) => {
    if (/function persistStateDurably\(/.test(line)) return;
    // A bare reference handed to a port: its calls cannot carry a label.
    if (/[:=(,]\s*persistStateDurably\s*[,)}]/.test(line) || /:\s*persistStateDurably\s*$/.test(line)) {
      unlabelled.push(`${index + 1}: ${line.trim()}`);
    }
    // A direct call with only the time argument.
    for (const match of line.matchAll(/persistStateDurably\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
      if (!match[1].includes(",")) unlabelled.push(`${index + 1}: ${line.trim()}`);
    }
  });
  assert.deepEqual(unlabelled, [], "label each lu.checkpoint site: persistStateDurably(nowMs, \"<module>\") or luCheckpoint(\"<module>\")");
});
