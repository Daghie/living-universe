"use strict";

// X2 (port 261126.2; W6 design sec 18 + R33 21:19 / 21:30 conditions): the world persistence worker applies a big mining / dungeon batch as
// several short chunk transactions, yields at each boundary, lets ONE waited batch of {livingCorporationStock, incursionLifecycle} commit
// there, acknowledges once after the last chunk. Real worker thread on a scratch WAL file. Slow chunks: a trigger on the scratch table
// runs a recursive-CTE busy loop calibrated to CHUNK_MS per row (the mining rows here are ~600 KB, so one row = one chunk).
// RED on c81f63c5f (no chunking): rows a, b, e (counts), f-ack, jump rows. Mutants are run against edited copies by the reviewer / builder
// (no yield, early ack, split row): see the builder's report.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const CHUNK_MS = 150;
const SEP = "\u001f";
const MINING = "miningRuntimeState";
const DUNGEON = "dungeonRuntimeState";
const LCS = "livingCorporationStock";

function calibrate() {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const ms = run(2000000);
  db.close();
  return Math.round(2000000 * CHUNK_MS / ms);
}
let LOOP;
test.before(() => { LOOP = calibrate(); });

function scratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-x2-"));
  const dbPath = path.join(root, "x2.sqlite");
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  const readers = [];
  let down = false;
  t.after(async () => {
    for (const r of readers) { try { r.close(); } catch (e) { /* closed */ } }
    if (!down) { down = true; await controller.shutdown(); }
    sqliteStore.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  return { controller, dbPath, open };
}

const sysRow = (i, pad = 600000, extra = {}) => [`systems${SEP}${i}`, JSON.stringify({ i, ore: 100, pad: "x".repeat(pad), ...extra })];
const miningRows = (prefix, n, pad) => Array.from({ length: n }, (_, i) => sysRow(`${prefix}${i}`, pad));

// creates the tables, ordlog + logging triggers and (optionally) the slow trigger on MINING
async function arm(f, { slow = true } = {}) {
  for (const table of [MINING, DUNGEON, LCS, "items", "incursionLifecycle"]) f.controller.submitDirect(f.dbPath, table, [[`warm${SEP}0`, "{}"]], []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const db = f.open();
  db.exec("CREATE TABLE ordlog (n INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, k TEXT)");
  for (const table of [MINING, DUNGEON, LCS, "items", "incursionLifecycle"]) {
    db.exec(`CREATE TRIGGER log_${table} AFTER INSERT ON "${table}" BEGIN INSERT INTO ordlog (t, k) VALUES ('${table}', new.key); END`);
  }
  if (slow) {
    db.exec(`CREATE TRIGGER slow_${MINING} AFTER INSERT ON "${MINING}" BEGIN
      SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
  }
  return db;
}
const ordOf = db => db.prepare("SELECT t, k FROM ordlog ORDER BY n").all();
const stats = f => f.controller.getDirectStats();
async function settle(f, ms = 200) { await delay(ms); return stats(f); }

test("X2-a: a 20-system mining batch (~600 KB rows) is applied as >= 20 transactions, each <= the 256 KB / 8-row caps (93 P2), ONE ack after the last", async t => {
  const f = scratch(t);
  const db = await arm(f);
  const acked = [];
  f.controller.onDirectAcknowledged(op => acked.push(op.operationId));
  const op = f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 20), []);
  // progress as an independent reader sees it: committed in steps of one whole row, never all at once
  const seen = new Set();
  const count = () => db.prepare(`SELECT count(*) AS n FROM "${MINING}" WHERE key LIKE ?`).get(`systems${SEP}a%`).n;
  const startedAt = performance.now();
  while (performance.now() - startedAt < 20000) {
    const n = count(); seen.add(n);
    if (n === 20) break;
    await delay(20);
  }
  assert.equal(f.controller.waitDirect(op.seq, 20000).durable, true);
  const s = await settle(f);
  assert.ok(s.chunks >= 20, `chunks=${s.chunks}`);
  assert.equal(s.chunkedBatches, 1);
  assert.ok(s.maxChunkMs > 0 && s.maxChunkMs < 20 * CHUNK_MS, `maxChunkMs=${s.maxChunkMs}: one chunk, not the batch`);
  const steps = [...seen].sort((a, b) => a - b);
  assert.ok(steps.length >= 5, `the reader saw ${steps.length} distinct committed counts: ${steps.join(",")} (RED on one transaction: 0 then 20)`);
  assert.equal(acked.filter(seq => seq === op.seq).length, 1, "acknowledged exactly once");
  // each chunk <= 256 KB / 8 rows (93 P2): the 600 KB rows cannot pair, so every commit added exactly one row
  for (let i = 1; i < steps.length; i += 1) assert.ok(steps[i] - steps[i - 1] <= 1 || steps[i - 1] === 0 && steps[i] <= 1, `commit step ${steps[i - 1]} -> ${steps[i]}`);
});

test("X2-a2: small rows pack up to 8 rows / 256 KB per chunk (93 P2); a batch under the budget is exactly one chunk (today's path)", async t => {
  const f = scratch(t);
  await arm(f, { slow: false });
  const one = f.controller.submitDirect(f.dbPath, MINING, miningRows("s", 8, 100), []);
  assert.equal(f.controller.waitDirect(one.seq, 20000).durable, true);
  let s = await settle(f);
  assert.equal(s.chunkedBatches, 0, "8 small rows = one chunk = unchanged path");
  const big = f.controller.submitDirect(f.dbPath, MINING, miningRows("t", 100, 100), []);
  assert.equal(f.controller.waitDirect(big.seq, 20000).durable, true);
  s = await settle(f);
  assert.equal(s.chunkedBatches, 1);
  assert.equal(s.chunks, 13, "100 rows / 8 per chunk = 13 chunks (RED on the old 32-row cap: 4)");
});

test("X2-b: a waited livingCorporationStock batch queued behind the mining batch commits at the next chunk boundary, not after the whole batch", async t => {
  const f = scratch(t);
  const db = await arm(f);
  const mining = f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 20), []);
  const lcs = f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}1`, JSON.stringify({ v: 1 })], [`factionBalancesByID${SEP}2`, JSON.stringify({ v: 2 })]], []);
  const t0 = performance.now();
  assert.equal(f.controller.waitDirect(lcs.seq, 30000).durable, true);
  const waitedMs = performance.now() - t0;
  assert.ok(waitedMs < 6 * CHUNK_MS + 500, `waited ${waitedMs.toFixed(0)} ms: one chunk (${CHUNK_MS} ms) + its own apply, not the whole 20-chunk batch (~${20 * CHUNK_MS} ms)`);
  assert.equal(f.controller.waitDirect(mining.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.jumpedBatches, 1, `counters: ${JSON.stringify(s)}`);
  const log = ordOf(db);
  const lcsAt = log.findIndex(r => r.t === LCS);
  const lastMining = log.map(r => r.t).lastIndexOf(MINING);
  assert.ok(lcsAt > 0 && lcsAt < lastMining, `the lCS rows landed between mining chunks (at ${lcsAt} of ${lastMining})`);
  assert.equal(log.filter(r => r.t === MINING).length, 20, "no mining row lost");
});

test("X2-b2: an ITEMS waiter never jumps (jump set is {livingCorporationStock, incursionLifecycle}): it waits the whole mining batch, order kept", async t => {
  const f = scratch(t);
  const db = await arm(f);
  const mining = f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 12), []);
  const items = f.controller.submitDirect(f.dbPath, "items", [[`g${SEP}1`, "{}"]], []);
  const t0 = performance.now();
  assert.equal(f.controller.waitDirect(items.seq, 30000).durable, true);
  const waitedMs = performance.now() - t0;
  void waitedMs;       // order (below) + jumpedBatches 0 prove it; a duration threshold is load-sensitive
  void mining;
  const log = ordOf(db);
  assert.equal(log.at(-1).t, "items", "the grant committed after every mining row");
  const s = await settle(f);
  assert.equal(s.jumpedBatches, 0);
  assert.deepEqual(require("../src/gameStore/persistenceWorker")._testing.DIRECT_JUMP_TABLES, [LCS, "incursionLifecycle"], "pin: the jump set");
});

