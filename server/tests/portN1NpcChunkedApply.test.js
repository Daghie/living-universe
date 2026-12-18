"use strict";

// R1 n1 (R37 02:31 T1/T2; DESIGN-n1 sec 7-14): npcRuntimeState chunked apply. A real persistence worker on a scratch WAL file.
// The worker classifies EVERY row of an npcRuntimeState batch: adds / deletes / non-allowlisted classes / referrers of an
// added id go to ONE final transaction (after the chunks), an existing-key upsert of an allowlisted economy class is chunked
// (whole rows, <= CHUNK_MAX_BYTES, yielded + writer lock released between chunks), the batch is acknowledged ONCE after the
// final txn. Rows: progress as an independent reader sees it; F-A (40 update-only + 600 deletes + 20 adds -> many chunks + one
// final txn, manifest LAST); F-C/T1 (a row naming an added string or NUMBER id sits in the final txn); D3/D8 (nothing jumps
// past an npc train, an npc batch ahead blocks a jump); D4 (a foreign connection takes the write lock mid-train); D5 (close
// during a train commits it whole); the rollback env '' is one transaction and byte-identical.
// RED on r94 4503bab00: no npc chunking exists there (one transaction, no npc counters, no per-row classification).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const CHUNK_MS = 120;
const SEP = "\u001f";
const NPC = "npcRuntimeState";
const MINING = "miningRuntimeState";
const LCS = "livingCorporationStock";
const MANIFEST = "livingEconomyStorageV2";

function calibrate(targetMs) {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const ms = run(2000000);
  db.close();
  return Math.round(2000000 * targetMs / ms);
}
let LOOP, LOOP_SLOW;
// LOOP_SLOW: the final-txn trigger must keep that transaction ABOVE the 250 ms slow-record threshold with margin
// (a 400 ms calibration landed at 242 ms under the gate's load and the record was dropped - R1-h flake on 4720828aa).
test.before(() => { LOOP = calibrate(CHUNK_MS); LOOP_SLOW = calibrate(1000); });

function scratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-n1-"));
  const dbPath = path.join(root, "n1.sqlite");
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

const job = (i, pad = 300000, extra = {}) => [`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, indicator: i, pad: "x".repeat(pad), ...extra })];
const dep = (i, pad = 8) => [`livingEconomyDepositsV2${SEP}d${i}`, JSON.stringify({ depositID: `d${i}`, pad: "d".repeat(pad) })];
const manifest = (extra = {}) => [MANIFEST, JSON.stringify({ status: "complete", jobsCount: 20, ...extra })];

// creates npcRuntimeState (plain table on this scratch store), the ordlog + its insert/delete triggers, and an optional
// slow trigger that burns CHUNK_MS per inserted row so a chunk's cost is visible to a reader / a foreign writer.
async function arm(f, { slow = false } = {}) {
  f.controller.submitDirect(f.dbPath, NPC, [[`livingUniverseFlightsV2${SEP}f0`, JSON.stringify({ flightID: 0 })]]);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const db = f.open();
  db.exec("CREATE TABLE ordlog (n INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, op TEXT, k TEXT)");
  db.exec(`CREATE TRIGGER log_${NPC}_ins AFTER INSERT ON "${NPC}" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('${NPC}', 'ins', new.key); END`);
  db.exec(`CREATE TRIGGER log_${NPC}_upd AFTER UPDATE ON "${NPC}" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('${NPC}', 'upd', new.key); END`);
  db.exec(`CREATE TRIGGER log_${NPC}_del AFTER DELETE ON "${NPC}" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('${NPC}', 'del', old.key); END`);
  if (slow) {
    // an update-only npc train changes EXISTING rows, so the burn must sit on both INSERT and UPDATE
    for (const event of ["INSERT", "UPDATE"]) {
      db.exec(`CREATE TRIGGER slow_${NPC}_${event.toLowerCase()} AFTER ${event} ON "${NPC}" WHEN new.key LIKE 'livingEconomyJobsV2${SEP}%' BEGIN
        SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
    }
  }
  return db;
}
const ordOf = db => db.prepare("SELECT t, op, k FROM ordlog ORDER BY n").all();
function records(database) {
  const directory = `${database}.diagnostics`;
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.includes(".jsonl"))
    .flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").trim().split("\n")
      .filter(Boolean).map(line => { try { return JSON.parse(line); } catch (_) { return null; } }))
    .filter(Boolean);
}
const stats = f => f.controller.getDirectStats();
async function settle(f, ms = 250) { await delay(ms); return stats(f); }
const rowsOf = (db, like) => Object.fromEntries(db.prepare(`SELECT key, json FROM "${NPC}" WHERE key LIKE ?`).all(like).map(r => [r.key, r.json]));

