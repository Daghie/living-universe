"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMiningAccrualPause } = require("../src/_secondary/miningAccrualPause");

const MIN = 60_000;
function make() {
  const episodes = new Map(), marks = [];
  const logs = [];
  const pause = createMiningAccrualPause({ episodeStartedAt: id => episodes.get(id), mark: f => marks.push(f.flightID), log: l => logs.push(l) });
  const flight = () => ({ flightID: "f1", lowsecExpedition: { miningStartedAtMs: 1000 }, miningManifest: { virtualCheckpointAtMs: 2000 } });
  return { episodes, marks, logs, pause, flight };
}

test("while hiding the gate skips mining and writes nothing", () => {
  const { episodes, marks, pause, flight } = make(), f = flight();
  episodes.set("f1", 5000);
  for (let t = 6000; t < 6000 + 10 * MIN; t += MIN) assert.equal(pause.gate(f, t), true);
  assert.deepEqual(marks, []);
  assert.equal(f.lowsecExpedition.miningStartedAtMs, 1000);
  assert.equal(f.miningManifest.virtualCheckpointAtMs, 2000);
});

test("first tick after the episode moves the windows by the hidden time, once", () => {
  const { episodes, marks, logs, pause, flight } = make(), f = flight();
  episodes.set("f1", 5000);
  assert.equal(pause.gate(f, 6000), true);
  assert.equal(logs.length, 0, "nothing logged while paused");
  episodes.delete("f1");
  assert.equal(pause.gate(f, 5000 + 10 * MIN, { arrived: false }), true, "still flying back");
  assert.equal(pause.gate(f, 5000 + 12 * MIN), false);
  assert.equal(f.lowsecExpedition.miningStartedAtMs, 1000 + 12 * MIN);
  assert.equal(f.miningManifest.virtualCheckpointAtMs, 2000 + 12 * MIN);
  assert.deepEqual(marks, ["f1"]);
  assert.equal(logs.length, 1, "one line per pause end");
  assert.equal(logs[0].extra.pausedMs, 12 * MIN);
  assert.equal(logs[0].flightID, "f1");
  assert.equal(pause.gate(f, 5000 + 13 * MIN), false);
  assert.equal(f.lowsecExpedition.miningStartedAtMs, 1000 + 12 * MIN);
  assert.equal(pause.size(), 0);
});

test("a settle during the pause pays pre-pause time only and does not shift twice", () => {
  const { episodes, pause, flight } = make(), f = flight();
  episodes.set("f1", 5000);
  pause.gate(f, 6000);
  assert.equal(pause.settleShift(f, 5000 + 10 * MIN), true);
  assert.equal(f.miningManifest.virtualCheckpointAtMs, 2000 + 10 * MIN);
  episodes.delete("f1");
  pause.gate(f, 5000 + 15 * MIN);
  assert.equal(f.lowsecExpedition.miningStartedAtMs, 1000 + 15 * MIN, "5 more minutes only");
});

test("no episode: nothing moves; non-finite and ahead-of-now values are safe", () => {
  const { pause } = make();
  const f = { flightID: "f2", lowsecExpedition: { miningStartedAtMs: undefined }, miningManifest: {} };
  assert.equal(pause.gate(f, 9000), false);
  assert.equal(pause.settleShift(f, 9000), false);
});

test("site journey (mining_continuation): no mining call while hiding or re-flying, window moved once at the belt", () => {
  const { createMiningSiteJourney } = require("../src/_secondary/miningSiteJourney");
  const episodes = new Map(), mined = [];
  const pause = createMiningAccrualPause({ episodeStartedAt: id => episodes.get(id), mark() {} });
  const site = createMiningSiteJourney({ accrualPause: pause, mark() {}, route: () => ({}), duration: () => 5 * MIN,
    nativeReady: () => false, mine: () => { mined.push(1); return false; }, journeys: () => ({}) });
  const flight = { flightID: "f1", family: "miner", miningManifest: { cycleID: "o1", virtualCheckpointAtMs: 0 },
    miningSiteJourney: { ownerID: "o1", status: "mining", miningStartedAtMs: 0, workDurationMs: 5 * MIN },
    missionJourney: { kind: "mining_continuation", ownerID: "o1", status: "arrived", stage: "waiting" }, nextTransitionAtMs: 0 };
  episodes.set("f1", 10_000);
  for (const t of [20_000, 20 * MIN]) { site.tick({}, flight, t); }
  assert.equal(mined.length, 0, "a window already elapsed, but hiding: no mining call");
  episodes.delete("f1");
  flight.missionJourney.stage = "travel";
  site.tick({}, flight, 25 * MIN);
  assert.equal(mined.length, 0, "re-flying");
  flight.missionJourney.stage = "holding";
  site.tick({}, flight, 30 * MIN);
  assert.equal(flight.miningSiteJourney.miningStartedAtMs, 30 * MIN - 10_000, "moved by the hidden + re-fly time, once");
  assert.equal(mined.length, 0, "window not elapsed yet after the move");
});

test("a retired hiding flight and a disabled world leave no pause entries", () => {
  const { episodes, pause, flight } = make(), a = flight(), b = { ...flight(), flightID: "f2" };
  episodes.set("f1", 5000); episodes.set("f2", 5000);
  pause.gate(a, 6000); pause.gate(b, 6000);
  assert.equal(pause.size(), 2);
  pause.forget("f1");                 // removeFlightFromSchedule
  assert.equal(pause.size(), 1);
  pause.clear();                      // cleanupDisabled
  assert.equal(pause.size(), 0);
});
