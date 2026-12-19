"use strict";

// F3 W2 (go1q 77b, 7 Dec 2026; design F3-FENCE-JUMP-DESIGN-20261206 + Opus review C1-C4): a player's small mining fence no
// longer waits behind a whole npcRuntimeState chunk train - it commits at the train's next NON-FINAL chunk boundary (its own
// EVEJS_DIRECT_JUMP_NPC switch). Real persistence worker + scratch WAL store (the portN1NpcChunkedApply harness).
//
// Rows (each behaviour row is RED on an earlier dev build, where no fence jumps):
//  R1 play shape (C1): an 8-chunk npc train + the 4-fence player cycle (intent -> items grant -> depletion -> completed) ->
//     every fence commits at a boundary, before the train's final txn, one ack each; the train reports the hand-overs.
//  W2 timing: one jumpable fence behind a 10-chunk train acks within one chunk of arriving (RED on dev: waits the train).
//  R2 same-table order (C3): two jumpable miningCargoCommits batches -> the second never passes the first; a lone jumpable
//     fence in the same table DOES jump (RED on dev: no jump; with the same-table guard off the order assertion fails).
//  R3 pin (Opus: dungeon + non-player items): an unmarked dungeonRuntimeState / items fence behind the train still waits it.
//  R6 failure (C4): a jumped fence that fails holds the lane - the train's own final txn never lands (RED on dev: it does).
//  R6b (C4): a waiter queued BEFORE the failed jumped batch fails fast instead of sitting to the 5 s deadline (RED on dev).
//  R7 rollback: EVEJS_DIRECT_JUMP_SMALL='' and EVEJS_DIRECT_JUMP_NPC='' each give today's wait (pins; the R1 jump is the bite).
//  R8 (C3): a row-scoped depletion waiting behind an ACTIVE miningRuntimeState train is refused (same table, even though
//     miningRuntimeState is a chunk table); it commits only after the train's rows.
//  R9 lives in go1q77bSmallFenceJumpGate.test.js (the main-thread flag decision with a pending depletion batch).
//  FIN-P1 (Opus FINAL C-1, probe test-tmp/fin77b/zzFin77bProbe.test.js): a jumpable fence never passes a QUEUED PLAIN batch of
//     another table (characters) - the W2 ahead-loop only continues past npcRuntimeState batches. Mutant F1 (`if (small)
//     continue;`, FINAL file) makes this row RED: the fence jumps ahead of the plain batch and lands first.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const CHUNK_MS = 200;
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const CARGO = "miningCargoCommits";
const ITEMS = "items";
const MINING = "miningRuntimeState";
const DUNGEON = "dungeonRuntimeState";
const MANIFEST = "livingEconomyStorageV2";
const PLAIN = "characters";

function calibrate(targetMs) {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const ms = run(2000000);
  db.close();
  return Math.round(2000000 * targetMs / ms);
}
let LOOP;
test.before(() => { LOOP = calibrate(CHUNK_MS); });

function scratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-f3w2-"));
  const dbPath = path.join(root, "f3w2.sqlite");
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  const readers = [];
  let down = false;
  const close = async () => { if (down) return; down = true; await controller.shutdown(); sqliteStore.close(); };
  t.after(async () => {
    try { await close(); } catch (e) { /* closed by the test */ }
    for (const r of readers) { try { r.close(); } catch (e) { /* closed */ } }
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  return { controller, dbPath, open, close };
}

const job = (i, pad, indicator) => [`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, indicator, pad })];
const manifest = stamp => [MANIFEST, JSON.stringify({ status: "complete", jobsCount: 8, stamp })];
const one = (key, extra = {}) => [[key, JSON.stringify({ key, ...extra })]];
const trigName = table => table.replace(/[^A-Za-z0-9]/g, "_");

// Warm every table the rows touch (createSqlTable on first direct write), then the ordlog + its per-table triggers: npc rows
// are UPDATEs, the fences' keys are INSERTs, the final txn restates the manifest (UPDATE).
async function arm(f, { slow = false } = {}) {
  f.controller.submitDirect(f.dbPath, NPC, [[`livingUniverseFlightsV2${SEP}f0`, JSON.stringify({ flightID: 0 })]]);
  for (const [table, key] of [[CARGO, "warm:mcc"], [ITEMS, "warm:item"], [MINING, "warm:mining"], [DUNGEON, "warm:dungeon"]]) {
    f.controller.submitDirect(f.dbPath, table, one(key));
  }
  assert.equal(f.controller.drain(10000).timedOut, false);
  const db = f.open();
  db.exec("CREATE TABLE ordlog (n INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, op TEXT, k TEXT)");
  for (const table of [NPC, CARGO, ITEMS, MINING, DUNGEON]) {
    const n = trigName(table);
    db.exec(`CREATE TRIGGER log_${n}_ins AFTER INSERT ON "${table}" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('${table}', 'ins', new.key); END`);
    db.exec(`CREATE TRIGGER log_${n}_upd AFTER UPDATE ON "${table}" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('${table}', 'upd', new.key); END`);
  }
  if (slow) {
    const burn = `SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c);`;
    for (const event of ["INSERT", "UPDATE"]) {
      db.exec(`CREATE TRIGGER slow_npc_${event.toLowerCase()} AFTER ${event} ON "${NPC}" WHEN new.key LIKE 'livingEconomyJobsV2${SEP}%' BEGIN ${burn} END`);
    }
  }
  return db;
}
const ordOf = db => db.prepare("SELECT t, op, k FROM ordlog ORDER BY n").all();
const stats = f => f.controller.getDirectStats();
async function settle(f, ms = 250) { await delay(ms); return stats(f); }
const at = (log, table, key) => log.findIndex(r => r.t === table && r.k === key);

// One jumpable direct batch (the main thread's marker is forged at this level; the gate itself is
// go1q77bSmallFenceJumpGate.test.js). caller is irrelevant to the worker - only the flag is.
const jump = (f, table, key, extra) => f.controller.submitDirect(f.dbPath, table, one(key, extra), [], { jumpable: true });

test("R1 (C1 play shape): an 8-chunk npc train + the 4-fence player cycle -> every fence commits at a boundary, before the final txn", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 8 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const acked = [];
  f.controller.onDirectAcknowledged(op => acked.push(op.operationId));
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 8 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  // the player cycle in its real order: intent -> items grant -> depletion -> completed (distinct keys: the worker treats them
  // as opaque; the real domain updates one cargo key, which changes nothing about the jump machinery)
  const cycle = [
    { table: CARGO, key: "player:9000001:9000002", row: { status: "pending" } },
    { table: ITEMS, key: "item:9100001", row: { typeID: 1230 } },
    { table: MINING, key: `systems${SEP}30000162${SEP}entities${SEP}5000001`, row: { remainingQuantity: 990 } },
    { table: CARGO, key: "player:9000001:9000002:completed", row: { status: "completed" } },
  ];
  const waits = [];
  const seqs = [];
  for (const fence of cycle) {
    const t0 = performance.now();
    const op = jump(f, fence.table, fence.key, fence.row);
    seqs.push(op.seq);
    assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true, `${fence.table} ${fence.key} durable`);
    waits.push(performance.now() - t0);
  }
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const manifestAt = at(log, NPC, MANIFEST);
  const firstNpcAt = log.findIndex(r => r.t === NPC);
  assert.ok(manifestAt > 0 && firstNpcAt >= 0, `train rows in the log: ${log.length}`);
  // (a) ORDER: every fence row sits inside the train, before its final txn. Dev: all four land after the final (the fence
  // waits the whole train), so this is the RED line on c5c8a9344.
  const fenceAt = [];
  for (const fence of cycle) {
    const i = at(log, fence.table, fence.key);
    assert.ok(i >= 0, `${fence.table} ${fence.key} reached the disk`);
    assert.ok(i > firstNpcAt, `${fence.key} committed after the train started (mid-train)`);
    assert.ok(i < manifestAt, `${fence.key} committed BEFORE the train's final txn (RED on dev: it waits the whole train)`);
    fenceAt.push(i);
  }
  assert.deepEqual(fenceAt, [...fenceAt].sort((a, b) => a - b), "the cycle's fences commit in cycle order");
  // (b) one ack per fence (a jumped batch is answered once, by its own slot-6 completion)
  for (const seq of seqs) assert.equal(acked.filter(id => id === seq).length, 1, `seq ${seq} acknowledged exactly once`);
  // (c) bounded per fence: <= one chunk + its own small txn (the train's slowest chunk is the yardstick, same run)
  for (const [i, ms] of waits.entries()) {
    assert.ok(ms <= s.maxChunkMs + 1000, `fence ${i + 1} waited ${ms.toFixed(0)} ms (one chunk is ${Math.round(s.maxChunkMs)} ms)`);
  }
  // (d) counters: four small jumps, reported on both the fences and the train
  assert.equal(s.smallJumps, 4, `jumped small fences: ${JSON.stringify(s)}`);
  assert.equal(s.npcSmallJumps, 4, "the npc train reports the four boundaries it handed over");
});

