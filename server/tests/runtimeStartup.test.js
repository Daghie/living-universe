"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

test("runtime import stays idle without the legacy environment gate", () => {
  delete process.env.EVEJS_SPACE_RUNTIME_AUTOSTART;
  const runtime = require("../src/space/runtime");
  assert.equal(typeof Object.getOwnPropertyDescriptor(runtime, "scenes").get, "function");
  assert.equal(runtime._tickHandle, null);
  assert.equal(require("../src/space/runtime"), runtime);
  const { observation } = require("../src/space/runtimeObservation");
  assert.deepEqual(observation.listLoadedSolarSystemIDs(), []);
  runtime._lastTickSummary = { tickDurationMs: 12 };
  runtime._recentTickSummaries = [{ tickDurationMs: 12 }];
  assert.deepEqual(observation.getLastRuntimeTickSummary(), { tickDurationMs: 12 });
  assert.deepEqual(observation.getRecentRuntimeTickSummaries(), [{ tickDurationMs: 12 }]);
  assert.equal(runtime._tickHandle, null);
});

test("explicit startup owns one timer on the exported runtime and can restart", () => {
  const runtime = require("../src/space/runtime");
  const originalSet = global.setInterval;
  const originalClear = global.clearInterval;
  const originalTick = runtime.tick;
  let callback;
  let starts = 0;
  let stops = 0;
  const handle = { unref() {} };
  global.setInterval = (fn, delay) => {
    if (delay !== 100) return originalSet(fn, delay);
    callback = fn;
    starts += 1;
    return handle;
  };
  global.clearInterval = (value) => {
    if (value !== handle) return originalClear(value);
    stops += 1;
  };
  runtime.tick = function () { assert.equal(this, runtime); this._lastTickSummary = { tickDurationMs: 19 }; };
  try {
    runtime.startTicking();
    runtime.startTicking();
    assert.equal(starts, 1);
    callback();
    assert.equal(runtime.getLastRuntimeTickSummary().tickDurationMs, 19);
    assert.equal(runtime.stopTicking(), true);
    assert.equal(runtime.stopTicking(), false);
    runtime.startTicking();
    assert.equal(starts, 2);
    runtime.stopTicking();
    assert.equal(stops, 2);
  } finally {
    runtime.stopTicking();
    runtime.tick = originalTick;
    global.setInterval = originalSet;
    global.clearInterval = originalClear;
  }
});
