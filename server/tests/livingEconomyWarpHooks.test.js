"use strict";
require("./helpers/testEnv")();

// The three hooks the warp driver and the Gridcheck lu plugin (/economy, `gridcheck warp`)
// use on the living economy: whether a pulse is running, the saved telemetry snapshots,
// and the pulse's work slice. (Upstream 45793f32.) Telemetry adds NO saved bytes: it
// reads the snapshots the economy already keeps, capped by its own retention.

const test = require("node:test");
const assert = require("node:assert/strict");
const economyModule = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
const { createWorkBudget } = require("../src/space/npc/ambientTraffic/livingEconomyWorkBudget");
const telemetry = require("../src/space/npc/ambientTraffic/livingEconomyTelemetry");

function snapshot(sequence, capturedAtMs) {
  return { sequence, capturedAtMs, periodSeconds: 600, baseline: sequence === 1 };
}

test("the economy answers whether a pulse is running, and lists snapshots from a time on", () => {
  const runtime = economyModule.createLivingEconomyRuntime();
  assert.equal(typeof runtime.getPulsePromise, "function");
  assert.equal(runtime.getPulsePromise(), null, "idle: no pulse");
  assert.deepEqual(runtime.listTelemetrySnapshots(0), [], "no state yet: an empty list, not a throw");
  runtime._testing.setRuntimeStateForTest({
    telemetry: { snapshots: [snapshot(1, 1_000), snapshot(2, 2_000), snapshot(3, 3_000)] },
  });
  assert.deepEqual(runtime.listTelemetrySnapshots().map((row) => row.sequence), [1, 2, 3]);
  assert.deepEqual(runtime.listTelemetrySnapshots(2_000).map((row) => row.sequence), [2, 3]);
  assert.deepEqual(runtime.listTelemetrySnapshots("junk").map((row) => row.sequence), [1, 2, 3]);
  runtime._testing.setPulseActiveForTest(true);
  assert.ok(runtime.getPulsePromise(), "a running pulse is visible to the warp driver");
  runtime._testing.setPulseActiveForTest(false);
  assert.equal(runtime.getPulsePromise(), null);
});

test("listing telemetry saves nothing and adds nothing to the economy state", () => {
  const runtime = economyModule.createLivingEconomyRuntime();
  const state = { telemetry: { snapshots: [snapshot(1, 1_000), snapshot(2, 2_000)] }, marker: "x" };
  runtime._testing.setRuntimeStateForTest(state);
  const before = JSON.stringify(state);
  for (let index = 0; index < 100; index += 1) {
    runtime.listTelemetrySnapshots(0);
    runtime.getPulsePromise();
  }
  assert.equal(JSON.stringify(state), before, "the saved economy state is byte for byte the same");
});

test("the snapshots a world keeps stay bounded by the economy's own retention", () => {
  const retention = telemetry.normalizeTelemetryState({}).retentionSnapshots;
  assert.ok(retention >= 6 && retention <= 10_080, `retention ${retention}`);
  const many = Array.from({ length: retention + 500 }, (_, index) => snapshot(index + 1, index * 600_000));
  const normalized = telemetry.normalizeTelemetryState({ snapshots: many, retentionSnapshots: retention });
  assert.equal(normalized.snapshots.length, retention);
});

test("the pulse's work slice can be raised for a warp and restored", () => {
  const runtime = economyModule.createLivingEconomyRuntime();
  assert.equal(runtime.setWorkBudgetOverrideMs(250), 250);
  assert.equal(runtime.setWorkBudgetOverrideMs(null), null);
  assert.equal(runtime.setWorkBudgetOverrideMs(-3), null, "a bad value clears it");
  assert.equal(runtime.setWorkBudgetOverrideMs("abc"), null);
});

test("a forced checkpoint yields unless the budget is told to ignore force (a warp has nothing else to run)", async () => {
  const normal = createWorkBudget({ budgetMs: 10_000 });
  assert.equal(await normal.checkpoint(true), true);
  const warped = createWorkBudget({ budgetMs: 10_000, honourForce: false });
  assert.equal(await warped.checkpoint(true), false);
});

test("the module-level economy surface carries the hooks (the Gridcheck lu plugin reads them there)", () => {
  for (const name of ["getPulsePromise", "listTelemetrySnapshots", "setWorkBudgetOverrideMs"]) {
    assert.equal(typeof economyModule[name], "function", name);
  }
});