test("W2 timing: one jumpable fence behind a 10-chunk npc train acks within one chunk and before the final txn", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 10 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 10 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  const t0 = performance.now();
  const fence = jump(f, CARGO, "player:9000003:9000004", { status: "pending" });
  assert.equal(f.controller.waitDirect(fence.seq, 30000).durable, true);
  const waitedMs = performance.now() - t0;
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const fenceAt = at(log, CARGO, "player:9000003:9000004");
  const manifestAt = at(log, NPC, MANIFEST);
  assert.ok(fenceAt >= 0 && manifestAt > 0 && fenceAt < manifestAt,
    `the fence committed inside the train, not after its final txn (fence ${fenceAt}, final ${manifestAt}; RED on dev)`);
  assert.ok(waitedMs <= s.maxChunkMs + 1000,
    `the fence acked ${waitedMs.toFixed(0)} ms after posting; the slowest chunk is ${Math.round(s.maxChunkMs)} ms (one chunk, not ten)`);
  assert.equal(s.smallJumps, 1);
});

test("R2 (C3 same-table order): a second jumpable cargo batch never passes the first; a lone jumpable fence still jumps", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 6 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  // control: a lone jumpable fence with nothing of its table ahead MUST jump (RED on dev: it waits the whole train)
  const train1 = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  const lone = jump(f, CARGO, "player:9000005:9000006", { status: "pending" });
  assert.equal(f.controller.waitDirect(lone.seq, 30000).durable, true);
  assert.equal(f.controller.waitDirect(train1.seq, 60000).durable, true);
  let s = await settle(f);
  let log = ordOf(db);
  const loneAt = at(log, CARGO, "player:9000005:9000006");
  const final1 = at(log, NPC, MANIFEST);
  assert.ok(loneAt >= 0 && final1 > 0 && loneAt < final1, "the lone fence jumped the train (RED on dev: no fence jumps)");
  assert.equal(s.smallJumps, 1);
  // same table: A then B, both jumpable, B is the waited one. The worker must refuse B past A (two write-direct messages).
  db.exec("DELETE FROM ordlog");
  const train2 = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "y".repeat(300000), i + 200)).concat([manifest("final2")]));
  const a = jump(f, CARGO, "player:9000007:9000008", { status: "pending", order: "A" });
  const b = jump(f, CARGO, "player:9000007:9000009", { status: "pending", order: "B" });
  assert.equal(f.controller.waitDirect(b.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(a.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(train2.seq, 60000).durable, true);
  s = await settle(f);
  log = ordOf(db);
  const aAt = at(log, CARGO, "player:9000007:9000008");
  const bAt = at(log, CARGO, "player:9000007:9000009");
  const final2 = at(log, NPC, MANIFEST);
  assert.ok(aAt >= 0 && bAt >= 0, "both same-table batches reached the disk");
  assert.ok(aAt < bAt, "A committed before B (same-table FIFO; guard-off mutant: B jumps at the boundary and lands first)");
  assert.ok(final2 > 0 && aAt > final2, "the refused pair ran after the train (the guard did not let either jump)");
  assert.equal(s.smallJumps, 1, "only the lone control fence jumped in this store (the pair was refused: guard bites)");
});

