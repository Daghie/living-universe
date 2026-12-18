"use strict";

require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createKillProfiler, PHASES } = require("../src/_secondary/killProfile");
const { createKillProfileOutput } = require("../src/_secondary/killProfileOutput");

function fixture(extra = {}) {
  let now = 0, observer;
  const lines = [], logs = [];
  const output = { append(line) { lines.push(JSON.parse(line)); return true; },
    status: () => ({ dropped: 0 }), close: async () => {} };
  const profile = createKillProfiler({ env: { EVEJS_KILL_PROFILE: "1" }, clock: () => now,
    output, ledger: { observe(fn) { observer = fn; return () => { observer = null; }; } },
    gcIntervals: () => ({ available: true, intervals: [] }),
    log: { info: line => logs.push(line), warn: line => logs.push(line) }, ...extra });
  return { profile, lines, logs, advance: ms => { now += ms; },
    block(start, duration) { observer("gameStore.flushTableSync", "npcRuntimeState", start, duration); } };
}

test("off returns original functions and never opens output, reads clocks or installs observers", async () => {
  const forbidden = () => { throw Error("disabled diagnostic did work"); };
  const profile = createKillProfiler({ env: {}, clock: forbidden,
    get output() { return forbidden(); }, get ledger() { return forbidden(); } });
  function original() { return 42; }
  assert.equal(profile.enabled, false);
  for (const key of ["wrapDestruction", "wrapSessionDestruction", "wrapKillmail", "wrapLoss", "wrapOutcomeConsume"]) {
    assert.equal(profile[key](original, forbidden), original, key);
  }
  assert.equal(profile.wrapPhase("loot", original), original);
  profile.beginTick(0); profile.finishTick({ tickDurationMs: 9999 }, 1);
  await profile.shutdown();
  assert.equal(original(), 42);
});

test("15 kills share a tick, retain late loss work, and exclusive phases sum to measured time", async t => {
  const f = fixture(); t.after(() => f.profile.shutdown());
  const scene = { systemID: 30001269, dynamicEntities: new Map([[1, {}], [2, {}]]), staticEntitiesByID: new Map([[3, {}]]) };
  const loot = f.profile.wrapPhase("loot", () => f.advance(2));
  const wreck = f.profile.wrapDestruction((_scene, entity) => {
    f.advance(1); loot(); f.advance(1); return { success: true, data: { shipID: entity.itemID } };
  }, "wreck");
  const destroy = f.profile.wrapDestruction((sc, entity) => { f.advance(1); return wreck(sc, entity); });
  const mail = f.profile.wrapKillmail(() => { f.advance(2); return { killID: 1 }; });
  const lose = f.profile.wrapLoss(() => { f.advance(3); return { success: true }; });
  f.profile.beginTick(0);
  const victims = Array.from({ length: 15 }, (_, index) => ({ itemID: index + 1,
    kind: "ship", livingUniverseActorID: `pilot-${index}`, nativeNpc: true, systemID: scene.systemID, typeID: 582 }));
  for (const entity of victims) { assert.equal(destroy(scene, entity).success, true); mail(entity); }
  f.profile.finishTick({ tickDurationMs: 105 }, 1000);
  f.profile._testing.flushReady();
  assert.equal(f.lines.length, 0, "LU row waits for loss intake");
  f.advance(100); // idle gap belongs only to elapsedMs
  for (const entity of victims) lose({ liveEntityID: entity.itemID }, "physical", { entityID: entity.itemID });
  f.profile._testing.flushReady();
  assert.equal(f.lines.length, 15);
  for (const row of f.lines) {
    assert.deepEqual(Object.keys(row.phasesMs), PHASES);
    assert.equal(row.tick, 1); assert.equal(row.tickKills, 15); assert.equal(row.entityCount, 3);
    assert.equal(row.systemID, scene.systemID); assert.equal(row.victimKind, "LU pilot");
    assert.equal(row.lossStatus, "observed"); assert.equal(row.totalMs, 10);
    assert.deepEqual(row.phasesMs, { destruction: 0, wreck: 2, loot: 2, killmail: 2,
      bountySecurity: 0, dungeon: 0, luLossRecovery: 3, syncFlush: 0, gc: 0, other: 1 });
    assert.ok(row.elapsedMs > row.totalMs);
    assert.ok(Math.abs(Object.values(row.phasesMs).reduce((a, b) => a + b, 0) - row.totalMs) < 0.00001);
  }
  f.profile._testing.summary();
  const summary = JSON.parse(f.logs.find(line => line.startsWith("[KillProfile] minute ")).split("minute ")[1]);
  assert.equal(summary.count, 15); assert.equal(summary.samples, 15);
  assert.deepEqual(summary.phasesMs.loot, { median: 2, p95: 2, max: 2 });
  assert.deepEqual(summary.phasesMs.luLossRecovery, { median: 3, p95: 3, max: 3 });
});

