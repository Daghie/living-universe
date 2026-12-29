"use strict";

// FIX-2 writer gap (port 261126.2, W6 design 'FIX-2', R32 condition C-F2a). Real persistence worker thread on a scratch WAL file.
// Several processes write ONE gamestore file; after a long batch the worker waits EVEJS_DIRECT_WRITER_GAP_MS (default 120, > one busy poll)
// before the NEXT direct batch, so a polling helper connection gets the lock between back-to-back world batches.
// C-F2a: never while a synchronous waiter (waitDirect / drain) is blocked on the worker; a gap in progress ends when one appears.
// Slow batches: a trigger on the scratch table runs a recursive-CTE busy loop calibrated to SLOW_MS per row.
// Bite (RED on 125492a19, no gap): row 1. Mutants: gap 0 (row 2), waiter slot ignored (rows 3-4).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const SLOW_MS = 1100;   // >= 2x the 500 ms default gap threshold: a faster CPU than the calibration saw must not turn a "long" batch short (1d failed once at 0 gapped batches)

function calibrate() {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const ms = run(2000000);
  db.close();
  return Math.round(2000000 * SLOW_MS / ms);
}

// env: values for this test's worker (set BEFORE the worker spawns, restored after).
function scratch(t, env0 = {}) {
  // the gap is the WORLD worker's (F2-1): the default role here is world; a row overrides it
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-gap-"));
  const dbPath = path.join(root, "gap.sqlite");
  // fresh modules: the worker reads its env at spawn, the controller is per test
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 20000 });
  const readers = [];
  let down = false;
  const shutdown = async () => { if (down) return; down = true; await controller.shutdown(); };
  t.after(async () => {
    for (const r of readers) { try { r.close(); } catch (e) { /* closed */ } }
    await shutdown();
    sqliteStore.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  return { controller, dbPath, open, shutdown };
}

const rowsOf = (prefix, n = 1) => Array.from({ length: n }, (_, i) => [`${prefix}${i}`, JSON.stringify({ i })]);

// creates the worker and the table, then makes every insert into it cost SLOW_MS
async function armSlowTable(f, table, loop) {
  f.controller.submitDirect(f.dbPath, table, rowsOf("warm"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const db = f.open();
  db.exec(`CREATE TRIGGER slow_${table} AFTER INSERT ON "${table}" BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${loop}) SELECT x FROM c); END`);
  return db;
}
const submitSlow = (f, table, prefix, count) => Array.from({ length: count }, (_, i) => f.controller.submitDirect(f.dbPath, table, rowsOf(`${prefix}${i}-`), []));

let LOOP;
test.before(() => { LOOP = calibrate(); });

// B = a helper connection (busy_timeout 5 s) writing one row; returns when it committed.
async function helperWrite(db, table, key) {
  const t0 = performance.now();
  // asynchronous retry loop would hide the busy handler: use the blocking busy_timeout path in a microtask gap
  await delay(0);
  db.prepare(`INSERT OR REPLACE INTO "${table}" (key, json) VALUES (?, ?)`).run(key, "{}");
  return performance.now() - t0;
}

// R32 ruling: the two rows that read SQLite's busy-poll timing through a helper connection run ONLY in the exclusive timing window
// (LU_TIMING_ROWS=1: both slot locks, nothing else running); everywhere else 'DIRECT-GAP-HELPER NOT MEASURED' (never a pass). The
// deterministic rows (worker-measured gap, no helper timing) are always on: 1d, 2d, 3 / 4 (waiter), 5-8.
const TIMING_ON = process.env.LU_TIMING_ROWS === "1";
if (!TIMING_ON) console.log("DIRECT-GAP-HELPER NOT MEASURED: the helper-between-batches rows need the exclusive timing window (LU_TIMING_ROWS=1, both slot locks, nothing else running)");
const TIMING_SKIP = { skip: TIMING_ON ? false : "NOT MEASURED: helper busy-poll timing rows run only in the exclusive timing window (LU_TIMING_ROWS=1)" };

// rows landed in <table> whose key starts with <prefix> (a plain reader: WAL readers do not wait for the worker)
async function waitRows(f, table, prefix, count, timeoutMs = 20000) {
  const db = f.open();
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(`${prefix}%`).n >= count) return;
    await delay(25);
  }
  assert.fail(`${count} rows with prefix ${prefix} did not land in ${timeoutMs} ms`);
}

test("1d (deterministic, bite): after a >= 500 ms batch the worker waits >= 110 ms (worker-measured) before EACH next direct batch, no helper involved", async t => {
  const f = scratch(t);
  await armSlowTable(f, "gapT", LOOP);
  submitSlow(f, "gapT", "a", 4);                      // no synchronous waiter
  await waitRows(f, "gapT", "a", 4);
  await delay(150);                                   // the completion messages are handled by this thread's event loop
  const stats = f.controller.getDirectStats();
  assert.equal(stats.gapBatches, 3, `batches 2, 3 and 4 each waited out a gap: ${JSON.stringify({ gapBatches: stats.gapBatches, gapWaitMs: stats.gapWaitMs, gapCutBatches: stats.gapCutBatches })}`);
  assert.ok(stats.gapWaitMs >= 3 * 110, `the worker measured ${stats.gapWaitMs} ms of gap over 3 batches (each >= 110 of the 120 ms setting)`);
  assert.equal(stats.gapCutBatches, 0, "no synchronous waiter cut a gap");
});

test("2d (deterministic, C-F2a): with a synchronous waiter flagged at once no batch waits out any gap (worker-measured: 0 gapped batches, 0 ms)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 1500 });
  await armSlowTable(f, "gapT", LOOP);
  const ops = submitSlow(f, "gapT", "a", 4);
  assert.equal(f.controller.waitDirect(ops[3].seq, 30000).durable, true);
  await delay(150);
  const stats = f.controller.getDirectStats();
  assert.deepEqual([stats.gapBatches, stats.gapWaitMs], [0, 0], "the batches a fence waits on are never gapped");
});