test("R1-a: a 20-row npc job batch (3 rows / 900 KB per chunk) commits in several transactions, one ack, the reader sees steps", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 900000 });
  const db = await arm(f, { slow: true });
  const acked = [];
  f.controller.onDirectAcknowledged(op => acked.push(op.operationId));
  const oldJobs = Array.from({ length: 20 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]);
  f.controller.submitDirect(f.dbPath, NPC, oldJobs);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 20 }, (_, i) => job(i)));
  // the train rewrites existing rows: progress = rows that now carry the new "indicator" field
  const seen = new Set();
  const count = () => db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key LIKE ? AND json LIKE ?`).get(`livingEconomyJobsV2${SEP}%`, '%"indicator":%').n;
  const startedAt = performance.now();
  while (performance.now() - startedAt < 30000) {
    seen.add(count());
    if (count() === 20) break;
    await delay(20);
  }
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(acked.filter(seq => seq === op.seq).length, 1, "one acknowledgment, after the last chunk");
  assert.ok(s.npcBatches >= 1 && s.npcChunkTxns >= 5, `npc counters: ${JSON.stringify(s)}`);
  assert.ok(s.maxChunkMs > 0 && s.maxChunkMs < 20 * CHUNK_MS * 3, `maxChunkMs=${s.maxChunkMs}: one chunk, not the batch`);
  const steps = [...seen].sort((a, b) => a - b);
  assert.ok(steps.length >= 3, `the reader saw ${steps.length} distinct committed counts: ${steps.join(",")} (RED on one transaction: 0 then 20)`);
  assert.equal(count(), 20);
});

test("R1-b (F-A/D2): 40 update-only jobs + 600 deletes + 20 adds -> many chunks, ONE final txn: deletes, then the adds, then the manifest LAST", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f);
  // the 600 rows to delete and the existing jobs are laid down by an acknowledged batch (all adds -> one plain txn)
  const old = [];
  for (let i = 0; i < 40; i += 1) old.push([`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, indicator: i, pad: "o" })]);
  for (let i = 0; i < 600; i += 1) old.push(dep(i));
  old.push(manifest());
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  const rows = Array.from({ length: 40 }, (_, i) => job(i, 100000));
  for (let i = 0; i < 20; i += 1) rows.push(dep(1000 + i));
  rows.push(manifest({ jobsCount: 40 }));
  const deletes = Array.from({ length: 600 }, (_, i) => `livingEconomyDepositsV2${SEP}d${i}`);
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, deletes);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.ok(s.npcChunkTxns >= 10, `chunk transactions: ${s.npcChunkTxns} (RED on r94: 0 / one txn)`);
  assert.equal(s.npcAdds, 20, "the 20 deposits are adds (they did not exist)");
  assert.equal(s.npcFinalRows, 20 + 1 + 600, `final txn rows (20 adds + manifest + 600 deletes): ${s.npcFinalRows}`);
  const log = ordOf(db);
  // the manifest is the LAST statement of the final transaction: deletes first, then the adds, then the manifest
  assert.deepEqual([log.at(-1).t, log.at(-1).k], [NPC, MANIFEST], "manifest LAST (D2)");
  const tail = log.slice(-21, -1);
  assert.ok(tail.every(r => r.op === "ins" && r.k.startsWith(`livingEconomyDepositsV2${SEP}d1`)), `the 20 adds just before the manifest: ${JSON.stringify(tail.slice(0, 2))}`);
  assert.equal(log.at(-1).op, "upd", "the manifest row already existed: its restate is an UPDATE");
  const beforeAdds = log.slice(-(21 + 600), -21);
  assert.equal(beforeAdds.filter(r => r.op === "del").length, 600, "the 600 deletes run before the adds/manifest");
  const jobInserts = log.filter(r => r.op !== "del" && r.k.startsWith(`livingEconomyJobsV2${SEP}`));
  assert.equal(jobInserts.length, 40, "every job row restated once");
  assert.ok(log.indexOf(jobInserts.at(-1)) < log.findIndex(r => r.op === "del"), "every job chunk committed before the final txn's deletes");
  // final state: everything deleted is gone, adds present, jobs new
  const after = rowsOf(db, `livingEconomyDepositsV2${SEP}d%`);
  for (let i = 0; i < 600; i += 1) assert.equal(after[`livingEconomyDepositsV2${SEP}d${i}`], undefined, `d${i} deleted`);
  for (let i = 0; i < 20; i += 1) assert.ok(after[`livingEconomyDepositsV2${SEP}d${1000 + i}`], `d${1000 + i} added`);
  assert.equal(JSON.parse(rowsOf(db, `livingEconomyJobsV2${SEP}j0`)[`livingEconomyJobsV2${SEP}j0`]).pad.length, 100000);
});

