"use strict";

// W5: finishPending's deadline bounds the WAIT (it starts when the step first answers pending), not the work. A long first attempt
// (a whole start-up) must not spend the budget the worker's acknowledgement needs (world-lane row 'before the listener', r88).
const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { finishPending } = require("./helpers/finishPending");

test("a long first attempt does not spend the wait budget: pending once, then done", async () => {
  let calls = 0;
  const result = await finishPending(async () => { calls += 1; if (calls === 1) { await delay(400); return false; } return { livingState: true }; },
    r => Boolean(r && r.livingState), "long-first", 200);
  assert.equal(calls, 2);
  assert.deepEqual(result, { livingState: true });
});

test("a step that stays pending still fails at the wait budget, with the same message", async () => {
  const started = Date.now();
  await assert.rejects(finishPending(async () => false, r => r === true, "forever", 200), /forever stayed pending past the fixture deadline; last=false/);
  const took = Date.now() - started;
  assert.ok(took >= 190 && took < 2000, `failed after the wait budget, not later: ${took} ms`);
});