for (const ahead of ["items", "npcRuntimeState", "livingEconomyState"]) {
  test(`X2-b3 / A2: a jumped batch passes ONLY chunked mining / dungeon batches: a ${ahead} batch queued ahead of the lCS waiter is never passed (order kept)`, async t => {
    const f = scratch(t);
    const db = await arm(f);
    if (ahead !== "items") {
      f.controller.submitDirect(f.dbPath, ahead, [[`warm${SEP}0`, "{}"]], []);
      assert.equal(f.controller.drain(10000).timedOut, false);
      db.exec(`CREATE TRIGGER log_${ahead} AFTER INSERT ON "${ahead}" BEGIN INSERT INTO ordlog (t, k) VALUES ('${ahead}', new.key); END`);
    }
    f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 12), []);
    f.controller.submitDirect(f.dbPath, ahead, [[`g${SEP}1`, "{}"]], []);        // ahead of the lCS waiter
    const lcs = f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}1`, "{}"]], []);
    const t0 = performance.now();
    assert.equal(f.controller.waitDirect(lcs.seq, 30000).durable, true);
    void t0;       // proof = order in ordlog + jumpedBatches 0 (a duration threshold is load-sensitive)
    const log = ordOf(db).map(r => r.t);
    assert.ok(log.indexOf(LCS) > log.lastIndexOf(MINING) && log.indexOf(LCS) > log.indexOf(ahead), log.join(","));
    assert.equal((await settle(f)).jumpedBatches, 0);
  });
}

test("X2-b4 / A2: chunked mining / dungeon batches ahead of the waiter ARE passed (several queued), and the jumped waiter still goes ahead of the later batches only", async t => {
  const f = scratch(t);
  const db = await arm(f);
  const mining = f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 10), []);
  const dungeon = f.controller.submitDirect(f.dbPath, DUNGEON, [["nextInstanceSequence", "9"], ...Array.from({ length: 4 }, (_, i) => [`instancesByID${SEP}${i}`, JSON.stringify({ i, pad: "z".repeat(300000) })])], []);
  const lcs = f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}1`, "{}"]], []);
  const t0 = performance.now();
  assert.equal(f.controller.waitDirect(lcs.seq, 30000).durable, true);
  assert.ok(performance.now() - t0 < 6 * CHUNK_MS + 500, "passed the mining batch AND the queued dungeon batch");
  assert.equal(f.controller.waitDirect(dungeon.seq, 30000).durable, true);
  assert.equal(f.controller.waitDirect(mining.seq, 30000).durable, true);
  const log = ordOf(db).map(r => r.t);
  assert.ok(log.indexOf(LCS) < log.lastIndexOf(MINING), log.join(","));
  assert.equal((await settle(f)).jumpedBatches, 1);
});

