"use strict";

// b24 D1.4: the budgeted mining diff. The b23 soak showed one partial diff of
// miningRuntimeState routinely at ~245 ms (about 290 rock rows / 2.9 MB) and 676 ms at
// worst, all on the game thread. The diff now runs as a cursor: each debounce slice
// serialises at most EVEJS_BUDGETED_DIFF_SLICE_BYTES of rows (work counted, not
// milliseconds), and the rows are committed as ONE batch when the cursor ends, so a crash
// can never land half of a change (design ruling in VERDICT-b23-D1, "D1.4 design ruling").
//
// What these rows protect:
// - R4: a 2 MB diff runs in slices no bigger than the budget, and commits once.
// - the switch (EVEJS_BUDGETED_DIFF=0) is the mutant: one slice does it all.
// - a write or delete during the cursor lands in the same batch, with its latest value.
// - a sync flush mid-cursor finishes it in the same turn: still one batch.
// - a root write restarts it (whole-table diff, one batch).
// - same rows and the same work as the one-shot diff (nothing skipped, nothing extra).
// - kill -9 between slices recovers the previous durable state; a clean exit commits all.
require("./helpers/testEnv")({ persistenceDirect: true, budgetedDiffSliceBytes: 65536 });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const fixture = require("./helpers/miningRowFixture");
const ledger = require("../src/utils/mainThreadBlockLedger");

const TABLE = "miningRuntimeState";
const BUDGET = 65536;
let nextSystem = 30005000;

async function settled() {
  await store.waitForTableFlush(TABLE);
  await delay(20);
}

// N systems of 2,000 rocks, saved; returns their ids. Each system is ~0.75 MB of rock rows.
async function seed(count) {
  store.ensureTable(TABLE);
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const systemID = nextSystem++;
    ids.push(systemID);
    assert.equal(store.write(TABLE, `/systems/${systemID}`, fixture.system(systemID, 4, 500, 2)).success, true);
  }
  assert.equal(store.flushTableSync(TABLE).success, true);
  await settled();
  return ids;
}

function rockIDs(systemID) {
  return Object.keys(store.read(TABLE, `/systems/${systemID}/entities`).data || {});
}

// Change every rock (one write per rock, the way mining writes them).
function mine(ids, quantity) {
  for (const systemID of ids) {
    for (const id of rockIDs(systemID)) {
      assert.equal(store.write(TABLE, `/systems/${systemID}/entities/${id}/remainingQuantity`, quantity).success, true);
    }
  }
}

function batchesFor(t) {
  const submit = t.mock.method(worker, "submitDirect");
  return () => submit.mock.calls.filter(call => call.arguments[1] === TABLE).map(call => ({
    upserts: new Map(call.arguments[2]), deletes: call.arguments[3],
  }));
}

// Run budgeted debounce slices until the cursor closes; returns the per-slice states.
function drain() {
  const slices = [];
  for (let i = 0; i < 1000; i += 1) {
    store._runFlushTimerForTests(TABLE);
    const state = store._diffCursorStateForTests(TABLE);
    slices.push(state);
    if (!state.active) return slices;
  }
  throw new Error("cursor never closed");
}

test("R4: a 2 MB mining diff runs in budgeted slices and commits ONE batch", async t => {
  const ids = await seed(4);
  const batches = batchesFor(t);
  mine(ids, 300);
  const slices = drain();
  const states = slices.slice(0, -1);
  assert.ok(states.length >= 20, `a 2 MB diff takes many slices (${slices.length})`);
  for (const state of slices) {
    assert.ok(state.lastSliceBytes <= BUDGET + state.maxRowBytes,
      `slice work ${state.lastSliceBytes} B within the ${BUDGET} B budget plus one row (${state.maxRowBytes} B)`);
  }
  const done = slices[slices.length - 1];
  assert.ok(done.totalBytes >= 2_000_000, `the whole diff was serialised (${done.totalBytes} B)`);
  assert.equal(batches().length, 1, "one batch for the whole cursor");
  t.diagnostic(JSON.stringify({ slices: slices.length, sliceMs: slices.map(s => Math.round(s.lastSliceMs)) }));
  await settled();
  assert.equal(store._isTableDirtyForTests(TABLE), false);
});

