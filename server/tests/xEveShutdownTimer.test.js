"use strict";

// SHUT-XEVE: once the game store has started its shutdown flush, the X-Eve
// scheduler timer must not run a pass. A pass then could only write after
// close -- the exit flush found X-Eve rows dirty that way -- so the timer stays
// disarmed until the process is gone.
require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..");
const {
  XEveRuntime,
} = require(path.join(repoRoot, "src/services/xEve/xEveRuntime"));
const {
  createStateStore,
  createMemoryRepository,
} = require(path.join(repoRoot, "src/services/xEve/xEveState"));

const T0 = 1_700_000_000_000;

test("the scheduler timer runs no pass once the game store is shutting down", async () => {
  let shuttingDown = true;
  const repo = {
    ...createMemoryRepository(),
    isShutdownInProgress: () => shuttingDown,
  };
  const stateStore = createStateStore({ repo });
  const runtime = new XEveRuntime({
    stateStore,
    clock: () => T0,
    options: { enabled: true, schedulerIntervalMs: 250 },
  });
  assert.equal(runtime.start().success, true);

  let passes = 0;
  let handoffs = 0;
  runtime.runDueWork = () => {
    passes += 1;
    return { success: true };
  };
  runtime.maintainPersistence = () => {
    handoffs += 1;
    return { success: true };
  };

  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(passes, 0, "no scheduler pass after shutdown started");
    assert.equal(handoffs, 0, "no persistence handoff after shutdown started");
    assert.equal(runtime.timer, null, "the timer stays disarmed");

    // A store that is not shutting down keeps its ordinary timer: the guard
    // only answers for the shutdown latch, nothing else.
    shuttingDown = false;
    runtime._armTimer();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(passes, 1, "a live store gets its pass back");
  } finally {
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = null;
    runtime.started = false;
  }
});
