"use strict";

// 93 P2 + F3 (BIGSAVE-DESIGN B/F + review F3/F7/F9; risk HIGH, save layer). Structure rows, not wall-clock gates:
//   - 93-P2-a: a 10,000-row npc commit is a chunk train of rows/8 txns (RED on an earlier dev build: 32-row caps -> ~313).
//   - 93-P2-b/c/d/e (F3): every PLAIN npc path is named and counted by route; an over-caps plain txn (nothing
//     chunkable, overCap, fallback) is counted with the new npcPlain* counters, and a within-caps one-chunk batch
//     stays quiet (RED on dev: the two silent routes report nothing).
//   - 93-P2-f (fold gating): a fold due while the direct lane is busy is deferred, and the starvation bound forces
//     one (RED on dev: no gate counters; a mutant without the bound never sets gateForced).
// Durability is pinned by the existing crash rows (portN1NpcClosureCrash: kill after every transaction -> every
// closure all-old or all-new); they run with explicit caps and are unchanged by 93.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const Database = require("better-sqlite3");

const SEP = "\u001f";
const NPC = "npcRuntimeState";
const CLASS = "livingEconomyJobsV2";     // a default npc chunk class (allowlisted)
const UNKNOWN = "livingEconomyUnknownV2"; // not allowlisted, not a closure/naming class -> FINAL only
const job = (i, pad = "x12", v = "v1") => [`${CLASS}${SEP}j${i}`, JSON.stringify({ jobID: i, v, pad })];

function scratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, EVEJS_TEST_STORE_ISOLATED: "1", ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-93p2-"));
  const dbPath = path.join(root, "p2.sqlite");
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  let down = false;
  t.after(async () => {
    if (!down) { down = true; try { await controller.shutdown(); } catch (e) { /* closed */ } }
    sqliteStore.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); t.after(() => { try { db.close(); } catch (e) { /* closed */ } }); return db; };
  return { controller, dbPath, open, sqliteStore };
}
const stats = f => f.controller.getDirectStats();
async function settle(f, ms = 300) { await delay(ms); return stats(f); }
const workerSource = () => fs.readFileSync(path.join(__dirname, "../src/gameStore/persistenceWorker.worker.js"), "utf8").replace(/\r\n/g, "\n");

test("93-P2-a: a 10,000-row npc commit -> every chunk txn <= 8 rows (1250 chunk txns), all rows durable", async t => {
  const f = scratch(t, {});
  const ROWS = 10000;
  const seed = Array.from({ length: ROWS }, (_, i) => job(i, "x12", "v0"));
  f.controller.submitDirect(f.dbPath, NPC, seed);
  assert.equal(f.controller.drain(240000).timedOut, false, "the 10k seed landed");
  const update = Array.from({ length: ROWS }, (_, i) => job(i, "x12", "v1"));
  const op = f.controller.submitDirect(f.dbPath, NPC, update);
  assert.equal(f.controller.waitDirect(op.seq, 240000).durable, true, "the 10k update train committed");
  const s = await settle(f);
  console.log(`93-P2-a 10k: npcChunkTxns=${s.npcChunkTxns} finalRows=${s.npcFinalRows} plain=${s.npcPlainBatches} overCap=${s.npcPlainOverCap}`);
  assert.equal(s.npcBatches, 1, "one npc batch was planned as a train");
  assert.equal(s.npcChunkTxns, ROWS / 8, `10,000 rows / 8 per chunk = 1250 chunk txns (RED on 32-row caps: 313): ${JSON.stringify(s)}`);
  assert.equal(s.npcFinalRows, 0, "no adds/deletes: the FINAL txn is empty");
  // the seed was 10,000 adds: over the add-scan bound, one plain txn (93-P2-d's route, pinned here too)
  assert.equal(s.npcPlainOverCap, 1, "the 10k add seed took the overCap plain route and was counted");
  const db = f.open();
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}"`).get().n, ROWS, "every row is on disk");
  assert.equal(JSON.parse(db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(`${CLASS}${SEP}j9999`).json).v, "v1");
});