test("X2-A1 (R34 21:33): incursionSiteRuntime createInstance(durable:true) THEN bindSiteInstance: the dungeon durable ack moves only after the LAST chunk, so the bind can never land before the instance is durable", async t => {
  // source order pin (incursionSiteRuntime.js ensureInstance): the durable create, then the bind
  const text = fs.readFileSync(path.join(__dirname, "../src/services/incursion/incursionSiteRuntime.js"), "utf8");
  const created = text.indexOf("dungeon.createInstance({"), durable = text.indexOf("durable: true", created), bound = text.indexOf("lifecycle.bindSiteInstance(", created);
  assert.ok(created > 0 && durable > created && bound > durable, "createInstance durable:true precedes bindSiteInstance");
  const f = scratch(t);
  const db = await arm(f);
  const instances = Array.from({ length: 6 }, (_, i) => [`instancesByID${SEP}${i}`, JSON.stringify({ instanceID: i, pad: "z".repeat(600000) })]);
  const op = f.controller.submitDirect(f.dbPath, DUNGEON, [["nextInstanceSequence", "6"], ...instances, ["universeReconcileMeta", "{\"at\":1}"]], []);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);          // the durable:true fence
  const n = db.prepare(`SELECT count(*) AS n FROM "${DUNGEON}" WHERE key LIKE 'instancesByID%'`).get().n;
  assert.equal(n, 6, "the moment the durable ack returned, EVERY instance row was committed (RED on an early ack)");
  assert.ok(db.prepare(`SELECT 1 FROM "${DUNGEON}" WHERE key = 'universeReconcileMeta'`).get(), "and the reconcile meta");
  const bind = f.controller.submitDirect(f.dbPath, "incursionLifecycle", [[`tales${SEP}1`, "{}"]], []);
  assert.equal(f.controller.waitDirect(bind.seq, 30000).durable, true);
  const log = ordOf(db).map(r => r.t);
  assert.ok(log.indexOf("incursionLifecycle") > log.lastIndexOf(DUNGEON), "the bind row committed after every instance row");
  assert.ok((await settle(f)).chunks >= 6);
});

