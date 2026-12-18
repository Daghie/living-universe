"use strict";

// LU T3a (20 Nov 2026, design .internal-tools/scratch/DESIGN-T3-between-tick-20261120.md, R7 verdict
// VERDICT-T3-between-tick-design-20261120.md): the budgeted mining diff stopped at a BYTE budget only,
// and three costs escaped it - each 32-rock row scanned every rock of its system, an emptied row cost
// 64 "bytes" but paid that scan, and a whole-system write scanned the whole baseline per system. At
// 10k that gave 78 ten-second windows with a > 250 ms diff (worst 1,083 ms). Now:
// - a slice also stops at a TIME budget (EVEJS_BUDGETED_DIFF_SLICE_MS, default 8; at least one row);
// - one pass buckets a system's rocks once (rowSubsplit.withChunkMemo);
// - wildcards read a saved-chunk index kept with the baseline (rowSubsplit savedChunks).
// What these rows protect (R7 MUST 1 + 2):
// - the three heavy shapes (whole-system rewrite, belt re-key, clear) save byte-identical rows to the
//   one-shot diff (EVEJS_BUDGETED_DIFF=0), and the time cap splits them when the byte cap would not;
// - a forced (sync) flush mid-cursor ignores the cap and saves the same rows as the one-shot diff;
// - starvation bound: writes that keep re-queuing rows cannot keep a cursor open past
//   EVEJS_BUDGETED_DIFF_MAX_TURNS slices;
// - the saved-chunk index equals a scan of the baseline after every save, a failed submit and a
//   rebuild from disk.
require("./helpers/testEnv")({ persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const fixture = require("./helpers/miningRowFixture");

const TABLE = "miningRuntimeState";
const BELTS = 12, ROCKS_PER_BELT = 475; // 5,700 rocks: the 15.1 world's busiest system
let nextSystem = 30007000;

function env(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
}

async function settled() {
  await store.waitForTableFlush(TABLE);
  await delay(20);
}

// index == scan of the baseline. The hook came with the index (T3a): the pre-T3 code has neither,
// so on it (the RED run, R7 24260a46) this check is vacuous and each row fails at its own T3 assert
// (time-capped slices, the turn bound, the M5 holder size) - by assertion, not a missing export.
function indexMatchesScan() {
  return typeof store._savedChunkIndexMatchesForTests !== "function" || store._savedChunkIndexMatchesForTests(TABLE);
}

async function seed() {
  store.ensureTable(TABLE);
  const systemID = nextSystem++;
  assert.equal(store.write(TABLE, `/systems/${systemID}`, fixture.system(systemID, BELTS, ROCKS_PER_BELT, 0)).success, true);
  assert.equal(store.flushTableSync(TABLE).success, true);
  await settled();
  assert.equal(indexMatchesScan(), true, "index == scan after the seed save");
  return systemID;
}

function entities(systemID) {
  return store.read(TABLE, `/systems/${systemID}/entities`).data || {};
}

// The three heavy shapes, as whole-field writes (a wildcard over every rock row of the system).
const SHAPES = {
  rewrite(systemID) { // every rock changed, same ids
    const next = {};
    for (const [id, rock] of Object.entries(entities(systemID))) next[id] = { ...rock, remainingQuantity: 123 };
    return next;
  },
  rekey(systemID) { // a belt respawn: new rock ids, most old 32-rock rows now empty
    const next = {};
    for (const rock of Object.values(entities(systemID))) {
      const id = rock.entityID + 1000;
      next[String(id)] = { ...rock, entityID: id };
    }
    return next;
  },
  clear() { return {}; },
};

function capture(t) {
  const submit = t.mock.method(worker, "submitDirect");
  return systemID => {
    const own = String(systemID);
    const batches = submit.mock.calls.filter(call => call.arguments[1] === TABLE);
    assert.equal(batches.length, 1, "one batch");
    const [, , upserts, deletes] = batches[0].arguments;
    const norm = text => String(text).split(own).join("S");
    return {
      upserts: upserts.filter(([key]) => key.includes(own)).map(([key, json]) => [norm(key), norm(json)]).sort(),
      deletes: deletes.filter(key => key.includes(own)).map(norm).sort(),
    };
  };
}

function drain() {
  for (let i = 0; i < 5000; i += 1) {
    store._runFlushTimerForTests(TABLE);
    const state = store._diffCursorStateForTests(TABLE);
    if (!state.active) return { ...state, turns: i + 1 };
  }
  throw new Error("cursor never closed");
}

async function oneShot(t, shape) {
  const systemID = await seed();
  env(t, { EVEJS_BUDGETED_DIFF: "0" });
  const take = capture(t);
  assert.equal(store.write(TABLE, `/systems/${systemID}/entities`, SHAPES[shape](systemID)).success, true);
  store._runFlushTimerForTests(TABLE);
  const batch = take(systemID);
  await settled();
  t.mock.restoreAll();
  delete process.env.EVEJS_BUDGETED_DIFF;
  return batch;
}

for (const shape of Object.keys(SHAPES)) {
  test(`T3a ${shape}: time-capped slices save byte-identical rows to the one-shot diff`, async t => {
    const reference = await oneShot(t, shape);
    const systemID = await seed();
    // A byte budget too large to ever stop a slice: only the time cap splits the diff.
    env(t, { EVEJS_BUDGETED_DIFF_SLICE_BYTES: String(1e12), EVEJS_BUDGETED_DIFF_SLICE_MS: "2" });
    const take = capture(t);
    assert.equal(store.write(TABLE, `/systems/${systemID}/entities`, SHAPES[shape](systemID)).success, true);
    const done = drain();
    const batch = take(systemID);
    t.diagnostic(JSON.stringify({ shape, turns: done.turns, slices: done.slices, timeCapped: done.timeCappedSlices,
      maxSliceMs: Math.round(done.maxSliceMs * 10) / 10, upserts: batch.upserts.length, deletes: batch.deletes.length }));
    assert.deepEqual(batch, reference, "the same rows, byte for byte, and the same deletes");
    if (shape !== "clear") {
      assert.ok(done.timeCappedSlices >= 1, `the time cap split the diff (${done.slices} slices)`);
      // A slice may overrun the cap by one row; a loaded test host gets a wide margin.
      assert.ok(done.maxSliceMs < 250, `no slice anywhere near the old lumps (${done.maxSliceMs} ms)`);
    }
    await settled();
    assert.equal(indexMatchesScan(), true, "index == scan after the save");
    assert.equal(store._isTableDirtyForTests(TABLE), false);
  });
}

test("T3a: the cursor's rock-bucket memo spans slices but a write between slices drops it", async t => {
  const systemID = await seed();
  env(t, { EVEJS_BUDGETED_DIFF_SLICE_BYTES: String(1e12), EVEJS_BUDGETED_DIFF_SLICE_MS: "0.01" });
  const take = capture(t);
  const next = SHAPES.rewrite(systemID);
  assert.equal(store.write(TABLE, `/systems/${systemID}/entities`, next).success, true);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true, "one row per slice: the cursor is open");
  // The LAST rock: its 32-rock row is diffed in a later slice, from the memo built in the first.
  const ids = Object.keys(next);
  const last = ids[ids.length - 1];
  assert.equal(store.write(TABLE, `/systems/${systemID}/entities/${last}/remainingQuantity`, 9).success, true);
  const done = drain();
  t.diagnostic(JSON.stringify({ slices: done.slices }));
  const batch = take(systemID);
  const row = batch.upserts.find(([, json]) => json.includes(`"entityID":${last},`));
  assert.ok(row, "the last rock's row is in the batch");
  assert.match(row[1], new RegExp(`"entityID":${last},[^}]*"remainingQuantity":9`), "with the value written mid-cursor");
  await settled();
  assert.equal(store.read(TABLE, `/systems/${systemID}/entities/${last}/remainingQuantity`).data, 9);
});

test("T3a MUST 1: a forced flush mid-cursor ignores the time cap and saves the one-shot rows", async t => {
  const reference = await oneShot(t, "rekey");
  const systemID = await seed();
  env(t, { EVEJS_BUDGETED_DIFF_SLICE_MS: "0.01" });
  const take = capture(t);
  assert.equal(store.write(TABLE, `/systems/${systemID}/entities`, SHAPES.rekey(systemID)).success, true);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true, "one capped slice left the cursor open");
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store._diffCursorStateForTests(TABLE).active, false, "the sync flush finished it in its own turn");
  assert.deepEqual(take(systemID), reference);
  await settled();
  assert.equal(store._isTableDirtyForTests(TABLE), false);
});

