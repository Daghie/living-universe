"use strict";
// The always-on tick breakdown (stock 261115.2, read by the server health monitor)
// with LU's cost guard: with EVEJS_TICK_PROFILE off only shallow sections and
// phases are timed, nothing is timed outside a runtime tick, and the parts still
// add up to the tick. server/src/space/tickProfiler.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = path.join(__dirname, "../src/space/tickProfiler.js");

function fixture(env = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(SOURCE, "utf8"), {
    module, exports: module.exports,
    require: (name) => (name.includes("logger") ? { info() {} } : {
      isEnabled: () => false, enterFrame: () => 0, exitFrame() {},
    }),
    process: { env, hrtime: { bigint: () => 0n } },
  });
  const p = module.exports;
  let nowMs = 0;
  let reads = 0;
  p._testing.setClock(() => { reads += 1; return nowMs; });
  return {
    p,
    spend(ms) { nowMs += ms; },
    reads() { return reads; },
  };
}

const sum = (subsystemMs) => Object.values(subsystemMs).reduce((a, b) => a + b, 0);

test("log off: a section or phase inside a section is not timed; its time stays in the parent", () => {
  const { p, spend, reads } = fixture();
  p.tickBoundary();
  p.beginScene({ systemID: 30000142 });
  p.section("npc", () => {
    spend(1);
    const before = reads();
    p.section("npc.think", () => spend(2));
    const phase = p.now();
    spend(3);
    p.add("npc.think.combat", phase);
    assert.equal(reads(), before, "no clock read for the deep section or phase");
    assert.equal(phase, null);
  });
  p.endScene({ systemID: 30000142 }, 6);
  const breakdown = p.takeTickBreakdown(6);
  assert.equal(breakdown.subsystemMs.npc, 6);
  assert.equal(breakdown.subsystemMs["npc.think"], undefined);
  assert.equal(breakdown.subsystemMs["npc.think.combat"], undefined);
  assert.equal(breakdown.worstScene.topLabel, "npc");
});

test("log off: shallow sections and phases are timed, and a section inside an mv.* phase is shallow", () => {
  const { p, spend } = fixture();
  p.tickBoundary();
  p.section("livingUniverse", () => spend(2));
  p.beginScene({ systemID: 30000142 });
  const loop = p.now();
  spend(1);
  p.section("superTitanShow", () => spend(4));
  p.add("mv.entityLoop", loop);
  p.endScene({ systemID: 30000142 }, 5);
  const breakdown = p.takeTickBreakdown(7);
  assert.equal(breakdown.subsystemMs.livingUniverse, 2);
  assert.equal(breakdown.subsystemMs.superTitanShow, 4);
  assert.equal(breakdown.subsystemMs["mv.entityLoop"], 1, "self time: the nested section is subtracted");
});

test("log off: nothing is timed between takeTickBreakdown and the next tickBoundary", () => {
  const { p, spend, reads } = fixture();
  p.tickBoundary();
  p.takeTickBreakdown(0);
  const before = reads();
  // Off-tick NPC work: npcRuntime's tickControllersByEntityID, dormancy, anchor relevance.
  p.section("npc", () => p.section("npc.think", () => spend(5)));
  const phase = p.now();
  p.add("npc.think.combat", phase);
  assert.equal(reads(), before);
  assert.equal(phase, null);
  p.tickBoundary();
  const breakdown = p.takeTickBreakdown(0);
  assert.deepEqual(Object.keys(breakdown.subsystemMs), []);
});

test("the parts add up to the tick, runtime.outsideScenes included", () => {
  const { p, spend } = fixture();
  p.tickBoundary();
  p.section("structures", () => spend(1));
  p.section("scene.prepare", () => spend(1));
  p.beginScene({ systemID: 30000001 });
  p.section("npc", () => spend(3));
  spend(2); // unsectioned scene work -> scene.other
  p.endScene({ systemID: 30000001 }, 5);
  spend(4); // after the scenes, inside the tick -> runtime.outsideScenes
  const breakdown = p.takeTickBreakdown(11);
  assert.equal(breakdown.subsystemMs["scene.other"], 2);
  assert.equal(breakdown.subsystemMs[p.OUTSIDE_SCENES_LABEL], 4);
  assert.equal(sum(breakdown.subsystemMs), 11);
});

test("a hazard-blocked scene closed by endScene leaves the next scene and tick-level sections correct", () => {
  const { p, spend } = fixture();
  p.tickBoundary();
  p.beginScene({ systemID: 30000001 });
  p.section("npc", () => spend(2));
  p.endScene({ systemID: 30000001 }, 2); // blocked: closed before `continue`
  p.beginScene({ systemID: 30000002 });
  p.section("drone", () => spend(3));
  p.endScene({ systemID: 30000002 }, 3);
  p.section("scene.dormantCleanup", () => spend(1));
  const breakdown = p.takeTickBreakdown(6);
  assert.equal(breakdown.subsystemMs.npc, 2);
  assert.equal(breakdown.subsystemMs.drone, 3);
  assert.equal(breakdown.subsystemMs["scene.dormantCleanup"], 1);
  assert.equal(breakdown.worstScene.systemID, 30000002);
  assert.equal(sum(breakdown.subsystemMs), 6);
});

test("log on: every section is timed, deep ones included", () => {
  const { p, spend } = fixture({ EVEJS_TICK_PROFILE: "1", EVEJS_TICK_PROFILE_EVERY: "1000" });
  p.tickBoundary();
  p.beginScene({ systemID: 30000142 });
  p.section("npc", () => {
    spend(1);
    const phase = p.now();
    spend(4);
    p.add("npc.think.combat", phase);
  });
  p.endScene({ systemID: 30000142 }, 5);
  const breakdown = p.takeTickBreakdown(5);
  assert.equal(breakdown.subsystemMs.npc, 1);
  assert.equal(breakdown.subsystemMs["npc.think.combat"], 4);
});