test("ledger waits and shared GC entries are exclusive, including a GC overlap inside a flush", async t => {
  const f = fixture({ gcIntervals: () => ({ available: true, intervals: [{ start: 3.5, end: 4.5 }] }) });
  t.after(() => f.profile.shutdown());
  const loot = f.profile.wrapPhase("loot", () => { f.advance(4); f.block(3, 1); });
  const destroy = f.profile.wrapDestruction(() => { f.advance(2); loot(); f.advance(4); return { success: true }; });
  destroy({ systemID: 1 }, { itemID: 2, kind: "ship", nativeNpc: true });
  f.profile._testing.flushReady();
  const row = f.lines[0];
  assert.equal(row.totalMs, 10); assert.equal(row.phasesMs.syncFlush, 0.5);
  assert.equal(row.phasesMs.gc, 1); assert.equal(row.phasesMs.loot, 2.5);
  assert.equal(row.phasesMs.other, 6); assert.equal(row.syncCalls, 1);
  assert.equal(Object.values(row.phasesMs).reduce((a, b) => a + b, 0), row.totalMs);
  assert.equal(row.tick, null); assert.equal(row.tickKills, null);
});

test("failures preserve their result/exception and shutdown marks an unobserved LU intake", async () => {
  const f = fixture(), failure = { success: false }, problem = new Error("game failure");
  const entity = { itemID: 1, kind: "ship", livingUniverseActorID: "p" };
  assert.equal(f.profile.wrapDestruction(() => failure)({}, entity), failure);
  assert.throws(() => f.profile.wrapDestruction(() => { throw problem; })({}, { ...entity, itemID: 2 }), error => error === problem);
  assert.equal(f.lines.length, 0);
  const result = { success: true };
  assert.equal(f.profile.wrapDestruction(() => result)({}, entity), result);
  await f.profile.shutdown();
  assert.equal(f.lines.length, 1); assert.equal(f.lines[0].lossStatus, "shutdown");
  await f.profile.shutdown(); assert.equal(f.lines.length, 1);
});

test("CPU-only switch counts kills without creating a kill log or phase wrappers", async () => {
  const triggers = [];
  const profile = createKillProfiler({ env: { EVEJS_STALL_CPU_PROFILE: "1" },
    get output() { throw Error("CPU-only created kill output"); },
    cpu: { trigger: (...args) => triggers.push(args), shutdown: async () => {}, status: () => ({}) } });
  const fn = () => ({ success: true });
  assert.equal(profile.wrapPhase("loot", fn), fn);
  profile.beginTick(0); profile.wrapDestruction(fn)({}, { kind: "ship", itemID: 1 });
  profile.finishTick({ tickDurationMs: 1001 }, 1000);
  profile.beginTick(1002); profile.finishTick({ tickDurationMs: 1001 }, 1000);
  assert.deepEqual(triggers, [[1, 1]]);
  await profile.shutdown();
});

test("rotation keeps complete JSON lines within its total byte cap, including across reopening", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-rotation-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const errors = [];
  let output = createKillProfileOutput({ directory, fileBytes: 180, files: 4, onError: error => errors.push(error) });
  for (let index = 0; index < 40; index++) {
    assert.equal(output.append(JSON.stringify({ index, value: "x".repeat(45) }) + "\n"), true);
    await output.flush();
    const files = fs.readdirSync(directory);
    assert.ok(files.length <= 4);
    assert.ok(files.reduce((sum, file) => sum + fs.statSync(path.join(directory, file)).size, 0) <= 720);
  }
  await output.close();
  output = createKillProfileOutput({ directory, fileBytes: 180, files: 4 });
  output.append('{"index":40}\n'); await output.close();
  const records = fs.readdirSync(directory).flatMap(file => fs.readFileSync(path.join(directory, file), "utf8")
    .trim().split("\n").map(line => JSON.parse(line)));
  assert.ok(records.some(row => row.index === 40)); assert.ok(!records.some(row => row.index === 0));
  assert.equal(errors.length, 0); assert.equal(output.status().dropped, 0);
});