test("T3a MUST 1: starvation bound - writes that keep re-queuing rows cannot keep the cursor open", async t => {
  const systemID = await seed();
  env(t, { EVEJS_BUDGETED_DIFF_SLICE_MS: "0.01", EVEJS_BUDGETED_DIFF_MAX_TURNS: "3" });
  const take = capture(t);
  const ids = Object.keys(entities(systemID));
  for (const id of ids.slice(0, 200)) {
    assert.equal(store.write(TABLE, `/systems/${systemID}/entities/${id}/remainingQuantity`, 50).success, true);
  }
  const before = store._flushStatsForTests.budgetedTurnBound || 0;
  let turns = 0;
  while (store._diffCursorStateForTests(TABLE).active || turns === 0) {
    store._runFlushTimerForTests(TABLE);
    turns += 1;
    // Mining keeps writing between slices: every turn re-queues a row.
    if (store._diffCursorStateForTests(TABLE).active) {
      assert.equal(store.write(TABLE, `/systems/${systemID}/entities/${ids[turns]}/remainingQuantity`, 40).success, true);
    }
    assert.ok(turns <= 4, `the cursor closes within MAX_TURNS + 1 turns (turn ${turns})`);
  }
  assert.equal(store._flushStatsForTests.budgetedTurnBound, before + 1, "the bound finished it");
  const batch = take(systemID);
  assert.ok(batch.upserts.length > 0);
  await settled();
  // The last value of every written rock is saved (the bound finishing the cursor keeps the touched rows).
  for (const id of ids.slice(1, turns)) {
    assert.equal(store.read(TABLE, `/systems/${systemID}/entities/${id}/remainingQuantity`).data, 40);
  }
  store._runFlushTimerForTests(TABLE);
  await settled();
  assert.equal(store._isTableDirtyForTests(TABLE), false);
  assert.equal(indexMatchesScan(), true);
});

