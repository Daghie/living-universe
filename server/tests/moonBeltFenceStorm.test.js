"use strict";
// perf-minerows (1 Nov 2026): a moon belt waiting on a busy store used to write one WARN per
// retry (500-540 lines an hour on a fresh world) and retried every 100 ms. One WARN per belt
// per five minutes now, with the suppressed ones counted, and no reconcile while the store
// still reports the same wait.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../src/_secondary/moonBeltPolicy");
const { createDeposits } = require("../src/_secondary/moonBeltDeposits");
const { createRuntime } = require("../src/_secondary/moonBeltRuntime");
const { createMoonBeltWarn } = require("../src/_secondary/moonBeltWarn");

const SYSTEM = 30000001;
const BELT = { itemID: Array.from({ length: 100 }, (_, i) => 40000001 + i).find(id => policy.occupied(id, "highsec")),
  position: { x: 100, y: 200, z: 300 } };
const clone = value => value == null ? value : structuredClone(value);

function fixture() {
  const data = {};
  let now = 1_000_000, fenceCalls = 0, writes = 0, busy = true;
  const keys = path => path.split("/").filter(Boolean);
  const d = {
    read: path => clone(keys(path).reduce((row, key) => row?.[key], data)) ?? null,
    write(path, value) {
      writes++;
      const k = keys(path); let row = data;
      for (const key of k.slice(0, -1)) row = row[key] ||= {};
      row[k.at(-1)] = clone(value); return { success: true };
    },
    remove(path) { const k = keys(path); let row = data; for (const key of k.slice(0, -1)) row = row?.[key]; if (row) delete row[k.at(-1)]; return { success: true }; },
    nowMs: () => now, handoff() {}, busy: () => busy,
    // The store answers "a batch is still in flight" until the test lets it go.
    fence() { fenceCalls++; return busy ? { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING" } : { success: true }; },
    baseline: rock => ({ entityID: rock.itemID, beltID: rock.beltID, yieldTypeID: rock.typeID, yieldKind: "ore",
      unitVolume: 10, originalQuantity: rock.quantity, remainingQuantity: rock.quantity,
      resourceSource: policy.SOURCE, resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION }),
    belts: () => [BELT], band: () => "highsec",
    resolveName: name => { const ore = policy.ORES.find(row => row.name === name);
      return { success: true, match: { typeID: ore.typeID, volume: 10, categoryID: 25, groupID: 450, name } }; },
    visual: type => ({ visualTypeID: type.typeID, graphicID: 1 }), normalize: row => row,
  };
  return { d, advance: ms => { now += ms; }, release: () => { busy = false; },
    fenceCalls: () => fenceCalls, writes: () => writes };
}

test("the warn throttle lets one line per belt and reason through per five minutes and counts the rest", () => {
  let now = 0; const lines = [];
  const throttle = createMoonBeltWarn({ nowMs: () => now, emit: line => lines.push(line) });
  for (let i = 0; i < 540; i++) { throttle.warn(BELT.itemID, Error("MOON_BELT_FENCE_FAILED")); now += 6_000; }
  // 540 attempts over 54 minutes: one at 0 and one every 5 minutes after it.
  assert.equal(lines.length, 11);
  assert.match(lines[0], /^\[Mining\] moon belt \d+: MOON_BELT_FENCE_FAILED$/);
  assert.match(lines[1], /MOON_BELT_FENCE_FAILED \(49 similar suppressed in the last 5 min\)$/);
  const before = lines.length;
  throttle.warn(BELT.itemID + 1, Error("MOON_BELT_FENCE_FAILED"));
  throttle.warn(BELT.itemID, Error("MOON_BELT_WRITE_FAILED"));
  assert.equal(lines.length, before + 2, "another belt and another reason are not hidden by it");
});

// b26 (RUN 2 follow-up 3): a pending fence is one store-wide condition (a mining save still slicing), not a
// per-belt fault: S1 logged 2,753 lines for 2,747 belts. It is one summary line per minute now.
test("pending fences become one summary line per minute with the number of belts that waited", () => {
  let now = 0; const lines = [];
  const throttle = createMoonBeltWarn({ nowMs: () => now, emit: line => lines.push(line) });
  for (let i = 0; i < 300; i++) { throttle.warn(40000001 + i, Error("MOON_BELT_FENCE_PENDING")); now += 100; }
  assert.equal(lines.length, 1, "the first wait is reported at once, the rest of the minute is counted");
  assert.match(lines[0], /^\[Mining\] moon belts waiting for a mining save: 1 belt\(s\)/);
  now = 61_000;
  throttle.warn(40000001, Error("MOON_BELT_FENCE_PENDING"));
  assert.equal(lines.length, 2);
  assert.match(lines[1], /: 300 belt\(s\), 300 wait\(s\) in the last 1 min/);
  now = 200_000;
  assert.equal(throttle.warn(40000002, Error("MOON_BELT_FENCE_PENDING")), true);
  assert.equal(lines.length, 3);
  assert.equal(throttle.size(), 0, "pending waits keep no per-belt entries");
});

// b29 (FIND health warnings, 20 Nov): 31-40 summary lines an hour at 10k, every one cleared by itself. The summary
// is INFO; it is a WARN only when one belt has been waiting over five minutes (stuck detection, log only).
test("b29: the pending summary is INFO, and a WARN only once one belt has waited over five minutes", () => {
  let now = 0; const lines = [];
  const throttle = createMoonBeltWarn({ nowMs: () => now, emit: (line, level) => lines.push({ line, level }) });
  const STUCK = 40000777;
  // The stuck belt is reported every 30 s for seven minutes; other belts come and go.
  for (let t = 0; t <= 7 * 60_000; t += 30_000) {
    now = t;
    throttle.warn(STUCK, Error("MOON_BELT_FENCE_PENDING"));
    throttle.warn(40000001 + t / 30_000, Error("MOON_BELT_FENCE_PENDING"));
  }
  const first = lines.findIndex(row => row.level === "warn");
  assert.ok(first > 0, "the summaries before the fifth minute are INFO");
  assert.ok(lines.slice(0, first).every(row => row.level === "info" && !/over 5 min/.test(row.line)));
  assert.match(lines[first].line, /1 belt\(s\) waiting over 5 min, longest 5 min \(belt 40000777\): the mining save may be stuck$/);
  assert.match(lines[first].line, /^\[Mining\] moon belts waiting for a mining save: /, "the same summary line, raised");
  // It goes quiet for three minutes: the wait is over, the next summaries are INFO again.
  now += 3 * 60_000; throttle.warn(STUCK, Error("MOON_BELT_FENCE_PENDING"));
  now += 61_000; throttle.warn(STUCK, Error("MOON_BELT_FENCE_PENDING"));
  assert.equal(lines.at(-1).level, "info");
  assert.equal(lines.at(-2).level, "info");
  // Other reasons keep their per-belt WARN.
  throttle.warn(STUCK, Error("MOON_BELT_FENCE_FAILED"));
  assert.deepEqual(lines.at(-1), { line: "[Mining] moon belt 40000777: MOON_BELT_FENCE_FAILED", level: "warn" });
});

test("b29 control: separate short waits on one belt (quiet over two minutes between) are never called stuck", () => {
  let now = 0; const levels = [];
  const throttle = createMoonBeltWarn({ nowMs: () => now, emit: (line, level) => levels.push(level) });
  for (let i = 0; i < 10; i++) { now = i * 150_000; throttle.warn(40000001, Error("MOON_BELT_FENCE_PENDING")); }
  assert.equal(levels.length, 10);
  assert.deepEqual([...new Set(levels)], ["info"]);
});

test("b29: the per-belt wait ages are capped and swept once the belts go quiet", () => {
  let now = 0; const throttle = createMoonBeltWarn({ nowMs: () => now, emit() {} });
  assert.equal(typeof throttle.pendingTracked, "function", "the throttle reports how many belt waits it tracks");
  for (let i = 0; i < 20_000; i++) throttle.warn(i, Error("MOON_BELT_FENCE_PENDING"));
  assert.ok(throttle.pendingTracked() <= 4096, `tracked ${throttle.pendingTracked()}`);
  now += 3 * 60_000; throttle.warn(1, Error("MOON_BELT_FENCE_PENDING"));
  assert.equal(throttle.pendingTracked(), 1, "quiet belts are dropped at the next summary");
});

test("the warn throttle's memory is bounded by the window and a hard cap", () => {
  let now = 0; const throttle = createMoonBeltWarn({ nowMs: () => now, emit() {} });
  for (let i = 0; i < 20_000; i++) throttle.warn(i, Error("MOON_BELT_FENCE_FAILED"));
  assert.ok(throttle.size() <= 4096 + 1, `size ${throttle.size()}`);
  now += 40 * 60_000; throttle.warn(1, Error("MOON_BELT_FENCE_FAILED"));
  assert.equal(throttle.size(), 1, "entries older than the window are swept");
});

test("a fence storm: the slot reconcile is skipped while the store reports the same wait", () => {
  const f = fixture(); const owner = createDeposits(f.d);
  assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), error => error.pending === true && error.message === "MOON_BELT_FENCE_PENDING");
  assert.equal(f.fenceCalls(), 1);
  const writesAfterFirst = f.writes();
  for (let i = 0; i < 500; i++) {
    f.advance(100);
    assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), error => error.pending === true);
  }
  assert.equal(f.fenceCalls(), 1, "500 more passes did not ask the store again");
  assert.equal(f.writes(), writesAfterFirst, "and rewrote no row");
  f.release();
  const result = owner.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(result.changed, true); assert.equal(result.rocks.length, 2);
  assert.equal(owner.fencePending(), false);
});