test("mutant: with EVEJS_BUDGETED_DIFF=0 one slice serialises everything", async t => {
  const ids = await seed(3);
  process.env.EVEJS_BUDGETED_DIFF = "0";
  t.after(() => { delete process.env.EVEJS_BUDGETED_DIFF; });
  const batches = batchesFor(t);
  mine(ids, 250);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, false, "no cursor: the one-shot diff");
  assert.equal(batches().length, 1);
  assert.ok(batches()[0].upserts.size > 150, "the whole change went in one slice");
  await settled();
});

test("a write and a delete during the cursor land in the same batch with their latest value", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids, 300);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true);
  const [first] = ids;
  const rocks = rockIDs(first);
  // The first rocks are in the slice already diffed: change one and delete another. (Not
  // rocks[1]: the fixture's mining receipts name BELT_BASE + 1, so its id appears elsewhere.)
  assert.equal(store.write(TABLE, `/systems/${first}/entities/${rocks[0]}/remainingQuantity`, 7).success, true);
  assert.equal(store.remove(TABLE, `/systems/${first}/entities/${rocks[5]}`).success, true);
  drain();
  const all = batches();
  assert.equal(all.length, 1, "still one batch");
  // The fixture gives every system the same rock ids, so look only at the first system's rows.
  const ownRows = [...all[0].upserts].filter(([key]) => key.includes(String(first))).map(([, json]) => json);
  const text = ownRows.join("\n");
  const rowWith = id => ownRows.find(json => json.includes(`"entityID":${id},`));
  assert.ok(rowWith(rocks[0]), "the re-written rock's row is in the batch");
  assert.match(rowWith(rocks[0]), new RegExp(`"entityID":${rocks[0]},[^}]*"remainingQuantity":7`));
  assert.ok(!text.includes(`"entityID":${rocks[5]},`), "the deleted rock is gone from its row");
  assert.ok(text.includes(`"entityID":${rocks[6]},`), "its row is in the batch, without it");
  await settled();
  assert.equal(store.read(TABLE, `/systems/${first}/entities/${rocks[0]}/remainingQuantity`).data, 7);
});

test("a sync flush mid-cursor finishes it in the same turn: one batch, table clean", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids, 300);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true);
  assert.equal(store.flushTableSync(TABLE).success, true);
  assert.equal(store._diffCursorStateForTests(TABLE).active, false);
  assert.equal(batches().length, 1);
  assert.equal(store._isTableDirtyForTests(TABLE), false, "no second batch is owed");
  store._runFlushTimerForTests(TABLE);
  assert.equal(batches().length, 1, "a later timer has nothing to send");
  await settled();
});

test("a durable handoff (flushTableAsync) mid-cursor also finishes it as one batch", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids, 300);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true);
  const handoff = store.flushTableAsync(TABLE);
  assert.equal(handoff.success, true);
  assert.equal(store._diffCursorStateForTests(TABLE).active, false);
  assert.equal(batches().length, 1);
  await settled();
});

// b25: b24 R1 showed the mining baseline handoff / moon-belt fence finishing whole 2.8 MB cursors
// in one turn. Those callers already accept a pending answer, so they pass budgeted: true.
test("b25: a budgeted handoff (flushTableAsync budgeted) spends one slice and answers pending", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids, 300);
  const handoff = store.flushTableAsync(TABLE, { queue: true, syncFallback: false, budgeted: true });
  assert.equal(handoff.success, true);
  assert.equal(handoff.pendingDirty, true, "not durable yet: the caller treats it as pending");
  const state = store._diffCursorStateForTests(TABLE);
  assert.equal(state.active, true, "the cursor is still open after the handoff's turn");
  assert.ok(state.lastSliceBytes <= BUDGET + state.maxRowBytes, `one slice only (${state.lastSliceBytes} B)`);
  assert.equal(batches().length, 0, "nothing committed mid-cursor");
  drain();
  assert.equal(batches().length, 1, "the debounce slices finish it as ONE batch");
  await settled();
  assert.equal(store._isTableDirtyForTests(TABLE), false);
});

test("a root write during the cursor restarts it as a whole-table diff, one batch", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids, 300);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true);
  const whole = store.read(TABLE, "/").data;
  whole.systems[ids[0]].entities[rockIDs(ids[0])[0]].remainingQuantity = 11;
  assert.equal(store.write(TABLE, "/", whole).success, true);
  store._runFlushTimerForTests(TABLE);
  assert.equal(store._diffCursorStateForTests(TABLE).active, false, "the cursor was dropped, the full diff ran");
  assert.equal(batches().length, 1);
  await settled();
  assert.equal(store.read(TABLE, `/systems/${ids[0]}/entities/${rockIDs(ids[0])[0]}/remainingQuantity`).data, 11);
});