test("T3a MUST 2: the saved-chunk index stays exact after a failed submit and a rebuild from disk", async t => {
  const systemID = await seed();
  assert.equal(store.write(TABLE, `/systems/${systemID}/entities`, SHAPES.rekey(systemID)).success, true);
  t.mock.method(worker, "submitDirect", () => { throw new Error("injected submit failure"); });
  let failed = false;
  try {
    const result = store.flushTableSync(TABLE);
    failed = !result || result.success !== true;
  } catch (_error) {
    failed = true;
  }
  t.mock.restoreAll();
  assert.equal(failed, true, "the injected failure reached the flush");
  assert.equal(indexMatchesScan(), true, "index == scan after the failed submit");
  assert.equal(store.flushTableSync(TABLE).success, true, "the next save sends the change");
  await settled();
  assert.equal(indexMatchesScan(), true, "index == scan after the retry");
  store._rebuildFlushBaselineFromDiskForTests(TABLE);
  assert.equal(indexMatchesScan(), true, "index == scan after a rebuild from disk");
  const size = require("../src/utils/holderSizes").capture()["gameStore.savedChunkIndex"];
  assert.ok(size && size.keys > 0 && size.prefixes > 0, `M5 holder reports the index (${JSON.stringify(size)})`);
  assert.equal(typeof store._savedChunkIndexMatchesForTests, "function", "the index == scan hook is there (not vacuous)");
});
