"use strict";

// #617 option A, step 3 skeleton: the template every stage fix copies, and proof the helper bites.
require("./helpers/testEnv")();
// Planted violations must never reach the census file (EVEJS_ECONOMY_DELTA_DETECTOR_OUT): a real finding stays distinguishable.
delete process.env.EVEJS_ECONOMY_DELTA_DETECTOR_OUT;
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const { build, runStageChecked } = require("./helpers/economyStageDetector");

test("port exposes the named marks a stage fix uses", () => {
  const { runtime } = build();
  const port = runtime._testing.buildPulsePort();
  for (const name of ["markEconomyDirty", "markEconomyRemoved", "markEconomyTelemetryDirty",
    "markEconomyClocksDirty", "markEconomyMineralPolicyDirty", "markEconomyMetaDirty"]) {
    assert.equal(typeof port[name], "function", name);
  }
});

test("a stage that mutates a row and names it is clean; the same stage without the mark is reported", async () => {
  const { runtime } = build(s => { s.jobs.j1 = { jobID: "j1", n: 0 }; });
  const stageId = runtime._testing.getPulseRegistry().list()[0].id;
  assert.deepEqual(await runStageChecked(runtime, stageId, {
    runOverride: async ({ port }) => { port.runtimeState.jobs.j1.n = 1; port.markEconomyDirty("jobs", "j1"); },
  }), []);
  const found = await runStageChecked(runtime, stageId, {
    runOverride: async ({ port }) => { port.runtimeState.jobs.j1.n = 2; },
  });
  assert.deepEqual(found.map(v => `${v.kind}:${v.collection}:${v.id}`), ["row:jobs:j1"]);
});

test("a mineral-policy change is only clean with its own mark", async () => {
  const { runtime } = build();
  const stageId = runtime._testing.getPulseRegistry().list()[0].id;
  assert.equal((await runStageChecked(runtime, stageId, {
    runOverride: async ({ port }) => { port.runtimeState.mineralReservePolicy = { v: 1 }; },
  })).length, 1);
  assert.deepEqual(await runStageChecked(runtime, stageId, {
    runOverride: async ({ port }) => { port.runtimeState.mineralReservePolicy = { v: 2 }; port.markEconomyMineralPolicyDirty(); },
  }), []);
});

// #617 A C1 world findings (24 Nov): the two patterns the world-lane detector run found.
test("a recorded stage failure names the meta row it changed (world finding: meta/stageFailures)", async () => {
  const { runtime } = build();
  const stageId = runtime._testing.getPulseRegistry().list()[0].id;
  const found = await runStageChecked(runtime, stageId, {
    runOverride: async () => { runtime._testing.reportFailureForTest("someStage", { jobID: "j" }, new Error("boom")); },
  });
  assert.deepEqual(found, [], "reportFailure marks meta dirty");
  assert.equal(runtime._testing.getRuntimeState().stageFailures.someStage.failures, 1);
});

test("a recorded stage failure does not bump the allocation epoch (R21)", () => {
  const { runtime } = build();
  const t = runtime._testing;
  const before = t.getAllocationEpochForTest();
  t.reportFailureForTest("someStage", { jobID: "j" }, new Error("boom"));
  assert.equal(t.getAllocationEpochForTest(), before, "markEconomyMetaDirty would bump it and force an allocation-index rebuild per failing pass");
  assert.equal(t.getDirtyShape().economyDirty, true, "still marked for persistence");
});

test("the mineral-policy dirty flag is only ever set by its mark functions (world finding: mineralPolicy blind spot)", () => {
  const source = require("fs").readFileSync(
    require("path").join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8");
  const direct = source.match(/persistenceMineralPolicyDirty = true/g) || [];
  assert.equal(direct.length, 2, "markEconomyFullRewrite + markEconomyMineralPolicyDirty only");
  assert.match(source, /markEconomyMineralPolicyDirty\(\);\r?\n\s*invalidateIndustryProjection\(\);\r?\n\s*return runtimeState\.mineralReservePolicy;/);
});