test("1 (bite, timing window): back-to-back long world batches leave a gap - a polling helper connection commits BEFORE the last batch, not after all of them", TIMING_SKIP, async t => {
  const f = scratch(t);
  await armSlowTable(f, "gapT", LOOP);
  const helper = f.open();
  const ops = submitSlow(f, "gapT", "a", 4);
  const startedAt = performance.now();
  await delay(60);                                   // batch 1 holds the lock
  const waited = await helperWrite(helper, "gapT", "helper");   // blocks this thread in SQLite's busy handler (busy_timeout 5 s)
  const helperDoneAt = performance.now() - startedAt;
  const allDone = f.controller.waitDirect(ops[3].seq, 20000);
  const allDoneAt = performance.now() - startedAt;
  assert.equal(allDone.durable, true);
  assert.ok(allDoneAt > 3 * SLOW_MS * 0.8, `the four batches really were long (${allDoneAt.toFixed(0)} ms)`);
  assert.ok(helperDoneAt < allDoneAt - 1.2 * SLOW_MS, `helper committed at ${helperDoneAt.toFixed(0)} ms, the 4 batches ended at ${allDoneAt.toFixed(0)} ms: it must get in between batches, not after the last`);
  await delay(100);                                   // the worker's completion messages are handled by this thread's event loop
  const stats = f.controller.getDirectStats();
  assert.ok(stats.gapBatches >= 1 && stats.gapWaitMs >= 100, `F2-3 counters: ${JSON.stringify({ gapBatches: stats.gapBatches, gapWaitMs: stats.gapWaitMs, gapCutBatches: stats.gapCutBatches })}`);
  void waited;
});