test("R2b (C3): a jumpable depletion is refused past a QUEUED same-table CHUNK-TABLE batch (M2: guard off -> it jumps and lands first)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000 });
  const db = await arm(f, { slow: false });
  // warm the rows the two slow trains will UPDATE (both tables chunk by bytes; the trigger makes every chunk ~one budget)
  f.controller.submitDirect(f.dbPath, DUNGEON, Array.from({ length: 8 }, (_, i) => [`instances${SEP}${i}`, JSON.stringify({ i, pad: "o" })]));
  f.controller.submitDirect(f.dbPath, MINING, Array.from({ length: 6 }, (_, i) => [`systems${SEP}q${i}`, JSON.stringify({ i, pad: "o" })]));
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const burn = `SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c);`;
  db.exec(`CREATE TRIGGER slow_dungeon_upd AFTER UPDATE ON "${DUNGEON}" WHEN new.key LIKE 'instances${SEP}%' BEGIN ${burn} END`);
  db.exec(`CREATE TRIGGER slow_queued_mining_upd AFTER UPDATE ON "${MINING}" WHEN new.key LIKE 'systems${SEP}q%' BEGIN ${burn} END`);
  const dungeon = f.controller.submitDirect(f.dbPath, DUNGEON, Array.from({ length: 8 }, (_, i) => [`instances${SEP}${i}`, JSON.stringify({ i, pad: "x".repeat(600000) })]));
  // queued ahead of the waiter: a SAME-TABLE chunk-table batch (6 rows -> 6 chunks). The old ahead rule alone (all ahead in
  // CHUNK_TABLES) would let the waited depletion jump past THIS batch; only the queued same-table guard refuses it (M2).
  const queuedMining = f.controller.submitDirect(f.dbPath, MINING, Array.from({ length: 6 }, (_, i) => [`systems${SEP}q${i}`, JSON.stringify({ i, pad: "x".repeat(600000) })]));
  const depletion = jump(f, MINING, `systems${SEP}777`, { remainingQuantity: 990 });
  assert.equal(f.controller.waitDirect(depletion.seq, 120000).durable, true);
  assert.equal(f.controller.waitDirect(queuedMining.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(dungeon.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const depAt = at(log, MINING, `systems${SEP}777`);
  const queuedAt = log.map((r, i) => (r.t === MINING && r.k.startsWith(`systems${SEP}q`) ? i : -1)).filter(i => i >= 0);
  assert.ok(queuedAt.length > 0 && depAt > Math.max(...queuedAt),
    "the depletion committed after every row of the queued same-table batch (M2: guard off -> it jumps at a dungeon boundary and lands first)");
  assert.equal(s.smallJumps, 0, "the queued same-table guard refused the jump");
});

test("R3 (pin, Opus: not allowlisted): an unmarked dungeonRuntimeState / non-player items fence still waits the whole train", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 6 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  // neither carries the flag: the main gate never marks a dungeon batch or a non-mining items batch (gate row), so the worker
  // has nothing to honour - both wait the FIFO.
  const dungeon = f.controller.submitDirect(f.dbPath, DUNGEON, one(`instances${SEP}1`));
  const itemsOther = f.controller.submitDirect(f.dbPath, ITEMS, one("item:9100002"));
  assert.equal(f.controller.waitDirect(dungeon.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(itemsOther.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const finalAt = at(log, NPC, MANIFEST);
  const dAt = at(log, DUNGEON, `instances${SEP}1`);
  const iAt = at(log, ITEMS, "item:9100002");
  assert.ok(dAt > finalAt && iAt > finalAt, `unmarked fences stayed behind the train (dungeon ${dAt}, items ${iAt}, final ${finalAt})`);
  assert.equal(s.smallJumps, 0, "nothing jumped");
});

test("R6 (C4 failure): a jumped fence that fails holds the lane - the train's own final txn never lands (RED on dev: it does)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 6 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  // the jumped fence's row makes the transaction fail (a table trigger, real SQLite error)
  db.exec(`CREATE TRIGGER fail_cargo BEFORE INSERT ON "${CARGO}" WHEN new.key = 'player:9000009:9000010' BEGIN SELECT RAISE(ABORT, 'F3_TEST_JUMPED_FAIL'); END`);
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  const failed = [];
  f.controller.onDirectFailed(op => failed.push(op.operationId));
  const bad = jump(f, CARGO, "player:9000009:9000010", { status: "pending" });
  const later = f.controller.submitDirect(f.dbPath, CARGO, one("player:9000011:9000012", { status: "pending" }));
  const waited = f.controller.waitDirect(bad.seq, 30000);
  assert.equal(waited.durable, false, "the jumped fence failed");
  // `later` is released by the same failure (a waiter on it afterwards reads "not pending"; the failure callback is the proof)
  assert.ok(failed.includes(later.seq), `the batch queued behind the failure was failed too: ${JSON.stringify(failed)}`);
  const log = ordOf(db);
  assert.equal(log.some(r => r.t === NPC && r.k === MANIFEST && r.op === "upd"), false,
    "the train's final txn never landed after the jumped failure (RED on dev: the train finishes before the fence fails)");
  assert.equal(log.some(r => r.k === "player:9000011:9000012"), false, "no later batch reached the disk");
});

test("R6b (C4): a waiter queued BEFORE the failed jumped batch fails fast, not after the 5 s fence deadline (RED on dev: 5 s)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 6 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  db.exec(`CREATE TRIGGER fail_cargo2 BEFORE INSERT ON "${CARGO}" WHEN new.key = 'player:9000013:9000014' BEGIN SELECT RAISE(ABORT, 'F3_TEST_EARLIER_WAITER'); END`);
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  // A: an npc batch queued ahead of the jumped fence B (small, update-only -> a plain npc task)
  const a = f.controller.submitDirect(f.dbPath, NPC, [[job(0)[0], JSON.stringify({ jobID: "j0", indicator: 0, pad: "q" })]]);
  const b = jump(f, CARGO, "player:9000013:9000014", { status: "pending" });
  assert.equal(f.controller.waitDirect(b.seq, 30000).durable, false, "the jumped fence failed");
  const t0 = performance.now();
  const waited = f.controller.waitDirect(a.seq, 30000);
  const elapsed = performance.now() - t0;
  assert.equal(waited.durable, false, "the earlier waiter can never commit behind the failure");
  assert.ok(waited.timedOut !== true, "it did not fail by the 5 s deadline");
  assert.ok(elapsed < 2000, `the earlier waiter answered in ${elapsed.toFixed(0)} ms, not at the 5 s deadline (RED on dev)`);
});

// RV finding 1: the two rollback cases must NOT share one process env (the loop's case 2 used to inherit case 1's switch, so
// the NPC-switch control was vacuous). Both switches are now set EXPLICITLY per test, and each case is its own test, so the
// env restore happens between them. M4 (worker ignores JUMP_SMALL_NPC: `if (run.npc !== null && !small) return;`) must make
// R7b RED; without per-case values it stayed green.
test("R7a rollback EVEJS_DIRECT_JUMP_SMALL='': the flag path is off (NPC switch explicitly ON) - the fence waits the whole train", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000, EVEJS_DIRECT_JUMP_SMALL: "", EVEJS_DIRECT_JUMP_NPC: "1" });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 4 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 4 }, (_, i) => job(i, "z".repeat(300000), i + 300)).concat([manifest("final")]));
  const fence = jump(f, CARGO, "player:9000015:9000016", { status: "pending" });
  assert.equal(f.controller.waitDirect(fence.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const finalAt = at(log, NPC, MANIFEST);
  const fenceAt = at(log, CARGO, "player:9000015:9000016");
  assert.ok(fenceAt > finalAt, "EVEJS_DIRECT_JUMP_SMALL='' with JUMP_NPC=1: the fence still waits the whole train (today's path)");
  assert.equal(s.smallJumps, 0, "EVEJS_DIRECT_JUMP_SMALL='': no small jump");
});

