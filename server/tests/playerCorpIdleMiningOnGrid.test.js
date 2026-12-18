"use strict";

require("./helpers/testEnv")();

// b33 slice 1: idleMining.plan with onGridMs and a watched (occupied) belt.
// Fakes only: no reference data needed.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createIdleMining } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpIdleMining"));

const HOME = 30000142;
const BELT = 40009001;
const MIN = 60 * 1000;

function make({ occupied = false } = {}) {
  const runs = [];
  const idle = createIdleMining({
    offGrid: {
      buildOffGridYieldSnapshots: () => [{ fake: true }],
      listOffGridMineables: () => [{ entityID: 1, yieldTypeID: 1230 }],
      runOffGridMiningCycles: (args) => { runs.push(args); return { allocations: [{ entityID: 1, requestedQuantity: 10, transferredQuantity: 10, yieldTypeID: 1230, unitVolume: 0.1 }], cyclesRun: 1 }; },
    },
    miningState: {},
    belts: () => [{ itemID: BELT }],
    neighbours: () => [],
    skillMap: () => ({}),
    holdCapacityM3: () => 1000,
    getScene: () => (occupied ? { sessions: new Map([[1, {}]]) } : null),
  });
  return { idle, runs };
}

const request = (extra = {}) => ({ homeSystemID: HOME, shipTypeID: 1, windowMs: 30 * MIN, nowMs: 1, random: () => 0.5, ...extra });

test("an occupied belt is still skipped with no on-grid time (today's behaviour)", () => {
  const { idle } = make({ occupied: true });
  const planned = idle.plan(request({ preferBeltID: BELT }));
  assert.equal(planned.success, false);
  assert.equal(planned.errorMsg, "BELTS_OCCUPIED");
});

test("the watched belt (on-grid time > 0) is planned even in an occupied system, for the time not on grid", () => {
  const { idle, runs } = make({ occupied: true });
  const planned = idle.plan(request({ preferBeltID: BELT, onGridMs: 10 * MIN }));
  assert.equal(planned.success, true);
  assert.equal(planned.data.beltID, BELT);
  // 30 min window - 10 min on grid - 3 min trip base (home system, 0 jumps)
  assert.equal(planned.data.minedMs, 17 * MIN, "G comes off the window BEFORE the trip deduction");
  assert.equal(runs[0].elapsedMs, 17 * MIN);
});

test("on grid for the whole window: success with zero allocations, nothing for the virtual commit", () => {
  const { idle, runs } = make({ occupied: true });
  const planned = idle.plan(request({ preferBeltID: BELT, onGridMs: 30 * MIN }));
  assert.equal(planned.success, true);
  assert.deepEqual(planned.data.allocations, []);
  assert.equal(planned.data.minedMs, 0);
  assert.equal(runs.length, 0, "no cycles are run");
});

test("on-grid time does not unlock any other occupied belt", () => {
  const { idle } = make({ occupied: true });
  const planned = idle.plan(request({ preferBeltID: BELT + 1, onGridMs: 10 * MIN }));
  assert.equal(planned.success, false);
  assert.equal(planned.errorMsg, "BELTS_OCCUPIED");
});
