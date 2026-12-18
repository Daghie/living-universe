"use strict";
// Run alone in the capped evidence runner. Synthetic clock/Map cost, not a
// claim about scene physics or complete live-world tick duration.
require("../helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { performance } = require("node:perf_hooks");
const root = path.resolve(__dirname, "../..");
const watchPath = path.join(root, "src/space/tickStallWatch");
const profilerPath = path.join(root, "src/space/tickProfiler");
const nothing = () => {};
function measure(deep, frames) {
  process.env.EVEJS_TICK_STALL_DEEP_TICKS = deep ? "-1" : "0";
  delete require.cache[require.resolve(watchPath)]; delete require.cache[require.resolve(profilerPath)];
  const watch = require(watchPath), profiler = require(profilerPath);
  const ticks = 1000;
  function tick() {
    watch.beginTick(performance.now());
    profiler.section("livingUniverse", () => {
      for (let i = 0; i < frames; i++) profiler.section("npc.think.combat", nothing);
    });
    watch.finishTick(null, { tickDurationMs: 1, targetTickIntervalMs: 100 });
  }
  for (let i = 0; i < 100; i++) tick();
  const cpu = process.cpuUsage(), start = performance.now();
  for (let i = 0; i < ticks; i++) tick();
  const usage = process.cpuUsage(cpu);
  assert.equal(watch._testing.getFrameDepth(), 0);
  assert.equal(watch._testing.getNestedTotals().length, deep ? 1 : 0);
  return { deep, frames, ticks, usPerTick: (performance.now() - start) * 1000 / ticks,
    cpuUsPerTick: (usage.user + usage.system) / ticks };
}

test("deep timing overhead at 5000 and 20000 nested calls per tick", () => {
  const rows = [];
  for (const frames of [5000, 20000]) for (const deep of [false, true, true, false, false, true]) rows.push(measure(deep, frames));
  const result = { rows };
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
});