test("same rows and the same work as the one-shot diff", async t => {
  const ids = await seed(2);
  const batches = batchesFor(t);
  mine(ids, 300);
  const slices = drain();
  const budgeted = slices[slices.length - 1];
  await settled();
  process.env.EVEJS_BUDGETED_DIFF = "0";
  t.after(() => { delete process.env.EVEJS_BUDGETED_DIFF; });
  const before = store._flushStatsForTests.partial;
  mine(ids, 200);
  ledger.takeTelemetryWindow();
  store._runFlushTimerForTests(TABLE);
  const oneShotRows = ledger.takeTelemetryWindow().rows.find(row => row.table === TABLE);
  await settled();
  assert.equal(store._flushStatsForTests.partial, before + 1);
  const [cursorBatch, oneShotBatch] = batches();
  assert.deepEqual([...cursorBatch.upserts.keys()].sort(), [...oneShotBatch.upserts.keys()].sort(), "the same rows");
  assert.deepEqual(cursorBatch.deletes, oneShotBatch.deletes);
  assert.equal(budgeted.totalRows, budgeted.keysPlanned, "every planned row serialised exactly once (no writes in between)");
  assert.equal(budgeted.totalRows, oneShotRows.serializedRows, "the same rows serialised as the one-shot diff");
  // 300 and 200 have the same length, so the same rows serialise to the same byte count.
  assert.equal(budgeted.totalBytes, oneShotRows.serializedBytes, "the same work in bytes");
});

test("a table outside the budgeted set never opens a cursor", async () => {
  store.ensureTable("mail");
  assert.equal(store.write("mail", "/mailboxes/1", { unread: 1 }).success, true);
  store._runFlushTimerForTests("mail");
  assert.equal(store._diffCursorStateForTests("mail").active, false);
  await store.waitForTableFlush("mail");
});

const crashFixture = path.join(__dirname, "fixtures/b24BudgetedDiffCrashWorker.js");
function child(phase, extra = {}) {
  return spawnSync(process.execPath, ["--max-old-space-size=512", crashFixture], {
    env: { ...process.env, B24_PHASE: phase, EVEJS_GAMESTORE_OWNER_ROLE: "standalone", ...extra },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
}
function quantities(result) {
  const line = String(result.stdout).split(/\r?\n/).find(l => l.startsWith("QUANTITIES "));
  assert.ok(line, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice("QUANTITIES ".length));
}

test("kill -9 between slices recovers the previous durable state (no half batch)", async () => {
  await store.flushAllSync?.();
  const seeded = child("seed");
  assert.match(seeded.stdout, /SEEDED \{"success":true\}/, seeded.stderr);
  const killed = child("cursor", { B24_CURSOR_END: "kill" });
  assert.ok(stoppedByHardKill(killed, "INTERRUPT between budgeted diff slices"), `${killed.stdout}\n${killed.stderr}`);
  assert.deepEqual(quantities(child("read")), { 400: 6000 }, "every rock at the last durable value");
});

test("b25: kill -9 between slices of a HANDOFF-opened cursor recovers the previous durable state", async () => {
  const seeded = child("seed");
  assert.match(seeded.stdout, /SEEDED \{"success":true\}/, seeded.stderr);
  const killed = child("cursor", { B24_CURSOR_END: "kill", B24_CURSOR_OPEN: "handoff" });
  assert.ok(stoppedByHardKill(killed, "INTERRUPT between budgeted diff slices"), `${killed.stdout}\n${killed.stderr}`);
  assert.match(killed.stdout, /EVIDENCE cursor \{"active":true/, "the handoff left the cursor open");
  assert.deepEqual(quantities(child("read")), { 400: 6000 }, "every rock at the last durable value, nothing doubled");
});

test("a clean exit between slices commits the whole change", async () => {
  const seeded = child("seed");
  assert.match(seeded.stdout, /SEEDED \{"success":true\}/, seeded.stderr);
  const exited = child("cursor", { B24_CURSOR_END: "exit" });
  assert.equal(exited.status, 0, `${exited.stdout}\n${exited.stderr}`);
  assert.match(exited.stdout, /EXIT between budgeted diff slices/);
  assert.deepEqual(quantities(child("read")), { 300: 6000 }, "all of it, never a mix");
});
