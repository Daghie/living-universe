"use strict";
require("./helpers/testEnv")();
// b29 perf L1 (plan 19 Nov, FIND-ram R1): one full GC at fixed start-up points, once each, logged, switchable.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const { createBootGc, runtimeGc } = require("../src/_secondary/bootGc");

function harness(extra = {}) {
  const lines = [];
  let gcCalls = 0, now = 0, heap = 4000 * 1024 * 1024;
  const collector = createBootGc({ env: {}, enabled: true, log: { info: l => lines.push(l), warn: l => lines.push("WARN " + l) },
    gc: () => { gcCalls++; now += 1500; heap = Math.max(1000 * 1024 * 1024, heap - 2000 * 1024 * 1024); },
    clock: () => now, memory: () => ({ heapUsed: heap, rss: heap + 500 * 1024 * 1024 }), ...extra });
  return { collector, lines, calls: () => gcCalls };
}

test("L1 a collection runs once per label, measures the pause and heap, and logs one line", () => {
  const { collector, lines, calls } = harness();
  const first = collector.collect("preload");
  assert.deepEqual(first, { label: "preload", pauseMs: 1500, heapBeforeMB: 4000, heapAfterMB: 2000, rssBeforeMB: 4500, rssAfterMB: 2500 });
  assert.equal(collector.collect("preload"), null, "a label never collects twice");
  assert.ok(collector.collect("living-universe"));
  assert.equal(calls(), 2);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], "[BootGc] preload pauseMs=1500 heapMB 4000->2000 rssMB 4500->2500");
  assert.match(lines[1], /^\[BootGc\] living-universe pauseMs=1500 /);
});

test("L1 switched off (EVEJS_BOOT_GC=0, or under node --test) it does nothing at all", () => {
  for (const env of [{ EVEJS_BOOT_GC: "0" }, { NODE_TEST_CONTEXT: "child-v8" }]) {
    let calls = 0;
    const off = createBootGc({ env, gc: () => { calls++; }, log: { info() { throw new Error("no log"); }, warn() { throw new Error("no log"); } } });
    assert.equal(off.enabled, false);
    assert.equal(off.collect("preload"), null);
    assert.equal(off.collectLater("boot-complete", 1), null);
    assert.equal(calls, 0);
  }
  assert.equal(createBootGc({ env: { EVEJS_BOOT_GC: "1", NODE_TEST_CONTEXT: "child-v8" }, gc: () => {} }).enabled, true, "explicitly on beats the test default");
  assert.equal(createBootGc({ env: {} , gc: () => {} }).enabled, true, "on by default in a server");
});

test("L1 no gc function or a failing one is reported, never thrown", () => {
  const none = harness({ gc: null });
  assert.equal(none.collector.collect("preload"), null);
  assert.match(none.lines[0], /^WARN \[BootGc\] preload: no gc function/);
  const bad = harness({ gc: () => { throw new Error("boom"); } });
  assert.equal(bad.collector.collect("preload"), null);
  assert.match(bad.lines[0], /^WARN \[BootGc\] preload: boom/);
});

test("L1 collectLater waits, runs once and does not keep the process alive", async () => {
  const { collector, calls } = harness();
  const timer = collector.collectLater("boot-complete", 20);
  assert.equal(typeof timer.hasRef === "function" ? timer.hasRef() : false, false, "unref'd timer");
  assert.equal(calls(), 0, "not yet");
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(calls(), 1);
  assert.equal(collector.collectLater("boot-complete", 20), null, "already done");
});

test("PF15 the delayed collection is deferred, not skipped, while a player is in space: it runs the first time nobody is", async () => {
  const flying = { value: true };
  const { collector, lines, calls } = harness({ playerInSpace: () => flying.value, retryMs: 20, maxDeferMs: 10_000 });
  collector.collectLater("boot-complete", 10);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(calls(), 0, "still flying: no collection yet");
  assert.deepEqual(lines, ["[BootGc] boot-complete deferred: player in space (retry every 0 s)"], "logged once, not per retry");
  flying.value = false;
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(calls(), 1, "ran later, once nobody was in space");
  assert.equal(collector.collectLater("boot-complete", 10), null, "once per label");
  // A world that always has someone flying: after maxDeferMs it runs anyway, once.
  const always = harness({ playerInSpace: () => true, retryMs: 20, maxDeferMs: 40 });
  always.collector.collectLater("boot-complete", 10);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(always.calls(), 1, "bounded wait, then one collection");
  // A failing probe counts as nobody (a collection must never be lost to a probe error).
  const quiet = harness({ playerInSpace: () => { throw new Error("probe"); } });
  quiet.collector.collectLater("boot-complete", 10);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(quiet.calls(), 1);
  // The start-up points never ask: they run before anyone can be in space.
  const early = harness({ playerInSpace: () => true });
  assert.ok(early.collector.collect("preload"));
});