test("93-P2-b (F3): a plain nothing-chunkable npc batch over the caps is counted, and the WARN exists in the worker", async t => {
  const f = scratch(t, {});
  const rows = Array.from({ length: 12 }, (_, i) => [`${UNKNOWN}${SEP}${i}`, JSON.stringify({ i, v: "v0" })]);
  f.controller.submitDirect(f.dbPath, NPC, rows);
  assert.equal(f.controller.drain(30000).timedOut, false, "the 12-row seed landed");
  const update = rows.map(([key], i) => [key, JSON.stringify({ i, v: "v1" })]);
  const op = f.controller.submitDirect(f.dbPath, NPC, update);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  // seed (12 adds) + update: both are FINAL-only batches (nothing is chunkable in an unknown class)
  assert.equal(s.npcPlainNothingChunkable, 2, `both batches took the nothing-chunkable route (RED on dev: no counter): ${JSON.stringify(s)}`);
  assert.equal(s.npcPlainOverCapBatches, 2, "12 rows > 8 per chunk: each one txn is over the cap and counted");
  assert.ok(s.npcPlainRows >= 24, `the plain txns' rows are reported: ${s.npcPlainRows}`);
  assert.equal(s.npcChunkTxns, 0, "no chunk train for this shape");
  const src = workerSource();
  assert.match(src, /npc-chunk-plan PLAIN \$\{planned\.plain\}/, "the over-caps plain route WARNs with its route name");
  assert.match(src, /function plainSizeOf\(msg\)/, "the overCap/fallback routes report the one txn's rows/bytes");
  const db = f.open();
  assert.equal(JSON.parse(db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(`${UNKNOWN}${SEP}11`).json).v, "v1");
});

test("93-P2-c (F3): a within-caps one-chunk update keeps today's plain path, counted but not over-cap", async t => {
  const f = scratch(t, {});
  const seed = Array.from({ length: 4 }, (_, i) => job(i));
  f.controller.submitDirect(f.dbPath, NPC, seed);
  assert.equal(f.controller.drain(30000).timedOut, false);
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 4 }, (_, i) => job(i, "x12", "v2")));
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcPlainOneChunk, 1, `4 rows = one chunk + empty FINAL = the plain path (RED on dev: no counter): ${JSON.stringify(s)}`);
  assert.equal(s.npcChunkTxns, 0, "no extra commit for one bounded chunk");
  assert.equal(s.npcPlainOverCapBatches, 0, "4 rows / small bytes are within the caps: nothing is warned");
  assert.equal(s.npcPlainBatches, 2, "the add seed (nothing-chunkable) + this one-chunk update are both counted");
});

test("93-P2-d (F3): a batch over the add-scan bound is counted on the overCap plain route", async t => {
  const f = scratch(t, {});
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 201 }, (_, i) => job(i)));
  assert.equal(f.controller.waitDirect(op.seq, 60000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcPlainOverCap, 1, `201 adds > the 200 add-scan bound = the overCap plain route: ${JSON.stringify(s)}`);
  assert.equal(s.npcPlainOverCapBatches, 1, "it is over the chunk caps and counted as such");
  assert.equal(s.npcChunkTxns, 0, "one transaction, no train");
});

test("93-P2-e (F3): a planner lookup error is counted on the fallback plain route", async t => {
  const f = scratch(t, { EVEJS_TEST_NPC_LOOKUP_THROW: "1" });
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 3 }, (_, i) => job(i)));
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  const s = await settle(f);
  assert.equal(s.npcPlanFallbacks, 1, "the loud fallback counter still fires");
  assert.equal(s.npcPlainFallback, 1, `and the route is counted with the others (RED on dev): ${JSON.stringify(s)}`);
  assert.equal(s.npcChunkTxns, 0);
  const db = f.open();
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}"`).get().n, 3, "the fallback still applied the batch");
});