test("R7b rollback EVEJS_DIRECT_JUMP_NPC='': the small path is explicitly ON, the npc boundary refuses (M4 goes RED here)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000, EVEJS_DIRECT_JUMP_SMALL: "1", EVEJS_DIRECT_JUMP_NPC: "" });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 4 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 4 }, (_, i) => job(i, "z".repeat(300000), i + 300)).concat([manifest("final")]));
  const fence = jump(f, CARGO, "player:9000015:9000016", { status: "pending" });
  assert.equal(f.controller.waitDirect(fence.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const finalAt = at(log, NPC, MANIFEST);
  const fenceAt = at(log, CARGO, "player:9000015:9000016");
  assert.ok(fenceAt > finalAt, "EVEJS_DIRECT_JUMP_NPC='' with JUMP_SMALL=1: the flagged fence waits the whole train (M4: ignoring the switch -> it jumps and this goes RED)");
  assert.equal(s.smallJumps, 0, "EVEJS_DIRECT_JUMP_NPC='': no small jump at the npc boundary");
});

test("R8 (C3): a jumpable depletion behind an ACTIVE miningRuntimeState train is refused - same table, chunk table or not", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000 });
  const db = await arm(f, { slow: false });
  const old = Array.from({ length: 8 }, (_, i) => [`systems${SEP}${i}`, JSON.stringify({ i, pad: "o" })]);
  f.controller.submitDirect(f.dbPath, MINING, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  db.exec(`CREATE TRIGGER slow_mining_upd AFTER UPDATE ON "${MINING}" WHEN new.key LIKE 'systems${SEP}%' BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
  const train = f.controller.submitDirect(f.dbPath, MINING, Array.from({ length: 8 }, (_, i) => [`systems${SEP}${i}`, JSON.stringify({ i, pad: "x".repeat(600000) })]));
  const depletion = jump(f, MINING, `systems${SEP}777`, { remainingQuantity: 990 });
  assert.equal(f.controller.waitDirect(depletion.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  const log = ordOf(db);
  const lastTrainAt = Math.max(...log.map((r, i) => (r.t === MINING && r.k.startsWith(`systems${SEP}`) && r.k !== `systems${SEP}777` ? i : -1)));
  const depAt = at(log, MINING, `systems${SEP}777`);
  assert.ok(depAt > lastTrainAt, "the depletion committed after every train row (same-table guard; guard-off mutant: it jumps between chunks)");
  assert.equal(s.smallJumps, 0, "the same-table guard refused the jump");
});

// Opus FINAL 77b C-1 (test-tmp/fin77b/zzFin77bProbe.test.js FIN-P1): the W2 ahead-loop may pass queued NPC_TABLE batches only
// - never a plain batch of another table. Row RED on mutant F1 (`if (small) continue;`): the fence jumps the plain batch.
test("FIN-P1 (FINAL C-1): a jumpable fence never passes a queued PLAIN batch of another table during an npc train", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  f.controller.submitDirect(f.dbPath, PLAIN, one("warm:plain"));
  const old = Array.from({ length: 6 }, (_, i) => job(i, "o", i));
  old.push(manifest("old"));
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec(`CREATE TRIGGER log_plain_ins AFTER INSERT ON "${PLAIN}" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('${PLAIN}', 'ins', new.key); END`);
  db.exec("DELETE FROM ordlog");
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 6 }, (_, i) => job(i, "x".repeat(300000), i + 100)).concat([manifest("final")]));
  const plain = f.controller.submitDirect(f.dbPath, PLAIN, one("char:1"));
  const fence = jump(f, CARGO, "player:7000001:7000002", { status: "pending" });
  assert.equal(f.controller.waitDirect(fence.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(plain.seq, 60000).durable, true);
  const log = ordOf(db);
  const pAt = at(log, PLAIN, "char:1"), fAt = at(log, CARGO, "player:7000001:7000002");
  assert.ok(pAt >= 0 && fAt > pAt, `the fence stayed behind the queued plain batch (plain ${pAt}, fence ${fAt})`);
  assert.equal((await settle(f)).smallJumps, 0);
});
