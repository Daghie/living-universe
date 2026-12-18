"use strict";
require("./helpers/testEnv")();

// b30 item 1 step 0 (measure only): at 10k a single expedition mine call took 250-634 ms and
// the 10k logs could not say which part. The mine port now logs the slowest call of each
// minute with its branch; these rows prove the record names the branch and changes nothing.
const test = require("node:test");
const assert = require("node:assert/strict");

function minePort(t, slowPart, slowMs = 60) {
  let ports;
  const lines = [], warnings = [];
  t.mock.method(require("../src/space/npc/ambientTraffic/livingLowsecExpeditions"), "createExpeditions", d => {
    ports = d; return {};
  });
  t.mock.method(require("../src/_secondary/pirateMining"), "createPirateMining", () => () => {});
  t.mock.method(require("../src/space/npc/ambientTraffic/livingEconomyReprocessing"), "listOreGoods", () => []);
  t.mock.method(require("../src/utils/logger"), "info", line => { lines.push(String(line)); });
  t.mock.method(require("../src/utils/logger"), "warn", line => { warnings.push(String(line)); });
  // A fake clock: the runtime times each part with perf_hooks performance.now(), so a spin advances this
  // clock instead of burning wall time. Load on the machine cannot change a measured part (it was a
  // flake: a pre-empted "fast" part read over 50 ms, a 60 ms call read over the 100 ms WARN line).
  const clock = { ms: 1_000 };
  t.mock.method(require("perf_hooks").performance, "now", () => clock.ms);
  const spin = ms => { clock.ms += ms; };
  const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime");
  delete require.cache[runtimePath];
  require(runtimePath).createExpeditionRuntime({
    world: { getAsteroidBeltsForSystem: () => [], getStationByID: () => ({}) },
    runtime: () => ({ scenes: new Map() }), offGrid: () => ({ listOffGridMineables: () => [] }),
    register() {}, nativeReady: () => false, captureCargo() {}, captureHulls() {}, stopMining() {},
    continueMining: () => { if (slowPart === "continue") spin(slowMs); return false; },
    mineVirtual: () => { if (slowPart === "virtual") spin(slowMs); return true; },
  });
  return { ports, lines, warnings };
}
const wing = materialized => ({ flightID: "w", materialized, miningFleetID: "m", miningManifest: {},
  lowsecExpedition: { ownerID: "o", typeID: 1229 } });
const site = { systemID: 30002000, anchorID: 1, dutyAnchorID: 1 };
const slowest = lines => JSON.parse(lines.find(line => line.startsWith("[LowsecMine]")).split("slowest=")[1]);

for (const part of ["virtual", "continue"]) {
  test(`step 0: the slowest mine call of a minute is logged with its branch (slow ${part})`, t => {
    const { ports, lines, warnings } = minePort(t, part);
    assert.equal(ports.mine(wing(false), site, 60_000, false), false, "not due: answer as before");
    assert.equal(ports.mine(wing(false), site, 60_001, true), true, "due: settled and home, as before");
    assert.deepEqual(lines, [], "nothing logged inside the minute");
    ports.mine(wing(false), site, 120_000, false);
    assert.equal(lines.length, 1);
    const record = slowest(lines);
    assert.equal(record.branch, "virtual");
    assert.equal(record.continued, true);
    assert.equal(record.seedBaselines, true);
    assert.ok(record.ms >= 50, `slow call recorded at ${record.ms} ms`);
    assert.ok(record.parts[part] >= 50, `the slow part is named: ${JSON.stringify(record.parts)}`);
    assert.ok(record.parts[part === "virtual" ? "continue" : "virtual"] < 50);
    assert.ok(record.parts.route >= 0, "the route part is timed");
    assert.match(lines[0], /calls=2 /);
    assert.deepEqual(warnings, [], "a 60 ms call is below the WARN line");
  });
}

test("step 0: a mine call of 100 ms or more is one WARN line naming flight, branch and ms", t => {
  const { ports, warnings } = minePort(t, "virtual", 110);
  assert.equal(ports.mine(wing(false), site, 60_000, true), true, "answer as before");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^\[LowsecMine\] slow mine call \d+(\.\d)? ms: /);
  const record = JSON.parse(warnings[0].split(" ms: ")[1]);
  assert.equal(record.flightID, "w");
  assert.equal(record.branch, "virtual");
  assert.ok(record.parts.virtual >= 100);
  ports.mine(wing(false), site, 65_000, true);
  assert.equal(warnings.length, 1, "at most one WARN line per 10 s");
  ports.mine(wing(false), site, 75_000, true);
  assert.equal(warnings.length, 2);
});

test("step 0: a minute of fast calls logs nothing while the tick profile is off", t => {
  const { ports, lines } = minePort(t, null);
  ports.mine(wing(true), site, 60_000, false);
  ports.mine(wing(false), site, 60_500, true);
  ports.mine(wing(false), site, 120_000, false);
  assert.deepEqual(lines, []);
});