// Slow trigger for the fold row: ~5 ms per updated row (calibrated, as portX2ChunkedApply does).
function calibrate(msPerRow) {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const ms = run(2000000);
  db.close();
  return Math.max(1, Math.round(2000000 * msPerRow / ms));
}

test("93-P2-f (fold gating, review F7): a fold due while the direct lane is busy is deferred, the starvation bound forces one", async t => {
  const LOOP = calibrate(5);
  const f = scratch(t, {
    EVEJS_WAL_TAIL_PAGES: "40",                 // ~160 KB tail: a fold is due during the train
    EVEJS_WAL_FOLD_GATE_MAX_DEFER_MS: "120",    // the starve test's short bound
    EVEJS_WAL_FOLD_GATE_MAX_PAGES: "100000",    // the page cap must not be what forces it here
    EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS: "100", // counters reach the controller's status every 100 ms
  });
  const ROWS = 300;
  const seed = Array.from({ length: ROWS }, (_, i) => job(i, "y".repeat(400), "v0"));
  f.controller.submitDirect(f.dbPath, NPC, seed);
  assert.equal(f.controller.drain(120000).timedOut, false);
  const db = f.open();
  db.exec(`CREATE TRIGGER slow_npc AFTER UPDATE ON "${NPC}" BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
  // 300 rows / 8 per chunk = 38 chunk txns, each ~8 x 5 ms: a train long enough for several folds' polls.
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: ROWS }, (_, i) => job(i, "y".repeat(400), "v1")));
  assert.equal(f.controller.waitDirect(op.seq, 120000).durable, true, "the gated train still committed");
  await settle(f, 900);
  const status = f.sqliteStore.getStorageFootprint().checkpoint;
  const c = status.counters || {};
  console.log(`93-P2-f gate: deferred=${c.gateDeferred} forced=${c.gateForced} checkpoints=${c.checkpoints} maxFoldElapsedMs=${c.maximumElapsedMs}`);
  assert.ok(status.mode === "worker", `the background checkpointer is running: ${JSON.stringify(status.mode)}`);
  assert.ok((c.gateDeferred || 0) >= 1, `a due fold was held off while the direct lane was busy (RED on dev: no gate): ${JSON.stringify(c)}`);
  assert.ok((c.gateForced || 0) >= 1, `the starvation bound folded anyway after ${120} ms (a mutant without the bound never forces): ${JSON.stringify(c)}`);
  assert.ok((c.checkpoints || 0) >= 1, "the forced fold committed");
  assert.equal(stats(f).npcChunkTxns, Math.ceil(ROWS / 8), "the train chunked as usual (ceil: 300 rows = 38 chunks)");
});

// 11k-actor genesis (coord/owner: "NOT SAVING = data-loss class"): a fresh 10k-size genesis batch arrives as ALL ADDS,
// so it takes the overCap plain path (one txn; P1' would be the source-side bound and is not triggered by P0). The row
// proves the EXISTING busy-retry contract holds for that shape: a writer holding the gamestore lock past busy_timeout
// delays the batch but never fails it, the retry is counted, and the lane stays open for the next save.
// The retry half is pre-existing behaviour (green on base too); the npcPlainOverCap counter is the 93 half.
test("93-P2-g (genesis busy): an 11k-add npc genesis batch behind a 6.5 s lock holder lands through the busy retry, lane stays open", async t => {
  const f = scratch(t, {});
  f.controller.submitDirect(f.dbPath, NPC, [[`${CLASS}${SEP}warm`, JSON.stringify({ jobID: "warm" })]]);
  assert.equal(f.controller.drain(30000).timedOut, false, "the npc table exists");
  // Another PROCESS holds the write lock past the 5 s busy_timeout (the test thread blocks in waitDirect below, so an
  // in-process holder could never release it) and releases at 6.5 s (inside the 10 s total retry budget).
  const holder = spawn(process.execPath, ["-e", `
    const Database = require(${JSON.stringify(require.resolve("better-sqlite3"))});
    const db = new Database(${JSON.stringify(f.dbPath)}); db.pragma("busy_timeout = 0"); db.exec("BEGIN IMMEDIATE");
    console.log("held"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 6500);`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { if (holder.exitCode === null) holder.kill(); });
  await once(holder.stdout, "data");
  const actors = Array.from({ length: 11000 }, (_, i) => [`livingUniverseActorsV2${SEP}${500000 + i}`,
    JSON.stringify({ actorID: 500000 + i, flightID: 0, pad: "g" })]);
  const op = f.controller.submitDirect(f.dbPath, NPC, actors);
  const started = Date.now();
  assert.equal(f.controller.waitDirect(op.seq, 60000).durable, true, "the genesis batch landed through the busy retry");
  const spent = Date.now() - started;
  const s = await settle(f, 600);
  assert.equal(s.failed, 0, `no failed batch and no held lane: ${JSON.stringify(s)}`);
  assert.ok(s.busyRetries >= 1, `the retry is counted, never silent: ${JSON.stringify(s)}`);
  assert.equal(s.npcPlainOverCap, 1, "11k adds = the overCap plain route (the genesis shape)");
  assert.equal(s.npcChunkTxns, 0, "adds never chunk: one FINAL txn by design (P1' not triggered by P0)");
  const after = f.controller.submitDirect(f.dbPath, NPC, [[`livingUniverseActorsV2${SEP}500001`, JSON.stringify({ actorID: 500001, flightID: 1, pad: "u" })]]);
  assert.equal(f.controller.waitDirect(after.seq, 30000).durable, true, "a following batch still commits: the lane was never held");
  const db = f.open();
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key LIKE ?`).get(`livingUniverseActorsV2${SEP}5%`).n, 11000, "every genesis actor row is on disk");
  console.log(`93-P2-g genesis: waited ${spent} ms behind the holder, busyRetries=${s.busyRetries}`);
});