test("R1-c (F-C/T1): a job naming an added STRING id and one naming an added NUMERIC id sit in the final txn; an unnamed job is chunked", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f);
  const old = [];
  for (let i = 0; i < 6; i += 1) old.push([`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, pad: "o" })]);
  old.push(manifest());
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("DELETE FROM ordlog");
  // j1 names a deposit added here (string), j2 names a NUMERIC actor id added here, j3 names nothing added
  const rows = [
    job(0, 150000), job(1, 150000, { depositID: "dNew" }), job(2, 150000, { actorID: 778899 }),
    job(3, 150000), job(4, 150000), job(5, 150000),
    [`livingEconomyDepositsV2${SEP}dNew`, JSON.stringify({ depositID: "dNew" })],
    [`livingUniverseActorsV2${SEP}778899`, JSON.stringify({ actorID: 778899, flightID: 4 })],
  ];
  const op = f.controller.submitDirect(f.dbPath, NPC, rows);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcFCmoved, 2, `two rows moved to FINAL by the added-id scan (RED with a quoted-only matcher: 1): ${JSON.stringify(s)}`);
  const log = ordOf(db);
  const ins = key => log.findIndex(r => r.op !== "del" && r.k === key);
  const addDeposit = ins(`livingEconomyDepositsV2${SEP}dNew`);
  const lastChunk = Math.max(...["j0", "j3", "j4", "j5"].map(i => ins(`livingEconomyJobsV2${SEP}${i}`)));
  assert.ok(ins(`livingEconomyJobsV2${SEP}j1`) > lastChunk, "the string-referrer job is in the FINAL txn (after every chunk)");
  assert.ok(ins(`livingEconomyJobsV2${SEP}j2`) > lastChunk, "the numeric-referrer job is in the FINAL txn (after every chunk)");
  assert.ok(ins(`livingEconomyJobsV2${SEP}j3`) < addDeposit, "an unnamed job was chunked (before the final txn's add)");
  assert.ok(addDeposit > lastChunk, "the add is in the final txn too");
  assert.equal(JSON.parse(rowsOf(db, `livingEconomyJobsV2${SEP}j2`)[`livingEconomyJobsV2${SEP}j2`]).actorID, 778899);
});

test("R1-d (D3): a waited lCS batch behind an npc train commits AFTER the train's final txn; it never jumps", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 12 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]);
  old.push(manifest());
  f.controller.submitDirect(f.dbPath, NPC, old);
  f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}0`, JSON.stringify({ stock: 0 })]], []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("CREATE TRIGGER log_lcs AFTER INSERT ON \"livingCorporationStock\" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('livingCorporationStock', 'ins', new.key); END");
  db.exec("DELETE FROM ordlog");
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 12 }, (_, i) => job(i)), []);
  const lcs = f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}1`, JSON.stringify({ stock: 5 })]], []);
  assert.equal(f.controller.waitDirect(lcs.seq, 30000).durable, true);
  assert.equal(f.controller.waitDirect(train.seq, 30000).durable, true);
  const s = await settle(f);
  assert.ok(s.npcChunkTxns >= 5, `the npc batch really ran as a chunk train (RED on r94: 0): ${JSON.stringify(s)}`);
  assert.equal(s.jumpedBatches, 0, "nothing jumps past an npc train");
  const log = ordOf(db);
  assert.equal(log.at(-1).op, "ins");
  assert.equal(log.at(-1).t, LCS, "the waited batch committed after every npc row (and after the final txn)");
  assert.ok(log.filter(r => r.t === NPC && r.op !== "del").length >= 12, "no npc row lost");
});

test("R1-d2 (D8): an npc batch queued ahead of a waiter blocks a jump that a mining train would otherwise allow", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: false });
  f.controller.submitDirect(f.dbPath, MINING, [[`systems${SEP}0`, JSON.stringify({ pad: "o" })]], []);
  f.controller.submitDirect(f.dbPath, NPC, [[`livingEconomyJobsV2${SEP}j0`, JSON.stringify({ jobID: "j0" })], manifest()]);
  // the log triggers below need both tables to exist: create livingCorporationStock with a warm row first
  f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}0`, JSON.stringify({ stock: 0 })]], []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  db.exec("CREATE TRIGGER log_mining AFTER INSERT ON \"miningRuntimeState\" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('miningRuntimeState', 'ins', new.key); END");
  db.exec("CREATE TRIGGER log_lcs AFTER INSERT ON \"livingCorporationStock\" BEGIN INSERT INTO ordlog (t, op, k) VALUES ('livingCorporationStock', 'ins', new.key); END");
  const slow = `CREATE TRIGGER slow_mining AFTER INSERT ON "miningRuntimeState" BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`;
  db.exec(slow);
  const mining = Array.from({ length: 10 }, (_, i) => [`systems${SEP}${i}`, JSON.stringify({ i, pad: "x".repeat(600000) })]);
  f.controller.submitDirect(f.dbPath, MINING, mining, []);
  const npc = f.controller.submitDirect(f.dbPath, NPC, [[job(0)[0], JSON.stringify({ jobID: "j0", pad: "n" })], [job(1)[0], JSON.stringify({ jobID: "j1", pad: "n" })]]);
  const lcs = f.controller.submitDirect(f.dbPath, LCS, [[`factionBalancesByID${SEP}1`, "{}"]], []);
  assert.equal(f.controller.waitDirect(lcs.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(npc.seq, 60000).durable, true);
  assert.equal(f.controller.waitDirect(mining.seq, 60000).durable, true);
  const s = await settle(f);
  assert.ok(s.npcChunkTxns >= 1, `the npc batch ran as a chunk train (RED on r94: 0): ${JSON.stringify(s)}`);
  assert.equal(s.jumpedBatches, 0, "an npc batch queued ahead blocks the jump");
  const order = ordOf(db).map(r => r.t);
  assert.ok(order.indexOf(LCS) > order.lastIndexOf(NPC) && order.indexOf(LCS) > order.lastIndexOf(MINING), order.join(","));
});

