"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function fixture() {
  const logs = [], module = { exports: {} };
  let ns = 0n;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/space/tickProfiler.js"), "utf8"), {
    module, exports: module.exports,
    require: name => name.includes("logger") ? { info: line => logs.push(line) } : {
      isEnabled: () => false, enterFrame: () => 0, exitFrame() {},
    },
    process: { env: { EVEJS_TICK_PROFILE: "1", EVEJS_TICK_PROFILE_EVERY: "1" },
      hrtime: { bigint: () => ns } },
  });
  return { p: module.exports, logs, spend: ms => { ns += BigInt(ms) * 1000000n; } };
}

test("after-tick telemetry stays visible without creating a negative tick remainder", () => {
  const { p, logs, spend } = fixture();
  p.section("livingProtection", () => spend(3));
  p.recordTickTotal(5);
  p.sectionOutsideTick("performanceTelemetry", () => spend(10));
  p.tickBoundary();
  assert.match(logs[0], /5\.000 ms\/tick total tick work/);
  assert.match(logs[0], /other\(uninstrumented\)\s+2\.000 ms\/tick/);
  assert.match(logs[0], /performanceTelemetry \(after tick\)\s+10\.000 ms\/tick\s+--/);
  p.section("livingProtection", () => spend(1));
  p.recordTickTotal(2);
  p.tickBoundary();
  assert.doesNotMatch(logs[1], /performanceTelemetry/, "after-tick costs reset with the reporting window");
});

test("nested inline cycles preserve inclusive samples without inflating the tick", () => {
  const { p, logs, spend } = fixture();
  const loop = p.now();
  spend(1);
  const modules = p.now();
  spend(2);
  const cycle = p.now();
  spend(4);
  assert.equal(p.add("mv.entityLoop.effects.turret", cycle), 4);
  assert.equal(p.add("mv.entityLoop.effects", modules), 6);
  assert.equal(p.add("mv.entityLoop", loop), 7);
  p.recordTickTotal(9);
  const { subsystemMs } = p.takeTickBreakdown(9);
  assert.equal(subsystemMs["mv.entityLoop"], 1);
  assert.equal(subsystemMs["mv.entityLoop.effects"], 2);
  assert.equal(subsystemMs["mv.entityLoop.effects.turret"], 4);
  p.tickBoundary();
  assert.match(logs[0], /↳ mv\.entityLoop\.effects\.turret\s+4\.000 ms\/tick/);
  assert.match(logs[0], /other\(uninstrumented\)\s+2\.000 ms\/tick/);
});

test("prepare and finalize remain separate phases while actual child spans do not add twice", () => {
  const { p, logs, spend } = fixture();
  p.section("livingUniverse:prepare", () => spend(2));
  p.section("livingUniverse", () => p.section("livingUniverse.flights", () => spend(3)));
  p.section("livingUniverse:finalize", () => spend(1));
  p.recordTickTotal(8);
  p.tickBoundary();
  assert.match(logs[0], /other\(uninstrumented\)\s+2\.000 ms\/tick/);
});