// 93 V2 (coord FINAL): the PAGE half of the starvation bound. The defer bound is out of reach (600 s), so only
// `tailFrames < GATE_MAX_PAGES` can decide; with MAX_PAGES=2 the first due poll of a raised gate folds anyway.
test("93-P2-h (V2): the starve bound's page cap forces a fold (MAX_PAGES 2, the ms bound out of reach)", async t => {
  const LOOP = calibrate(5);
  const f = scratch(t, {
    EVEJS_WAL_TAIL_PAGES: "40",                 // ~160 KB tail: a fold is due during the train
    EVEJS_WAL_FOLD_GATE_MAX_DEFER_MS: "600000", // the ms bound must not be what forces the fold here
    EVEJS_WAL_FOLD_GATE_MAX_PAGES: "2",         // the page cap is reached by the first due poll
    EVEJS_SQLITE_CHECKPOINT_COUNTERS_MS: "100", // counters reach the controller's status every 100 ms
  });
  const ROWS = 300;
  const seed = Array.from({ length: ROWS }, (_, i) => job(i, "y".repeat(400), "v0"));
  f.controller.submitDirect(f.dbPath, NPC, seed);
  assert.equal(f.controller.drain(120000).timedOut, false);
  const db = f.open();
  db.exec(`CREATE TRIGGER slow_npc AFTER UPDATE ON "${NPC}" BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: ROWS }, (_, i) => job(i, "y".repeat(400), "v1")));
  assert.equal(f.controller.waitDirect(op.seq, 120000).durable, true, "the gated train still committed");
  await settle(f, 900);
  const c = f.sqliteStore.getStorageFootprint().checkpoint.counters || {};
  console.log(`93-P2-h page cap: forced=${c.gateForced} deferred=${c.gateDeferred} checkpoints=${c.checkpoints}`);
  assert.ok((c.gateForced || 0) >= 1, `the page cap forced a fold while the lane was busy (RED with M5: the ms bound is 600 s away): ${JSON.stringify(c)}`);
  assert.ok((c.checkpoints || 0) >= 1, "the forced fold committed");
  assert.equal(stats(f).npcChunkTxns, Math.ceil(ROWS / 8), "the train chunked as usual");
});

// Read the writeDiagnostics completed records (EVEJS_SQLITE_WRITE_DIAGNOSTICS=1) until `want(records)` or the deadline.
async function waitDiagRecords(dir, want, ms = 15000) {
  const deadline = Date.now() + ms;
  let last = [];
  while (Date.now() < deadline) {
    last = [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { /* not created yet */ }
    for (const name of names) {
      if (!name.endsWith("-completed.jsonl")) continue;
      let text = "";
      try { text = fs.readFileSync(path.join(dir, name), "utf8"); } catch (e) { continue; }
      for (const line of text.split("\n")) {
        if (!line) continue;
        try { last.push(JSON.parse(line)); } catch (e) { /* a line still being appended */ }
      }
    }
    if (want(last)) return last;
    await delay(100);
  }
  return null;
}

// 93 V3 (coord FINAL): every slow npc txn's writeDiagnostics record carries its path. Runs in default-role
// diagnostics (EVEJS_SQLITE_WRITE_DIAGNOSTICS=1), not the r0 diag env; M6 (tag dropped) makes this row red.
test("93-P2-i (V3): every slow npc txn diag record carries its path (plain-nochunk and chunk)", async t => {
  const LOOP = calibrate(70);   // ~70 ms/row: 8-row txns land well over the 250 ms record threshold
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1" });
  const unknown = Array.from({ length: 8 }, (_, i) => [`${UNKNOWN}${SEP}u${i}`, JSON.stringify({ i, v: "v0" })]);
  const jobs = Array.from({ length: 12 }, (_, i) => job(i));
  f.controller.submitDirect(f.dbPath, NPC, [...unknown, ...jobs]);
  assert.equal(f.controller.drain(120000).timedOut, false, "the seed landed");
  const db = f.open();
  db.exec(`CREATE TRIGGER slow_npc AFTER UPDATE ON "${NPC}" BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
  // plain-nochunk: 8 unknown-class updates -> nothing chunkable -> ONE txn over the diag threshold.
  const op1 = f.controller.submitDirect(f.dbPath, NPC, unknown.map(([key], i) => [key, JSON.stringify({ i, v: "v1" })]));
  assert.equal(f.controller.waitDirect(op1.seq, 120000).durable, true, "the plain txn committed");
  // chunk: 12 allowlisted updates -> 8 + 4 rows, so the 8-row chunk txn is over the threshold.
  const op2 = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 12 }, (_, i) => job(i, "x12", "v2")));
  assert.equal(f.controller.waitDirect(op2.seq, 120000).durable, true, "the chunk train committed");
  const s = await settle(f);
  assert.equal(s.npcChunkTxns, 2, `12 rows / 8 per chunk = 2 chunk txns: ${JSON.stringify(s)}`);
  const dir = `${f.dbPath}.diagnostics`;
  const records = await waitDiagRecords(dir, rows => rows.some(r => r.table === NPC && r.npcPath === "chunk")
    && rows.some(r => r.table === NPC && r.npcPath === "plain-nochunk"));
  assert.ok(records, `the writeDiagnostics completed records exist in ${dir}`);
  const npc = records.filter(r => r.operation === "applyDirectBatch" && r.table === NPC);
  const tags = [...new Set(npc.map(r => r.npcPath).filter(Boolean))].sort();
  console.log(`93-P2-i diag paths: ${JSON.stringify(tags)} (${npc.length} npc apply records)`);
  assert.ok(tags.includes("plain-nochunk"), `the nothing-chunkable plain txn's record is tagged: ${JSON.stringify(tags)}`);
  assert.ok(tags.includes("chunk"), `the chunk txn's record is tagged: ${JSON.stringify(tags)}`);
});