test("L1 the process probe sees a session in a real scene map and nothing else", () => {
  const runtime = require("../src/space/runtime");
  const { playerInSpaceNow, setScenesSource } = require("../src/_secondary/bootGc");
  assert.equal(runtime.scenes instanceof Map, true);
  assert.equal(playerInSpaceNow(), false, "no scene source handed in: nobody is known to be in space");
  setScenesSource(() => runtime.scenes); // what bootstrap.js does after the listener is up
  const key = "bootgc-test-scene";
  assert.equal(playerInSpaceNow(), false, "an empty runtime has nobody in space");
  runtime.scenes.set(key, { sessions: new Map() });
  try {
    assert.equal(playerInSpaceNow(), false, "a scene with no session is not a player in space");
    runtime.scenes.get(key).sessions.set(7, {});
    assert.equal(playerInSpaceNow(), true);
  } finally { runtime.scenes.delete(key); setScenesSource(null); }
  assert.equal(playerInSpaceNow(), false);
});

test("L1 bootstrap hands the scene map to the probe after the listener is up (no engine import in the _secondary file)", () => {
  const bootstrap = fs.readFileSync(path.join(__dirname, "../bootstrap.js"), "utf8");
  assert.match(bootstrap, /bootGc"\)\.setScenesSource\(\(\) => require\("\.\/src\/space\/runtime"\)\.scenes\)/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, "../src/_secondary/bootGc.js"), "utf8"), /require\("\.\.\/space/);
});

test("L1 the real runtime gets a callable gc without a node flag and frees garbage", () => {
  const gc = runtimeGc();
  assert.equal(typeof gc, "function");
  let garbage = Array.from({ length: 200000 }, (_, i) => ({ i, s: "x".repeat(50) }));
  const before = process.memoryUsage().heapUsed;
  garbage = null;
  gc();
  assert.ok(process.memoryUsage().heapUsed < before, "a full collection returned the dropped objects");
});

test("L1 the three start-up points are wired where the garbage is (preload, population ready, listener up)", () => {
  const read = file => fs.readFileSync(path.join(__dirname, file), "utf8");
  assert.match(read("../bootstrap.js"), /database\.preloadAll\(\);\r?\n\s*require\("\.\/src\/_secondary\/bootGc"\)\.forProcess\(\)\.collect\("preload"\)/);
  assert.match(read("../bootstrap.js"), /await startTCPServer\(serviceManager\);\r?\n\s*require\("\.\/src\/_secondary\/bootGc"\)\.forProcess\(\)\.collectLater\("boot-complete", 30_000\)/);
  assert.match(read("../src/space/npc/ambientTraffic/livingUniverseRuntime.js"),
    /offgridKills"\)\.loadedLine\(runtimeState\)\);\r?\n\s*try \{\r?\n\s*const backfilled = backfillOffgridKills\(simNow\(\)\);\r?\n[^\n]*\r?\n\s*\} catch \(error\) \{\r?\n[^\n]*\r?\n\s*\}\r?\n\s*require\("\.\.\/\.\.\/\.\.\/_secondary\/bootGc"\)\.forProcess\(\)\.collect\("living-universe"\)/);
});

test("b3 start-up settle: not armed = settled; armed = false until its delay has run; bootstrap arms it with the boot-complete delay", async () => {
  const gc = require("../src/_secondary/bootGc");
  gc.resetStartupSettleForTests();
  assert.equal(gc.startupSettled(), true, "never armed (tests, tools): nothing waits");
  const timer = gc.armStartupSettle(20);
  assert.equal(gc.startupSettled(), false, "armed: not settled until the delay ran on the loop");
  assert.equal(gc.armStartupSettle(20), null, "armed once");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(gc.startupSettled(), true);
  assert.equal(timer.hasRef(), false, "the timer never keeps the process alive");
  gc.resetStartupSettleForTests();
  const read = file => fs.readFileSync(path.join(__dirname, file), "utf8");
  assert.match(read("../bootstrap.js"), /bootGc"\)\.armStartupSettle\(30_000\)/);
  assert.match(read("../src/_secondary/playerCorporations/wiring.js"), /ready: startupSettled,\r?\n\s*sales: surplusSales/);
  assert.match(read("../src/_secondary/playerCorporations/wiring.js"), /createSurplusSales\(\{\r?\n\s*ready: startupSettled/);
});

test("b3 start-up settle: held before the listener = not settled with no timer yet; arming starts the timer; bootstrap holds before startTCPServer", async () => {
  const gc = require("../src/_secondary/bootGc");
  gc.resetStartupSettleForTests();
  gc.holdStartupSettle();
  assert.equal(gc.startupSettled(), false, "a sale due before the arm point is held");
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(gc.startupSettled(), false, "held with no timer: stays unsettled");
  const timer = gc.armStartupSettle(20);
  assert.ok(timer, "arming after a hold still starts the timer");
  assert.equal(gc.startupSettled(), false);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(gc.startupSettled(), true);
  gc.resetStartupSettleForTests();
  assert.equal(gc.startupSettled(), true, "unarmed (tests, hot reload) = settled");
  const bootstrap = fs.readFileSync(path.join(__dirname, "../bootstrap.js"), "utf8");
  assert.match(bootstrap, /holdStartupSettle\(\);[^\n]*\r?\n\s*world\.tcpServer = await startTCPServer\(serviceManager\);/);
});