test("X2-c: same-table order: the second mining batch never starts before the first one's last chunk", async t => {
  const f = scratch(t);
  const db = await arm(f);
  f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 8), []);
  const second = f.controller.submitDirect(f.dbPath, MINING, miningRows("b", 8), []);
  assert.equal(f.controller.waitDirect(second.seq, 30000).durable, true);
  const keys = ordOf(db).filter(r => r.t === MINING).map(r => r.k.split(SEP)[1][0]);
  assert.equal(keys.length, 16);
  assert.equal(keys.lastIndexOf("a") < keys.indexOf("b"), true, keys.join(""));
});

test("X2-d: cargo debit (mining fence) then items grant: the grant never commits before the debit's rows", async t => {
  const f = scratch(t);
  const db = await arm(f, { slow: false });
  const debit = f.controller.submitDirect(f.dbPath, MINING, miningRows("d", 40, 20000), []);
  assert.equal(f.controller.waitDirect(debit.seq, 30000).durable, true);              // the fence (commitCargoDepletion flushTableSync)
  const grant = f.controller.submitDirect(f.dbPath, "items", [[`g${SEP}1`, "{}"]], []);
  assert.equal(f.controller.waitDirect(grant.seq, 30000).durable, true);
  const log = ordOf(db).map(r => r.t);
  assert.ok(log.indexOf("items") > log.lastIndexOf(MINING), "the grant followed every debit row");
  const s = await settle(f);
  assert.ok(s.chunkedBatches >= 1 && s.chunks >= 2, JSON.stringify(s));
});

test("X2-g: EVEJS_DIRECT_CHUNK_TABLES='' = the old worker: one transaction, no chunk counters, a waiter waits the whole batch", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_TABLES: "" });
  const db = await arm(f);
  const mining = f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 8), []);
  const lcs = f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}1`, "{}"]], []);
  const t0 = performance.now();
  assert.equal(f.controller.waitDirect(lcs.seq, 30000).durable, true);
  void t0;       // proof = ordlog order (lCS last) + 0 chunk counters
  const s = await settle(f);
  assert.deepEqual([s.chunkedBatches, s.chunks, s.jumpedBatches], [0, 0, 0]);
  assert.equal(ordOf(db).at(-1).t, LCS);
  void mining;
});

test("X2-f: a failure in chunk k: lane held (as today), earlier chunks stay, the batch is never acknowledged; re-sent after the reset the final state is whole", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_TABLES: MINING });
  const db = await arm(f, { slow: false });
  const acked = [], failed = [];
  f.controller.onDirectAcknowledged(op => acked.push(op.operationId));
  f.controller.onDirectFailed(op => failed.push(op.operationId));
  db.exec(`CREATE TRIGGER boom BEFORE INSERT ON "${MINING}" WHEN new.key = 'systems${SEP}a5' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  const rows = miningRows("a", 8, 300000);
  const op = f.controller.submitDirect(f.dbPath, MINING, rows, []);
  const result = f.controller.waitDirect(op.seq, 20000);
  assert.equal(result.durable, false, "the waiter sees the failure");
  await delay(200);
  assert.deepEqual(failed, [op.seq], "the failure callback fired for the batch");
  assert.equal(acked.includes(op.seq), false, "no acknowledgment for a batch that did not finish");
  const have = db.prepare(`SELECT count(*) AS n FROM "${MINING}" WHERE key LIKE ?`).get(`systems${SEP}a%`).n;
  assert.ok(have > 0 && have < 8, `chunks before the failing one stay committed (${have} rows)`);
  assert.ok(stats(f).failed >= 1);
  // the main thread re-sends the failed rows once the lane is reset (whole batch, idempotent)
  db.exec("DROP TRIGGER boom");
  const again = f.controller.submitDirect(f.dbPath, MINING, rows, []);
  assert.equal(f.controller.waitDirect(again.seq, 20000).durable, true);
  const final = db.prepare(`SELECT key, json FROM "${MINING}" WHERE key LIKE ? ORDER BY key`).all(`systems${SEP}a%`);
  assert.equal(final.length, 8);
  for (const [i, row] of final.entries()) assert.equal(JSON.parse(row.json).i, `a${i}`, "every row whole");
});