// 93 V3 (coord FINAL): ONE always-on WARN when a single npc txn is over 1 s, with path/rows/bytes/adds/deletes.
// The parent counts each one; M7 (the report call dropped) makes this row red.
test("93-P2-j (V3): one always-on WARN when a single npc txn is over 1 s", async t => {
  const LOOP = calibrate(200);   // ~200 ms/row: the 8-row chunk txn is over 1 s
  const f = scratch(t, {});
  f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 9 }, (_, i) => job(i)));
  assert.equal(f.controller.drain(60000).timedOut, false);
  const db = f.open();
  db.exec(`CREATE TRIGGER slow_npc AFTER UPDATE ON "${NPC}" BEGIN
    SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${LOOP}) SELECT x FROM c); END`);
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 9 }, (_, i) => job(i, "x12", "v1")));
  assert.equal(f.controller.waitDirect(op.seq, 120000).durable, true);
  const s = await settle(f, 500);
  console.log(`93-P2-j slow txn: count=${s.npcSlowTxns} path=${s.npcSlowLastPath} ms=${s.npcSlowLastMs}`);
  assert.ok(s.npcSlowTxns >= 1, `a >1 s npc txn is counted as slow (RED with M7: ${JSON.stringify({ npcSlowTxns: s.npcSlowTxns })}): ${JSON.stringify(s)}`);
  assert.equal(s.npcSlowLastPath, "chunk", "the slow-txn line names the chunk path");
  assert.ok(s.npcSlowLastMs >= 1000, `the reported duration is the txn's own: ${s.npcSlowLastMs}`);
  assert.match(workerSource(), /\[persistence-worker\] SLOW NPC TXN \$\{ms\} ms path=\$\{pathTag\}/,
    "the always-on WARN line is in the worker (RED with M7)");
});

