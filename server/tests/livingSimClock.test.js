"use strict";

// The Living Universe clock (real time plus an offset). Ported from upstream 45793f32, plus the
// rules this tree adds: a world without the e2e marker can never be moved,
// the offset lives in memory after one load, and the row is written only when
// the offset changes.

const test = require("node:test");
const assert = require("node:assert/strict");

const clockModule = require("../src/space/npc/ambientTraffic/livingSimClock");
const { createLivingSimClock } = clockModule;

function memoryStore(rows = {}) {
  const writes = [];
  const reads = [];
  return {
    writes,
    reads,
    read(table, pth) {
      reads.push({ table, pth });
      const key = pth.replace(/^\//, "");
      if (!(key in rows)) return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
      return { success: true, errorMsg: null, data: rows[key] };
    },
    write(table, pth, value) {
      rows[pth.replace(/^\//, "")] = value;
      writes.push({ table, pth, value });
      return { success: true };
    },
  };
}

test("an unmarked world runs on real time and refuses to count as an e2e world", () => {
  let real = 1_000_000;
  const clock = createLivingSimClock({ realNow: () => real, store: memoryStore() });
  assert.equal(clock.now(), 1_000_000);
  real += 5;
  assert.equal(clock.now(), 1_000_005);
  assert.equal(clock.getMarker(), null);
  assert.equal(clock.isE2eWorld(), false);
});

test("an unmarked world has offset 0, writes nothing, and every way to move it is refused", () => {
  const store = memoryStore();
  const clock = createLivingSimClock({ realNow: () => 5_000, store });
  assert.equal(clock.getOffsetMs(), 0);
  assert.equal(clock.advance(60_000), 0, "the in-memory step does nothing on a played world");
  assert.equal(clock.now(), 5_000);
  assert.deepEqual(clock.advanceWorld(60_000), { success: false, errorMsg: "NOT_E2E_WORLD" });
  assert.deepEqual(clock.persist({ lastWarp: {} }), {}, "nothing to save on an unmarked world");
  assert.equal(clock.getOffsetMs(), 0);
  assert.equal(store.writes.length, 0, "no row is written");
});

test("a row that exists without the e2e flag is not an e2e world either", () => {
  const store = memoryStore({ livingSimClock: { offsetMs: 0, note: "something else" } });
  const clock = createLivingSimClock({ realNow: () => 100, store });
  assert.equal(clock.isE2eWorld(), false);
  assert.deepEqual(clock.advanceWorld(1_000), { success: false, errorMsg: "NOT_E2E_WORLD" });
  assert.equal(clock.advance(1_000), 0);
  assert.equal(store.writes.length, 0);
});

test("advance moves the clock forward only, and persist records the offset in the world", () => {
  const store = memoryStore({ livingSimClock: { e2eWorld: true, offsetMs: 0 } });
  const clock = createLivingSimClock({ realNow: () => 500, store });
  assert.equal(clock.advance(1000), 1000);
  assert.equal(clock.advance(-50), 1000, "a negative step is ignored");
  assert.equal(clock.now(), 1500);
  const saved = clock.persist({ lastWarp: { forMs: 1000 } });
  assert.equal(saved.offsetMs, 1000);
  assert.equal(saved.e2eWorld, true);
  assert.deepEqual(store.writes.at(-1).table, "npcRuntimeState");
  assert.equal(store.writes.at(-1).pth, "/livingSimClock");
  assert.equal("savedAtSimMs" in saved, false, "no last-seen sim time is saved");

  // The next boot of the same world picks the offset up.
  const reboot = createLivingSimClock({ realNow: () => 9_000, store });
  assert.equal(reboot.getOffsetMs(), 1000);
  assert.equal(reboot.now(), 10_000);
  assert.equal(reboot.isE2eWorld(), true);
});

test("a restored world resumes at the time it was saved, once", () => {
  const store = memoryStore({ livingSimClock: { e2eWorld: true, offsetMs: 0, resumeAtSimMs: 40_000 } });
  const clock = createLivingSimClock({ realNow: () => 100_000, store });
  assert.equal(clock.now(), 40_000, "the clock picks up where the saved copy stopped");
  assert.equal(clock.getOffsetMs(), -60_000);
  const written = store.writes.at(-1).value;
  assert.equal(written.resumeAtSimMs, null, "the resume is spent");
  assert.equal(written.resumedAtSimMs, 40_000);

  const reboot = createLivingSimClock({ realNow: () => 130_000, store });
  assert.equal(reboot.now(), 70_000, "a later boot keeps the offset instead of resuming again");
});

test("a store that cannot answer yet is asked again instead of settling on real time", () => {
  let ready = false;
  const rows = { livingSimClock: { e2eWorld: true, offsetMs: 7_000 } };
  const inner = memoryStore(rows);
  const store = {
    read(...args) {
      return ready ? inner.read(...args) : { success: false, errorMsg: "TABLE_NOT_FOUND", data: null };
    },
    write: inner.write,
  };
  let real = 1_000;
  const clock = createLivingSimClock({ realNow: () => real, store });
  assert.equal(clock.now(), 1_000);
  ready = true;
  real += 1_500;
  assert.equal(clock.now(), 9_500);
});

test("while the store is not ready, simNow never reads it more than once a second and never throws", () => {
  let reads = 0;
  let real = 5_000;
  const throwing = {
    read() { reads += 1; throw new Error("store not open"); },
    write() { throw new Error("no write"); },
  };
  const clock = createLivingSimClock({ realNow: () => real, store: throwing });
  for (let index = 0; index < 1_000; index += 1) {
    assert.equal(clock.now(), real, "real time while the store cannot answer");
  }
  assert.equal(reads, 1, "one attempt, then a number compare per call");
  real += 1_001;
  clock.now();
  assert.equal(reads, 2, "asked again after a second");
});

test("the default clock does not touch the store, or load it, before the gameStore is loaded", () => {
  const path = require("node:path");
  const storePath = require.resolve(path.join(__dirname, "../src/gameStore"));
  assert.equal(Boolean(require.cache[storePath]), false, "this test file never loads the gameStore");
  const clock = createLivingSimClock({ realNow: () => 42 });
  for (let index = 0; index < 1_000; index += 1) clock.now();
  assert.equal(clock.getOffsetMs(), 0);
  assert.equal(Boolean(require.cache[storePath]), false, "reading the clock did not open the store");
});

test("advanceWorld on an e2e world moves the clock, answers the new time, and saves the offset once", () => {
  const store = memoryStore({ livingSimClock: { e2eWorld: true, offsetMs: 0, savedWorld: "probe" } });
  const clock = createLivingSimClock({ realNow: () => 10_000, store });
  const answer = clock.advanceWorld(120_000);
  assert.deepEqual(answer, { success: true, simNowMs: 130_000, offsetMs: 120_000 });
  assert.equal(clock.now(), 130_000);
  assert.equal(store.writes.length, 1, "one write for one change");
  assert.equal(store.writes[0].value.offsetMs, 120_000);
  assert.equal(store.writes[0].value.savedWorld, "probe", "the marker's own fields survive");
  assert.deepEqual(clock.advanceWorld(0), { success: false, errorMsg: "BAD_STEP" });
  assert.deepEqual(clock.advanceWorld(-5), { success: false, errorMsg: "BAD_STEP" });
  assert.deepEqual(clock.advanceWorld(Number.NaN), { success: false, errorMsg: "BAD_STEP" });
  assert.equal(store.writes.length, 1, "refused steps write nothing");
});

test("advanceWorld is refused while a warp runs, and works again once it ends", () => {
  const store = memoryStore({ livingSimClock: { e2eWorld: true, offsetMs: 0 } });
  const clock = createLivingSimClock({ realNow: () => 0, store });
  clock.setWarpRunning(true);
  assert.equal(clock.isWarpRunning(), true);
  assert.deepEqual(clock.advanceWorld(1_000), { success: false, errorMsg: "WARP_RUNNING" });
  assert.equal(clock.getOffsetMs(), 0);
  assert.equal(clock.advance(250), 250, "the warp driver itself steps the clock");
  clock.setWarpRunning(false);
  assert.equal(clock.advanceWorld(1_000).success, true);
});

test("the module-level advance is the hook Gridcheck calls, on the default clock", () => {
  const store = memoryStore({ livingSimClock: { e2eWorld: true, offsetMs: 0 } });
  const clock = createLivingSimClock({ realNow: () => 50, store });
  clockModule.setDefaultLivingSimClock(clock);
  try {
    assert.deepEqual(clockModule.advance(2_000), { success: true, simNowMs: 2_050, offsetMs: 2_000 });
    assert.equal(clockModule.simNow(), 2_050);
  } finally {
    clockModule.setDefaultLivingSimClock(null);
  }
  const played = createLivingSimClock({ realNow: () => 50, store: memoryStore() });
  clockModule.setDefaultLivingSimClock(played);
  try {
    assert.deepEqual(clockModule.advance(2_000), { success: false, errorMsg: "NOT_E2E_WORLD" });
  } finally {
    clockModule.setDefaultLivingSimClock(null);
  }
});

test("the old stub's surface is still exported", () => {
  assert.equal(clockModule.SIM_CLOCK_NOT_PORTED, "SIM_CLOCK_NOT_PORTED");
  assert.equal(typeof clockModule.getDefaultLivingSimClock, "function");
  assert.equal(typeof clockModule.createLivingSimClock, "function");
  assert.equal(typeof clockModule.simNow, "function");
});

test("simNow is O(1): after the first load no store read happens, marked or not", () => {
  for (const rows of [{}, { livingSimClock: { e2eWorld: true, offsetMs: 9_000 } }]) {
    const store = memoryStore(rows);
    let real = 1_000;
    const clock = createLivingSimClock({ realNow: () => real, store });
    clock.now();
    const readsAfterLoad = store.reads.length;
    assert.equal(readsAfterLoad, 1);
    for (let index = 0; index < 1_000; index += 1) {
      real += 1;
      const value = clock.now();
      assert.equal(typeof value, "number");
    }
    clock.getOffsetMs();
    clock.getMarker();
    clock.isE2eWorld();
    assert.equal(store.reads.length, readsAfterLoad, "no store read after the first load");
  }
});

test("1,000 passes without an advance write no clock row, marked or not", () => {
  for (const rows of [{}, { livingSimClock: { e2eWorld: true, offsetMs: 9_000 } }]) {
    const store = memoryStore(rows);
    const clock = createLivingSimClock({ realNow: () => 1_000, store });
    for (let index = 0; index < 1_000; index += 1) clock.now();
    assert.equal(store.writes.length, 0);
  }
});