test("2 (mutant, timing window): gap 0 = the old worker - the helper is starved until the last batch", TIMING_SKIP, async t => {
  const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 0 });
  await armSlowTable(f, "gapT", LOOP);
  const helper = f.open();
  const ops = submitSlow(f, "gapT", "a", 4);
  const startedAt = performance.now();
  await delay(60);
  await helperWrite(helper, "gapT", "helper");
  const helperDoneAt = performance.now() - startedAt;
  assert.equal(f.controller.waitDirect(ops[3].seq, 20000).durable, true);
  const allDoneAt = performance.now() - startedAt;
  assert.ok(helperDoneAt > allDoneAt - 1.2 * SLOW_MS, `without the gap the helper waits for (nearly) every batch: helper ${helperDoneAt.toFixed(0)} ms, batches ${allDoneAt.toFixed(0)} ms`);
});

test("3 (C-F2a): a synchronous waiter blocked on the worker is never gapped - 4 long batches with a 1,500 ms gap setting finish in ~4 batch times", async t => {
  const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 1500 });
  await armSlowTable(f, "gapT", LOOP);
  const ops = submitSlow(f, "gapT", "a", 4);
  const t0 = performance.now();
  const waited = f.controller.waitDirect(ops[3].seq, 30000);
  const ms = performance.now() - t0;
  assert.equal(waited.durable, true);
  assert.ok(ms < 4 * SLOW_MS * 1.6 + 800, `${ms.toFixed(0)} ms: a 1,500 ms gap before each later batch would add 4,500 ms`);
});

for (const how of ["waitDirect", "drain"]) {
  test(`4 (C-F2a): a gap already in progress ends the moment a synchronous waiter appears (${how})`, async t => {
    const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 3000 });
    await armSlowTable(f, "gapT", LOOP);
    const [first, second] = submitSlow(f, "gapT", "a", 2);
    await delay(SLOW_MS + 350);                      // batch 1 done, the 3 s gap before batch 2 is running
    assert.equal(f.controller.waitDirect(first.seq, 100).durable, true, "batch 1 is durable (the gap is on batch 2)");
    const t0 = performance.now();
    const done = how === "waitDirect" ? f.controller.waitDirect(second.seq, 20000) : f.controller.drain(20000);
    const ms = performance.now() - t0;
    assert.ok(done.durable === true || done.timedOut === false, how);
    assert.ok(ms < SLOW_MS * 1.8 + 500, `${how}: ${ms.toFixed(0)} ms - only the batch itself, the rest of the 3,000 ms gap is skipped`);
  });
}