test("the scene pass waits a second and reads no belt while the fence is pending", () => {
  const f = fixture(); let beltReads = 0;
  const runtime = createRuntime({ ...f.d, belts: () => { beltReads++; return [BELT]; } });
  const scene = { systemID: SYSTEM, addStaticEntity() { return true; } };
  runtime.tickScene(scene, 0);
  assert.equal(beltReads, 1);
  assert.ok(scene._moonBeltNextAtMs >= 1000, "a pending fence retries in at least a second, not 100 ms");
  assert.ok(scene._moonBeltNextAtMs < 60_000);
  let now = scene._moonBeltNextAtMs;
  for (let i = 0; i < 100; i++) { runtime.tickScene(scene, now); now = scene._moonBeltNextAtMs; }
  assert.equal(beltReads, 1, "100 retries while the store is busy touched no belt");
  assert.ok(now >= 100 * 1000, "each retry is a second apart");
  f.release();
  runtime.tickScene(scene, now);
  assert.equal(beltReads, 2);
  assert.equal(scene._moonBeltNextAtMs, now + 60_000, "the normal minute cadence resumes");
});

test("every moon belt warning goes through the throttle", () => {
  const fs = require("node:fs"), path = require("node:path");
  const sources = ["src/services/mining/miningRuntimeState.js", "src/space/asteroids/asteroidService.js"];
  for (const file of sources) {
    const text = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    assert.doesNotMatch(text, /warn\(`\[Mining\] moon belt/, `${file} still writes its own moon belt WARN`);
    assert.match(text, /moonBeltWarn/, file);
  }
});

test("a later journal epoch releases the scene's busy fence without rewriting the slot", () => {
  const f = fixture(); let epoch = 5, beltReads = 0;
  const runtime = createRuntime({ ...f.d, journalEpoch: () => epoch,
    belts: () => { beltReads++; return [BELT]; } });
  const added = [];
  const scene = { systemID: SYSTEM, addStaticEntity(entity) { added.push(entity.itemID); return true; } };
  runtime.tickScene(scene, 0);
  const writes = f.writes(), fences = f.fenceCalls();
  runtime.tickScene(scene, 1000);
  assert.equal(beltReads, 1, "the unchanged epoch keeps the busy-store throttle");
  assert.equal(f.writes(), writes);
  assert.equal(f.fenceCalls(), fences);
  epoch++;
  runtime.tickScene(scene, 2000);
  assert.equal(added.length, 2, "journaled rocks appear although the store is still busy");
  assert.equal(beltReads, 2);
  assert.equal(f.writes(), writes, "no slot or baseline rows are restaged");
  assert.equal(f.fenceCalls(), fences, "the completed epoch proves this slot durable");
  assert.equal(runtime.fencePending(), false);
});