test("slow output queue and pending LU records are bounded and report missing detail", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-backpressure-"));
  const output = createKillProfileOutput({ directory, fileBytes: 100, files: 2, pendingBytes: 100 });
  assert.equal(output.append("x".repeat(101)), false);
  assert.equal(output.append("x".repeat(80)), true);
  assert.equal(output.append("x".repeat(80)), false);
  await output.close(); assert.equal(output.status().dropped, 2);
  fs.rmSync(directory, { recursive: true, force: true });
  const f = fixture(), destroy = f.profile.wrapDestruction(() => ({ success: true }));
  for (let index = 0; index < 2050; index++) destroy({}, { kind: "ship", itemID: index + 1, livingUniverseActorID: "p" });
  assert.equal(f.profile.status().pending, 2048);
  assert.equal(f.lines.length, 2); assert.equal(f.lines[0].lossStatus, "pending-capacity");
  await f.profile.shutdown(); assert.equal(f.lines.length, 2050);
});

test("a failed diagnostic file never changes a destruction result or shutdown", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kill-output-fail-"));
  const blocked = path.join(directory, "file"); fs.writeFileSync(blocked, "occupied");
  const warnings = [];
  const profile = createKillProfiler({ env: { EVEJS_KILL_PROFILE: "1" }, directory: blocked,
    gcIntervals: () => ({ available: true, intervals: [] }),
    log: { info() {}, warn: line => warnings.push(line) } });
  const result = { success: true, data: { intact: true } };
  assert.equal(profile.wrapDestruction(() => result)({}, { kind: "ship", itemID: 1 }), result);
  await profile.shutdown();
  assert.equal(profile.status().output.failed, true);
  assert.equal(profile.status().output.dropped, 1);
  assert.ok(warnings.some(line => line.includes("output failed")));
  fs.rmSync(directory, { recursive: true, force: true });
});

test("summary median averages the two middle samples in an even population", async () => {
  const f = fixture();
  for (const duration of [1, 2, 3, 8]) {
    const destroy = f.profile.wrapDestruction(() => { f.advance(duration); return { success: true }; });
    destroy({}, { itemID: duration, kind: "ship", nativeNpc: true });
  }
  await f.profile.shutdown();
  const summary = JSON.parse(f.logs.find(line => line.startsWith("[KillProfile] minute ")).split("minute ")[1]);
  assert.deepEqual(summary.phasesMs.other, { median: 2.5, p95: 8, max: 8 });
});

test("native destruction replay preserves its acknowledgment without another kill row or CPU trigger", async t => {
  const triggers = [];
  const f = fixture({ env: { EVEJS_KILL_PROFILE: "1", EVEJS_STALL_CPU_PROFILE: "1" },
    cpu: { trigger: (...args) => triggers.push(args), shutdown: async () => {}, status: () => ({}) } });
  t.after(() => f.profile.shutdown());
  const entity = { itemID: 42, kind: "ship", nativeNpc: true };
  const scene = { dynamicEntities: new Map([[42, entity]]) };
  let calls = 0;
  const destroy = f.profile.wrapDestruction(() => { calls++; scene.dynamicEntities.delete(42); return { success: true }; });
  const acknowledgment = { success: true, replayed: true };
  const replay = f.profile.wrapDestruction(() => { calls++; return acknowledgment; });
  f.profile.beginTick(0); destroy(scene, entity); f.profile.finishTick({ tickDurationMs: 1001 }, 1000);
  f.profile._testing.flushReady();
  f.profile.beginTick(1002); assert.equal(replay(scene, { ...entity }), acknowledgment);
  f.profile.finishTick({ tickDurationMs: 1001 }, 1000); f.profile._testing.flushReady();
  assert.equal(calls, 2); assert.equal(f.lines.length, 1);
  assert.equal(f.lines[0].tickKills, 1); assert.deepEqual(triggers, [[1, 1]]);
});

test("removed hulls are recorded when confirmation returns an error or throws, preserving the original result", async () => {
  for (const throws of [false, true]) {
    const f = fixture(), entity = { itemID: 42, kind: "ship", nativeNpc: true, token: "DO_NOT_LOG" };
    const scene = { dynamicEntities: new Map([[42, entity]]) };
    const failure = { success: false, errorMsg: "DO_NOT_LOG" }, problem = new Error("DO_NOT_LOG");
    const destroy = f.profile.wrapDestruction(() => {
      scene.dynamicEntities.delete(42); f.advance(2);
      if (throws) throw problem;
      return failure;
    });
    f.profile.beginTick(0);
    if (throws) assert.throws(() => destroy(scene, entity), error => error === problem);
    else assert.equal(destroy(scene, entity), failure);
    f.profile.finishTick({ tickDurationMs: 2 }, 1000); await f.profile.shutdown();
    assert.equal(f.lines.length, 1); assert.equal(f.lines[0].destructionResult, "removal-pending");
    assert.equal(f.lines[0].tickKills, 1); assert.equal(f.lines[0].totalMs, 2);
    assert.equal(JSON.stringify(f.lines).includes("DO_NOT_LOG"), false);
  }
});
