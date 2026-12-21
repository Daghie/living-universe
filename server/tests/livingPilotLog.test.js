"use strict";

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const {
  MAX_LINES_PER_WINDOW,
  MAX_TRACKED_FLIGHTS,
  WINDOW_MS,
  createPilotLog,
} = require(path.join(__dirname, "../src/_secondary/livingPilotLog/livingPilotLog"));

function harness(debugAll = false) {
  const lines = [];
  let t = 1_000;
  const pilotLog = createPilotLog({ info: (l) => lines.push(l), now: () => t, debugAll: () => debugAll });
  return { lines, pilotLog, advance: (ms) => { t += ms; } };
}

test("writes one line in the documented format", () => {
  const { lines, pilotLog } = harness();
  pilotLog.logState({ observed: true,
    flightID: "living_flight_7", entityID: 4100, systemID: 30000142,
    from: "TRAVEL", to: "DOCKED", reason: "arrived at station",
  });
  assert.deepEqual(lines, [
    "[LivingPilot] flight=living_flight_7 ship=4100 system=30000142 state=TRAVEL->DOCKED reason=arrived_at_station",
  ]);
  assert.match(lines[0], /^\[LivingPilot\] flight=\S+ ship=\d+ system=\d+ state=\S+->\S+ reason=\S+$/);
});

test("missing ship logs ship=0; identical consecutive states are dropped per flight+ship", () => {
  const { lines, pilotLog } = harness();
  const base = { flightID: "f1", systemID: 1, from: "A", reason: "r" };
  assert.equal(pilotLog.logState({ observed: true, ...base, to: "B" }), true);
  assert.equal(pilotLog.logState({ observed: true, ...base, to: "B" }), false);
  assert.equal(pilotLog.logState({ observed: true, ...base, entityID: 9, to: "B" }), true, "other ship, own state");
  assert.equal(pilotLog.logState({ observed: true, ...base, to: "C" }), true);
  assert.equal(pilotLog.logState({ observed: true, ...base, to: "B" }), true, "B again after C is a change");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /ship=0 /);
});

test("caps lines per flight per minute and reports suppressed=K once", () => {
  const { lines, pilotLog, advance } = harness();
  for (let i = 0; i < MAX_LINES_PER_WINDOW + 5; i += 1) {
    pilotLog.logState({ observed: true, flightID: "f1", systemID: 1, from: "x", to: `s${i}`, reason: "r" });
  }
  assert.equal(lines.length, MAX_LINES_PER_WINDOW);
  // another flight is unaffected
  assert.equal(pilotLog.logState({ observed: true, flightID: "f2", systemID: 1, from: "x", to: "s", reason: "r" }), true);
  advance(WINDOW_MS + 1);
  pilotLog.logState({ observed: true, flightID: "f1", systemID: 1, from: "x", to: "next", reason: "r" });
  const suppressedLines = lines.filter((l) => l.includes("suppressed="));
  assert.deepEqual(suppressedLines, ["[LivingPilot] flight=f1 suppressed=5"]);
  assert.match(lines[lines.length - 1], /state=x->next/);
});

test("flush writes pending suppressed counts once", () => {
  const { lines, pilotLog } = harness();
  for (let i = 0; i < MAX_LINES_PER_WINDOW + 2; i += 1) {
    pilotLog.logState({ observed: true, flightID: "f1", systemID: 1, from: "x", to: `s${i}`, reason: "r" });
  }
  pilotLog.flush();
  pilotLog.flush();
  assert.equal(lines.filter((l) => l.includes("suppressed=2")).length, 1);
});

test("unobserved, uninvolved calls write nothing unless the debug switch is on", () => {
  const quiet = harness(false);
  assert.equal(quiet.pilotLog.logState({ flightID: "f1", systemID: 1, from: "a", to: "b", reason: "r" }), false);
  assert.equal(quiet.pilotLog.size(), 0, "a filtered call remembers nothing");
  assert.equal(quiet.lines.length, 0);
  assert.equal(quiet.pilotLog.logState({ flightID: "f1", involved: true, from: "a", to: "b", reason: "r" }), true);
  const loud = harness(true);
  assert.equal(loud.pilotLog.logState({ flightID: "f1", from: "a", to: "b", reason: "r" }), true);
});

test("the per-flight map is bounded and forgetFlight releases a flight", () => {
  const { lines, pilotLog } = harness();
  const total = 2 * MAX_TRACKED_FLIGHTS;
  for (let i = 0; i < total; i += 1) {
    pilotLog.logState({ flightID: "f" + i, observed: true, from: "a", to: "b", reason: "r" });
  }
  assert.equal(lines.length, total);
  assert.equal(pilotLog.size(), MAX_TRACKED_FLIGHTS);
  pilotLog.forget("f" + (total - 1));
  assert.equal(pilotLog.size(), MAX_TRACKED_FLIGHTS - 1);
  // a forgotten flight may log the same state again
  assert.equal(pilotLog.logState({ flightID: "f" + (total - 1), observed: true, from: "a", to: "b", reason: "r" }), true);
});

test("extra renders up to four short sanitized key=value pairs after reason", () => {
  const { lines, pilotLog } = harness();
  pilotLog.logState({
    flightID: "f1", observed: true, systemID: 1, from: "a", to: "b", reason: "lock",
    extra: { Wave: 2, "bad key!": "x y", verdict: "fight", power: "1.5=x", fifth: 5, sixth: 6, long: "z".repeat(80) },
  });
  assert.match(lines[0], / reason=lock wave=2 badkey=x_y verdict=fight power=1\.5:x$/);
  assert.equal(lines[0].split(" ").length, 10);
});

test("scope observed|involved|help also opens the gate; any other scope stays quiet", () => {
  const { lines, pilotLog } = harness(false);
  for (const scope of ["observed", "involved", "help"]) {
    assert.equal(pilotLog.logState({ flightID: "f-" + scope, scope, from: "a", to: "b", reason: "r" }), true);
  }
  assert.equal(pilotLog.logState({ flightID: "f-x", scope: "ambient", from: "a", to: "b", reason: "r" }), false);
  assert.equal(lines.length, 3);
});

test("b5a PL-05: forgetting a flight reports its pending suppressed count first, then drops it", () => {
  const lines = [];
  const pilotLog = createPilotLog({ info: line => lines.push(line), now: () => 1000 });
  for (let i = 0; i < MAX_LINES_PER_WINDOW + 3; i += 1) pilotLog.logState({ flightID: "f1", entityID: i + 1, to: "s" + i, involved: true });
  assert.equal(lines.filter(l => /suppressed=/.test(l)).length, 0);
  pilotLog.forget("f1");
  assert.deepEqual(lines.filter(l => /suppressed=/.test(l)), ["[LivingPilot] flight=f1 suppressed=3"]);
  assert.equal(pilotLog.size(), 0);
  pilotLog.flush();
  assert.equal(lines.filter(l => /suppressed=/.test(l)).length, 1, "reported once");
});