test("R1-e (D4): a foreign connection takes the write lock inside a 24-chunk npc train (a single transaction would hold it the whole train)", async t => {
  // GAP_AFTER=0: every npc chunk arms the writer gap (production: chunks >= 500 ms), so the boundary really hands the lock over
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000, EVEJS_DIRECT_WRITER_GAP_MS: 60, EVEJS_DIRECT_WRITER_GAP_AFTER_MS: 0 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 24 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]);
  old.push(manifest());
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const train = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 24 }, (_, i) => job(i)), []);
  const foreign = new Database(f.dbPath);
  foreign.pragma("busy_timeout = 5000");
  t.after(() => { try { foreign.close(); } catch (e) { /* closed */ } });
  const waits = [];
  for (let i = 0; i < 3; i += 1) {
    const t0 = performance.now();
    foreign.exec("BEGIN IMMEDIATE");      // busy_timeout 5 s, as a wallet-like writer would
    waits.push(performance.now() - t0);
    foreign.exec("ROLLBACK");
    await delay(60);
  }
  assert.equal(f.controller.waitDirect(train.seq, 60000).durable, true);
  const s = await settle(f);
  assert.ok(s.npcChunkTxns >= 20, `chunk trains: ${JSON.stringify(s)}`);
  assert.ok(s.npcGapMs > 0 && s.npcTrainMsMax >= s.npcGapMs, `the train reports its gap total (W5): ${JSON.stringify(s)}`);
  for (const ms of waits) assert.ok(ms < 1500, `a foreign writer acquired the lock in ${ms.toFixed(0)} ms inside a ~${Math.round(s.npcChunkTxns * CHUNK_MS)} ms train (RED on one transaction: the whole train)`);
});