// 93 F-A (Opus FINAL RVF-2): the gate must come DOWN when the lane is idle, even after a batch a sync waiter was
// blocked on. The worker's last publish of such a batch used to still see syncWaiters()=1 (the main thread lowers its
// slot only after it wakes), so the gate stayed raised on an idle lane -> idle folds deferred then FORCED. RED on
// 2990f10fc (gate 1 after each wait), green after dropping syncWaiters() from publishFoldGate.
test("93-P2-k (F-A RVF-2): the fold gate is DOWN on an idle lane after a sync-waited batch", async t => {
  const f = scratch(t, {});
  const foldGate = require("../src/gameStore/foldGate").foldGateFor(f.dbPath);
  const gate = () => Atomics.load(foldGate, 0);
  // plain (nothing-chunkable: 12 adds go to the FINAL txn) batch, waited synchronously like a fence / flushTableSync
  const plain = Array.from({ length: 12 }, (_, i) => job(i));
  const op1 = f.controller.submitDirect(f.dbPath, NPC, plain);
  assert.equal(f.controller.waitDirect(op1.seq, 30000).durable, true, "the waited plain batch committed");
  await delay(300);
  assert.equal(gate(), 0, "gate down after a waited plain batch, lane idle (RED on 2990f10fc: gate 1)");
  // chunk train (12 existing rows / 8 per chunk = 2 chunk txns + FINAL), waited the same way
  const op2 = f.controller.submitDirect(f.dbPath, NPC, plain.map(([key], i) => [key, JSON.stringify({ jobID: i, v: "v2", pad: "x12" })]));
  assert.equal(f.controller.waitDirect(op2.seq, 30000).durable, true, "the waited chunk train committed");
  const s = await settle(f);
  assert.equal(s.npcChunkTxns, 2, `12 rows / 8 per chunk = 2 chunk txns: ${JSON.stringify(s)}`);
  await delay(300);
  assert.equal(gate(), 0, "gate down after a waited chunk train, lane idle (RED on 2990f10fc: gate 1)");
});
