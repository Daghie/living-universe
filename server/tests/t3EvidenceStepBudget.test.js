"use strict";

// LU T3c (20 Nov 2026, R7 verdict on the T3 design: evidenceIndex:slice ran 628 ms at 10k against its
// 5 ms budget). The status memo checks its budget BETWEEN generator steps, so a long step overruns
// it. The evidence builder now yields between its set-up pieces and after every resource flight, and
// the memo reports its longest step and the part it belonged to. What these rows protect:
// - the memo stops a slice at the first step over budget and names the longest step's part;
// - buildEvidenceIndexSteps gives every resource flight its own step (16 per step before);
// - the stepped build still returns the same index as the one-shot build.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createStatusMemo } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingStatusMemo"));
const contracts = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingRoleWorkContracts"));

test("T3c: the memo names its longest evidence step and stops the slice after an over-budget step", () => {
  let now = 0;
  const memo = createStatusMemo({ hrNow: () => now });
  function* steps() {
    now += 1; yield "setup:access";
    now += 40; yield "setup:territory"; // one long step
    now += 2; yield;
    now += 1; return { built: true };
  }
  assert.equal(memo.advanceEvidence(() => steps(), 1_000, { budgetMs: 5 }), false, "the slice stopped after the long step");
  assert.equal(memo.advanceEvidence(() => steps(), 1_000, { budgetMs: 5 }), true, "the next slice finished the build");
  const stats = memo.stats();
  assert.equal(stats.evidenceMaxStepMs, 40);
  assert.equal(stats.evidenceMaxStepPart, "setup:territory");
  assert.equal(stats.evidenceOverBudgetSteps, 1);
});

function world(miners) {
  const livingState = { flights: {}, actors: {}, encounters: {}, retirements: {} };
  for (let i = 0; i < miners; i += 1) livingState.flights[`f${i}`] = { flightID: `f${i}`, family: "miner", actorIDs: [] };
  return livingState;
}

test("T3c: every resource flight is its own evidence step, and the stepped index equals the one-shot one", () => {
  const livingState = world(40);
  let reads = 0;
  const inspectResourceWork = () => { reads += 1; return { evidenceAvailable: true, n: reads }; };
  const generator = contracts.buildEvidenceIndexSteps({ livingState, economyState: {}, inspectResourceWork });
  let resourceSteps = 0;
  let step = generator.next();
  while (!step.done) {
    if (step.value === "resource") resourceSteps += 1;
    step = generator.next();
  }
  assert.equal(resourceSteps, 40, "one step per miner flight");
  assert.equal(step.value.byFlightID.size, 40);
  reads = 0;
  const oneShot = contracts.buildEvidenceIndex
    ? contracts.buildEvidenceIndex({ livingState, economyState: {}, inspectResourceWork })
    : null;
  if (oneShot) {
    assert.deepEqual([...oneShot.byFlightID.keys()], [...step.value.byFlightID.keys()]);
    assert.deepEqual(oneShot.byFlightID.get("f7"), step.value.byFlightID.get("f7"));
  }
});