test("R1-f (D5): close during an npc train commits every chunk AND the final txn before the close ack", async t => {
  const f = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 320000 });
  const db = await arm(f, { slow: true });
  const old = Array.from({ length: 6 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]);
  old.push(manifest());
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  f.controller.submitDirect(f.dbPath, NPC,
    Array.from({ length: 6 }, (_, i) => job(i)).concat([[`livingEconomyDepositsV2${SEP}dClose`, JSON.stringify({ depositID: "dClose" })]]), []);
  // close arrives MID-TRAIN: before it, some chunks are committed and some are not (RED on r94: one transaction, never partial)
  let partial = 0;
  const countNew = () => db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key LIKE ? AND json LIKE ?`).get(`livingEconomyJobsV2${SEP}%`, '%"indicator":%').n;
  const trainStartedAt = performance.now();
  while (performance.now() - trainStartedAt < 8000) {
    const n = countNew();
    if (n > 0 && n < 6) { partial = n; break; }
    if (n === 6) break;
    await delay(10);
  }
  assert.ok(partial > 0, "the train committed some rows (but not all) before the close (RED on r94: one transaction)");
  await f.close();
  const check = f.open();
  assert.equal(check.pragma("integrity_check", { simple: true }), "ok");
  const rows = rowsOf(check, `livingEconomyJobsV2${SEP}%`);
  for (let i = 0; i < 6; i += 1) assert.equal(JSON.parse(rows[`livingEconomyJobsV2${SEP}j${i}`]).pad.length, 300000, `job j${i} committed`);
  assert.ok(rowsOf(check, `livingEconomyDepositsV2${SEP}dClose`)[`livingEconomyDepositsV2${SEP}dClose`], "the final txn's add committed too");
});

test("R1-g (rollback): EVEJS_DIRECT_CHUNK_NPC_CLASSES='' = ONE transaction, byte-identical rows, no npc counters", async t => {
  const batch = () => Array.from({ length: 8 }, (_, i) => job(i, 120000));
  const dump = (f) => {
    const db = f.open();
    return Object.fromEntries(db.prepare(`SELECT key, json FROM "${NPC}" ORDER BY key`).all().map(r => [r.key, r.json]));
  };
  // arm both stores with the same old rows first (one process, one sqliteStore module: strictly sequential)
  const on = scratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000 });
  const onDb = await arm(on, { slow: true });
  on.controller.submitDirect(on.dbPath, NPC, Array.from({ length: 8 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]).concat([manifest()]));
  assert.equal(on.controller.drain(10000).timedOut, false);
  // the reader sees 0 until the single transaction commits (no partial counts)
  const seen = new Set();
  const count = () => onDb.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key LIKE ? AND json LIKE ?`).get(`livingEconomyJobsV2${SEP}%`, '%"indicator":%').n;
  on.controller.submitDirect(on.dbPath, NPC, batch());
  const startedAt = performance.now();
  while (performance.now() - startedAt < 3000) { seen.add(count()); if (count() === 8) break; await delay(10); }
  assert.ok(seen.size >= 2, `the chunked run's reader saw ${[...seen].join(",")}`);
  const chunked = dump(on);
  await on.close();
  const off = scratch(t, { EVEJS_DIRECT_CHUNK_NPC_CLASSES: "", EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000 });
  const offDb = await arm(off, { slow: true });
  off.controller.submitDirect(off.dbPath, NPC, Array.from({ length: 8 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]).concat([manifest()]));
  assert.equal(off.controller.drain(10000).timedOut, false);
  const seenOff = new Set();
  const countOff = () => offDb.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key LIKE ? AND json LIKE ?`).get(`livingEconomyJobsV2${SEP}%`, '%"indicator":%').n;
  const opOff = off.controller.submitDirect(off.dbPath, NPC, batch());
  const startedOff = performance.now();
  while (performance.now() - startedOff < 3000) { seenOff.add(countOff()); if (countOff() === 8) break; await delay(5); }
  assert.equal(off.controller.waitDirect(opOff.seq, 30000).durable, true);
  const s = await settle(off);
  assert.deepEqual([s.npcBatches, s.npcChunkTxns, s.chunks, s.chunkedBatches], [0, 0, 0, 0], "no npc chunking with the allowlist empty");
  assert.deepEqual([...seenOff].sort((a, b) => a - b), [0, 8], "one transaction: the reader never sees a partial count");
  assert.deepEqual(dump(off), chunked, "the saved rows are identical to the chunked run's");
});

test("R1-h (T2): the FINAL txn's slow-txn record carries chunk count, scan ms, F-C rows and final rows/bytes (no ids)", async t => {
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1", EVEJS_DELETE_KEY_CLASSES: "1", EVEJS_DIRECT_CHUNK_MAX_BYTES: "400000" });
  const db = await arm(f);
  for (const event of ["INSERT", "UPDATE"]) {
    db.exec(`CREATE TRIGGER slow_manifest_${event.toLowerCase()} AFTER ${event} ON "${NPC}" WHEN new.key = '${MANIFEST}' BEGIN
      SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP_SLOW}) SELECT x FROM c); END`);
  }
  const old = [];
  for (let i = 0; i < 4; i += 1) old.push([job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]);
  old.push([`livingUniverseFlightsV2${SEP}flightSecretF0`, JSON.stringify({ flightID: 0 })]);
  old.push(manifest());
  f.controller.submitDirect(f.dbPath, NPC, old);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const rows = Array.from({ length: 4 }, (_, i) => job(i));
  rows.push([`livingEconomyDepositsV2${SEP}dSecretNew`, JSON.stringify({ depositID: "dSecretNew" })]);
  rows.push(manifest({ jobsCount: 4 }));
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, [`livingUniverseFlightsV2${SEP}flightSecretF0`]);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  let totals = null;
  for (let n = 0; n < 80 && !totals; n += 1) {
    totals = records(f.dbPath).find(row => row.table === NPC && Number.isFinite(row.npcBatchChunks));
    if (!totals) await delay(100);
  }
  assert.ok(totals, "the FINAL txn's slow record carries the batch totals (T2)");
  assert.equal(totals.npcBatchChunks, 4, "four update-only job chunks");
  assert.ok(Number.isFinite(totals.npcScanMs) && totals.npcScanMs >= 0);
  assert.equal(totals.rowsMovedByFC, 0, "no added id named by a chunkable row");
  assert.equal(totals.npcAdds, 1);
  assert.equal(totals.npcFinalRows, 3, "add + manifest + delete");
  assert.equal(totals.deleteGroups.livingUniverseFlightsV2, 1, "the delete runs in the FINAL txn");
  assert.ok(totals.npcFinalBytes > 0);
  // W5 30 Nov: the gap's share of the train is bounded and reported (gap = min(120 ms, chunk ms), none under 50 ms)
  assert.ok(Number.isFinite(totals.npcTrainMs) && totals.npcTrainMs >= 0, "T2 trainMs");
  assert.ok(Number.isFinite(totals.npcGapMs) && totals.npcGapMs <= totals.npcTrainMs, "T2 gapTotalMs within the train");
  assert.ok(Number.isFinite(totals.npcLookupMs) && totals.npcLookupMs >= 0, "T2 npcLookupMs (R37 R-1c)");
  assert.equal(totals.npcPlanFallbacks, 0, "T2 npcPlanFallbacks: the boot must show 0 (R37 R-1b)");
  const s = await settle(f);
  assert.ok(s.npcFinalMsMax > 0 && s.npcChunkTxns === 4, `controller counters: ${JSON.stringify(s)}`);
  const text = JSON.stringify(records(f.dbPath));
  for (const id of [`livingEconomyJobsV2${SEP}`, "dSecretNew", "flightSecretF0"]) assert.equal(text.includes(id), false, `no row id in the diag records (${id})`);
});

test("R1-pin (D6): the DEFAULT allowlist is exactly the 4 named economy classes; the wider D6 universe is code-safe (no cold/mirror half) and nothing whole is listed", () => {
  const { _testing } = require("../src/gameStore/persistenceWorker");
  assert.deepEqual([..._testing.DEFAULT_NPC_CHUNK_CLASSES].sort(),
    ["livingEconomyDepositsV2", "livingEconomyJobsV2", "livingEconomyMiningDemandsV2", "livingEconomyReplacementDemandsV2"].sort(),
    "the default is the 4 candidates the R37 X3 diag named; widening it needs a fresh ruling");
  // the sec 7 D6 universe (the enumeration pin's universe, not the default): every declared collection has no cold/mirror half
  const UNIVERSE = [
    "livingEconomyStationTradesV2", "livingEconomyJobsV2", "livingEconomyDepositsV2", "livingEconomyIndustryJobsV2",
    "livingEconomyIndustryDailyTotalsV1", "livingEconomyIndustryPilotsV2", "livingEconomyIndustryBlueprintsV2",
    "livingEconomyReplacementDemandsV2", "livingEconomyCampaignDemandsV2", "livingEconomySalvageSitesV2",
    "livingEconomySalvageJobsV2", "livingEconomyProcurementOrdersV2", "livingEconomyReprocessingRunsV2",
    "livingEconomyMiningDemandsV2", "livingEconomyT1AccessGrantsV2", "livingEconomyRefineEarmarksV2",
    "livingEconomyMiningDemandWatchV2", "livingEconomyNpcRestockLinesV1", "ambientTrafficRoutesV2",
  ];
  const safe = (spec) => !spec.coldPath && !(spec.coldFields && spec.coldFields.length) && !(spec.mirrorFields && spec.mirrorFields.length);
  assert.equal(safe({ coldPath: "/x" }), false, "bite: the predicate refuses a cold/main pair");
  assert.equal(safe({ mirrorFields: [{}] }), false, "bite: and a mirror set");
  const { COLLECTION_SPECS } = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
  for (const name of UNIVERSE) {
    if (name === "ambientTrafficRoutesV2") continue;   // its spec is declared inline in createAmbientTrafficStorage
    const spec = COLLECTION_SPECS.find(candidate => candidate.path === `/${name}`);
    assert.ok(spec, `${name} is a declared collection of the D6 universe`);
    assert.ok(safe(spec), `${name} has no cold/mirror half`);
  }
  const ambient = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/ambientTrafficStorage.js"), "utf8");
  const routes = /collectionSpecs:\s*\[\{[^}]*path:\s*"\/ambientTrafficRoutesV2"[^}]*\}/.exec(ambient);
  assert.ok(routes, "ambientTrafficRoutesV2 is a declared collection spec");
  assert.doesNotMatch(routes[0], /coldPath|coldFields|mirrorFields/);
  // P2: flights/actors/cold are NOT per-row allowlisted; they chunk as mirror CLOSURES (npcClosurePlan), which the n1
  // per-row list must not double-handle. Encounters / retirements / roamingGroups are NAMING classes (W5 30 Nov): a row
  // joins a closure unit when its payload names a batch flight (the token scan), else it stays loose in the FINAL txn -
  // also never per-row allowlisted. The classes P2 does not cover at all stay whole in FINAL.
  const closurePlan = require("../src/gameStore/npcClosurePlan");
  for (const closureClass of ["livingUniverseActorsV2", "livingUniverseFlightsV2", "livingUniverseActorsColdV1",
    "livingUniverseFlightsColdV1"]) {
    assert.equal(_testing.DEFAULT_NPC_CHUNK_CLASSES.includes(closureClass), false, `${closureClass} is closure-chunked, not per-row`);
    assert.equal(closurePlan.isClosureClass(closureClass), true, `${closureClass} is a closure class`);
  }
  for (const namingClass of ["livingUniverseEncountersV2", "livingUniverseRetirementsV2", "livingUniverseRoamingGroupsV2"]) {
    assert.equal(_testing.DEFAULT_NPC_CHUNK_CLASSES.includes(namingClass), false, `${namingClass} joins closures or stays loose, never per-row`);
    assert.equal(closurePlan.isClosureClass(namingClass), false, `${namingClass} is not a closure member class`);
    assert.equal(closurePlan.isNamingClass(namingClass), true, `${namingClass} is a naming class`);
  }
  for (const whole of ["livingUniverseOffgridKillsV2", "livingUniverseCurseSlotsV2",
    "livingUniversePirateSupplyV2", "livingUniversePirateHomeDepositsV2"]) {
    assert.equal(_testing.DEFAULT_NPC_CHUNK_CLASSES.includes(whole), false, `${whole} stays whole`);
    assert.equal(closurePlan.isClosureClass(whole), false, `${whole} is not a closure class`);
    assert.equal(closurePlan.isNamingClass(whole), false, `${whole} never joins a closure`);
  }
  // P2 default ON for the world role; '' is the in-path rollback
  const savedRole = process.env.EVEJS_GAMESTORE_OWNER_ROLE, savedClosures = process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES;
  try {
    process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
    delete process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES;
    assert.equal(_testing.npcClosuresFromEnv(), true, "closures default ON");
    process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES = "";
    assert.equal(_testing.npcClosuresFromEnv(), false, "'' rolls the closure chunking back");
    process.env.EVEJS_GAMESTORE_OWNER_ROLE = "wallet";
    delete process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES;
    assert.equal(_testing.npcClosuresFromEnv(), false, "a helper role never chunks");
  } finally {
    if (savedRole === undefined) delete process.env.EVEJS_GAMESTORE_OWNER_ROLE; else process.env.EVEJS_GAMESTORE_OWNER_ROLE = savedRole;
    if (savedClosures === undefined) delete process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES; else process.env.EVEJS_DIRECT_CHUNK_NPC_CLOSURES = savedClosures;
  }
  // and npcRuntimeState is never chunked by the X2 whole-row path, whatever EVEJS_DIRECT_CHUNK_TABLES says
  const worker = fs.readFileSync(path.join(__dirname, "../src/gameStore/persistenceWorker.worker.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(worker, /if \(CHUNK_TABLES\.size === 0 \|\| !CHUNK_TABLES\.has\(msg\.table\)\) return null;\n(\s*\/\/[^\n]*\n)*\s*if \(msg\.table === NPC_TABLE\) return null;/);
});