test("5: a short batch opens no gap (fast batches back to back, 1,500 ms gap setting, default 500 ms threshold)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 1500 });
  f.controller.submitDirect(f.dbPath, "fastT", rowsOf("warm"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const ops = Array.from({ length: 6 }, (_, i) => f.controller.submitDirect(f.dbPath, "fastT", rowsOf(`f${i}-`, 3), []));
  await waitRows(f, "fastT", "f", 18);               // all six short batches landed (polled, no wall bound: the property is the worker's own gap counter)
  assert.equal(f.controller.waitDirect(ops[5].seq, 20000).durable, true);
  await delay(150);                                  // the completion messages are handled by this thread's event loop
  const stats = f.controller.getDirectStats();
  assert.deepEqual([stats.gapBatches, stats.gapWaitMs, stats.gapCutBatches], [0, 0, 0], "batches below the threshold never wait out a gap (worker-measured)");
  assert.equal(stats.acknowledged, 7);
});

// Port 261223.2 (review A2a F1): stock gives the other processes a pause after 1 s of back-to-back saves, each of them
// short; LU's lane does the same. The 5 s threshold for ONE long batch is out of reach here, so only that rule can act.
const RUN = { EVEJS_DIRECT_WRITER_GAP_AFTER_MS: 5000 };

test("9d (deterministic): a run of ~400 ms batches gets a gap after each second of back-to-back saving", async t => {
  const f = scratch(t, RUN);
  await armSlowTable(f, "gapT", Math.round(LOOP * 400 / SLOW_MS));
  submitSlow(f, "gapT", "a", 10);
  await waitRows(f, "gapT", "a", 10);
  await delay(150);
  const stats = f.controller.getDirectStats();
  assert.ok(stats.gapBatches >= 2 && stats.gapBatches < 9, `some batches waited, not each one: ${stats.gapBatches}`);
  assert.ok(stats.gapWaitMs >= stats.gapBatches * 110, `${stats.gapWaitMs} ms over ${stats.gapBatches} gaps`);
});

test("9 (bite): a long run of ~400 ms saves - a second writer is never refused", { timeout: 120_000 }, async t => {
  const COUNT = 28;                                  // ~11 s of saving, more than twice the 5 s a second writer waits
  const f = scratch(t, RUN);
  await armSlowTable(f, "gapT", Math.round(LOOP * 400 / SLOW_MS));
  const second = f.open(), reader = f.open();
  const landed = () => reader.prepare('SELECT count(*) AS n FROM "gapT" WHERE key LIKE \'a%\'').get().n;
  submitSlow(f, "gapT", "a", COUNT);
  await delay(60);                                   // the first batch holds the lock
  let writes = 0, refused = 0;
  const startedAt = performance.now();
  while (landed() < COUNT && performance.now() - startedAt < 90_000) {
    try {
      second.exec("BEGIN IMMEDIATE");                // blocks this thread in SQLite's 5 s wait, as a wallet save does
      second.exec("COMMIT");
      writes += 1;
    } catch (error) {
      if (error.code !== "SQLITE_BUSY") throw error;
      refused += 1;
    }
    await delay(20);
  }
  assert.equal(landed(), COUNT, "every batch was saved");
  assert.equal(refused, 0, `refused ${refused}x, ${writes} writes went through`);
  assert.ok(writes >= 3, `the second writer got in during the run (${writes}x)`);
});

test("6: order and durability - batches waiting out a gap are applied in submission order, and shutdown loses none", async t => {
  const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 400 });
  await armSlowTable(f, "gapT", LOOP);
  submitSlow(f, "gapT", "a", 3);
  // a later batch for a key of an earlier one: the last submitted value must win
  f.controller.submitDirect(f.dbPath, "gapT", [["a0-0", JSON.stringify({ v: "last" })]], []);
  await f.shutdown();                                // drains (a waiter: no gap) then closes the worker
  const db = new Database(f.dbPath, { readonly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM "gapT" WHERE key LIKE \'a%\'').get().n, 3);
    assert.deepEqual(JSON.parse(db.prepare('SELECT json FROM "gapT" WHERE key = ?').get("a0-0").json), { v: "last" });
  } finally { db.close(); }
});

test("7 (F2-1): the helper roles are never gapped - a scheduler / wallet worker runs back-to-back batches at once (1,500 ms gap setting)", async t => {
  for (const role of ["scheduler", "wallet"]) {
    const f = scratch(t, { EVEJS_GAMESTORE_OWNER_ROLE: role, EVEJS_DIRECT_WRITER_GAP_MS: 1500 });
    await armSlowTable(f, `gapT${role}`, LOOP);
    submitSlow(f, `gapT${role}`, "a", 3);
    await delay(3 * SLOW_MS + 700);                  // no waiter: a world worker with this setting would still be inside its first 1,500 ms gap
    const db = f.open();
    assert.equal(db.prepare(`SELECT count(*) AS n FROM "gapT${role}" WHERE key LIKE 'a%'`).get().n, 3, role);
    assert.equal(f.controller.getDirectStats().gapBatches, 0, role);
    await f.shutdown();
  }
});

test("8: rollback EVEJS_DIRECT_WRITER_GAP_MS=0 and a non-world role are the same worker as 125492a19 (no gap counters move)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_WRITER_GAP_MS: 0 });
  await armSlowTable(f, "gapT", LOOP);
  const ops = submitSlow(f, "gapT", "a", 2);
  assert.equal(f.controller.waitDirect(ops[1].seq, 20000).durable, true);
  assert.deepEqual([f.controller.getDirectStats().gapBatches, f.controller.getDirectStats().gapWaitMs, f.controller.getDirectStats().gapCutBatches], [0, 0, 0]);
});