test("X2-h: dungeon plan order: the counter first, instance rows, universeReconcileMeta in the LAST chunk (reader sees counter before any instance, meta after all)", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_ROWS: 4 });
  const db = await arm(f, { slow: false });
  const instances = Array.from({ length: 12 }, (_, i) => [`instancesByID${SEP}${100 + i}`, JSON.stringify({ instanceID: 100 + i })]);
  const rows = [["universeReconcileMeta", JSON.stringify({ at: 1 })], ...instances, ["nextInstanceSequence", JSON.stringify(200)], ["version", "1"]];
  const op = f.controller.submitDirect(f.dbPath, DUNGEON, rows, []);
  assert.equal(f.controller.waitDirect(op.seq, 20000).durable, true);
  const log = ordOf(db).filter(r => r.t === DUNGEON).map(r => r.k);
  assert.equal(log[0], "nextInstanceSequence", `counter first: ${log.join("|")}`);
  assert.equal(log.at(-1), "universeReconcileMeta", "reconcile meta last");
  assert.equal(log.length, 15);
  assert.ok((await settle(f)).chunks >= 4);
});

// ── source pins (R33 C) ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("X2-pin-1 (C): typed mining has rowSubsplit OFF and no manifest row; no split-storage table is a chunk table", () => {
  const read = rel => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  const sqlite = read("src/gameStore/sqliteStore.js");
  assert.match(sqlite, /for \(const table of Object\.keys\(rowSubsplit\.SPLITS\)\) rowSubsplit\.setTableDisabled\(table, sharedSchema && TYPED_TABLES\.has\(table\)\)/);
  assert.match(sqlite, /miningRuntimeState: \["systems"\]/, "one row per system");
  const rowSubsplit = require("../src/gameStore/rowSubsplit");
  rowSubsplit.setTableDisabled(MINING, true);
  assert.equal(rowSubsplit.isTableDisabled(MINING), true);
  rowSubsplit.resetDisabledTables();
  const { _testing } = require("../src/gameStore/persistenceWorker");
  assert.deepEqual([..._testing.DEFAULT_CHUNK_TABLES].sort(), [DUNGEON, MINING]);
  // split-storage (manifest) tables, by the tableName each createSplitStorage user passes
  const splitTables = new Set(["npcRuntimeState", "livingEconomyState", "livingEconomyRuntimeState"]);
  for (const table of _testing.DEFAULT_CHUNK_TABLES) assert.equal(splitTables.has(table), false, table);
  for (const rel of ["src/space/npc/ambientTraffic/livingUniverseStorage.js", "src/space/npc/ambientTraffic/ambientTrafficStorage.js"]) {
    assert.doesNotMatch(read(rel), /miningRuntimeState|dungeonRuntimeState/, `${rel} must not be a chunk table's split storage`);
  }
});

test("X2-pin-2 (A, grep pin of the jump-set premises, not a proof): incursionLifecycle* names no dungeon instance state; dungeon / mining services name no stock ledger", () => {
  for (const file of ["incursionLifecycleStore.js", "incursionFocusRuntime.js", "incursionLifecycleScheduler.js"]) {
    const text = fs.readFileSync(path.join(__dirname, "../src/services/incursion", file), "utf8");
    assert.doesNotMatch(text, /dungeonRuntime|dungeonUniverse|instancesByID|dungeonRuntimeState/, file);
  }
  for (const file of ["services/dungeon", "services/mining"]) {
    for (const entry of fs.readdirSync(path.join(__dirname, "../src", file))) {
      if (!entry.endsWith(".js")) continue;
      const text = fs.readFileSync(path.join(__dirname, "../src", file, entry), "utf8");
      assert.doesNotMatch(text, /getCorporationStockLedger|livingCorporationStock|factionResources/, `${file}/${entry} feeds no stock ledger`);
    }
  }
});

test("X2-pin-3: the chunk plan is only in the world role: a helper (scheduler / wallet) role chunks nothing", async t => {
  const f = scratch(t, { EVEJS_GAMESTORE_OWNER_ROLE: "wallet" });
  await arm(f, { slow: false });
  const op = f.controller.submitDirect(f.dbPath, MINING, miningRows("a", 100, 100), []);
  assert.equal(f.controller.waitDirect(op.seq, 20000).durable, true);
  assert.equal((await settle(f)).chunkedBatches, 0);
});
