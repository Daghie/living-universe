"use strict";

// L6 (#48, b29 perf): the economy pulse yields between stages, and the largest
// unbroken slice (~250 ms at 5k) was known only for the whole pulse. Each stage
// now carries maximumSliceMs: the longest the game thread was held inside THAT
// stage in one go -- only the part of a slice that ran in the stage -- so a run
// names the stage to split next.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createWorkBudget } = require("../src/space/npc/ambientTraffic/livingEconomyWorkBudget");

test("each stage records its own longest unbroken slice", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const budget = createWorkBudget({ budgetMs: 4 });

  // a: 10 ms without a checkpoint.
  await budget.runStage("a", async () => { clock += 10; });
  assert.equal(await budget.checkpoint(), true, "10 ms is over the 4 ms budget: yield");

  // b: 2 ms, a checkpoint that does not yield (under budget), 3 ms more, a
  // checkpoint that yields (5 ms), then 1 ms.
  await budget.runStage("b", async () => {
    clock += 2;
    assert.equal(await budget.checkpoint(), false);
    clock += 3;
    assert.equal(await budget.checkpoint(), true);
    clock += 1;
  });

  // c: starts inside the slice b left open (1 ms old) and adds 2 ms. Its own
  // part is 2 ms, not the 3 ms of the whole slice.
  await budget.runStage("c", async () => { clock += 2; });

  const { stages, maximumSliceMs } = budget.finish();
  assert.equal(stages.a.maximumSliceMs, 10);
  assert.equal(stages.b.maximumSliceMs, 5);
  assert.equal(stages.c.maximumSliceMs, 2);
  assert.equal(stages.c.lastMaximumSliceMs, 2);
  assert.equal(maximumSliceMs, 10, "the pulse-wide figure is unchanged");
});

test("time spent waiting on another service is not a slice of the stage", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const budget = createWorkBudget({ budgetMs: 4 });
  await budget.runStage("waits", async () => {
    clock += 2;
    await budget.waitFor("market", async () => { clock += 50; });
    clock += 1;
  });
  assert.equal(budget.finish().stages.waits.maximumSliceMs, 2);
});

// b29 T2 item D: a step timed inside a stage (nested runStage) names the step, and the
// stage around it still reads the whole unbroken hold. Base: a slice closed by a yield
// inside the step was charged to the step only, so the stage read 1 ms instead of 100.
test("a step inside a stage charges both the step and the stage", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const budget = createWorkBudget({ budgetMs: 4 });
  await budget.runStage("plan", async () => {
    await budget.runStage("plan.targets", async () => {
      clock += 100;
      assert.equal(await budget.checkpoint(), true);
      clock += 1;
    });
    await budget.runStage("plan.opportunities", async () => { clock += 20; });
  });
  const stages = budget.finish().stages;
  assert.equal(stages["plan.targets"].maximumSliceMs, 100);
  assert.equal(stages["plan.opportunities"].maximumSliceMs, 20);
  assert.equal(stages.plan.maximumSliceMs, 100, "the stage's own longest hold includes its step's");
});
