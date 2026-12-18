"use strict";

// R37 R-1(a) (decisive): every other n1 row runs on a PLAIN scratch table, but on the owner store npcRuntimeState is a
// nestedRecordSchema VIEW (npcRuntimeSchemas.js / nestedRecordSql.js). This row builds a store WITH the shared schema
// installed (installSharedSchema; application_id + user_version 35, the typed npc view among them), then proves:
//   - directKeyExists answers TRUE for a stored job key and FALSE for an absent one THROUGH THE VIEW;
//   - an allowlisted update-only batch really chunks (npcChunkTxns > 0) with zero planner fallbacks and a measured
//     npcLookupMs;
//   - the rows read back through the view unchanged.
// RED on r94 4503bab00: no npc chunking and no directKeyExists there.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const SEP = "\u001f";
const NPC = "npcRuntimeState";

function typedScratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, EVEJS_TEST_STORE_ISOLATED: "1", ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-n1typed-"));
  const dbPath = path.join(root, "typed.sqlite");
  // a store the init path recognises as shared: application_id + user_version + every typed table (npcRuntimeState's view)
  const raw = new Database(dbPath);
  require("../src/gameStore/shared-schema/install").installSharedSchema(raw);
  raw.close();
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  const readers = [];
  let down = false;
  const close = async () => { if (down) return; down = true; await controller.shutdown(); sqliteStore.close(); };
  t.after(async () => {
    try { await close(); } catch (e) { /* closed */ }
    for (const r of readers) { try { r.close(); } catch (e) { /* closed */ } }
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); readers.push(db); return db; };
  return { controller, dbPath, open, sqliteStore };
}

const job = (i, pad = 300000) => [`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, indicator: i, pad: "x".repeat(pad) })];

test("R1-typed (R37 R-1a): on a store with the shared schema the view lookup is right and an update-only batch really chunks", async t => {
  const f = typedScratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000 });
  const db = f.open();
  // the typed view is really there (a plain table would have type 'table' and no json projection contract)
  assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name = ?").get(NPC).type, "view", "npcRuntimeState is a VIEW on the shared-schema store");
  assert.equal(f.sqliteStore.directKeyExists(NPC, job(0)[0]), false, "no row yet: the lookup says absent");
  // lay the OLD rows through the view (all adds -> one transaction)
  f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 4 }, (_, i) => [job(i)[0], JSON.stringify({ jobID: `j${i}`, pad: "o" })]).concat([
    ["livingEconomyStorageV2", JSON.stringify({ status: "complete" })],
  ]));
  assert.equal(f.controller.drain(10000).timedOut, false);
  assert.equal(f.sqliteStore.directKeyExists(NPC, job(0)[0]), true, "the stored key is found through the view");
  assert.equal(f.sqliteStore.directKeyExists(NPC, `livingEconomyJobsV2${SEP}absent`), false);
  // the update-only train: it must REALLY chunk on the typed store (the whole point of R-1)
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 4 }, (_, i) => job(i)), []);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  await delay(250);
  const s = f.controller.getDirectStats();
  assert.equal(s.npcChunkTxns, 4, `four 300 KB rows / 400 KB chunks = 4 chunk txns on the typed view: ${JSON.stringify(s)}`);
  assert.equal(s.npcBatches, 1);
  assert.equal(s.npcPlanFallbacks, 0, "no planner fallback on the owner-store shape");
  assert.ok(Number.isFinite(s.npcLookupMsMax) && s.npcLookupMsMax >= 0, `the per-batch lookup time is reported (rounds to 0 for 4 rows): ${JSON.stringify(s)}`);
  // read back through the view: the documents are the records that went in
  for (let i = 0; i < 4; i += 1) {
    const row = db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(job(i)[0]);
    const record = JSON.parse(row.json);
    assert.equal(record.jobID, `j${i}`);
    assert.equal(record.pad.length, 300000);
  }
});

test("R1-typed-2 (R37 R-1b): a planner lookup ERROR is loud, counted and falls back to the one transaction", async t => {
  const f = typedScratch(t, { EVEJS_DIRECT_CHUNK_MAX_BYTES: 400000, EVEJS_TEST_NPC_LOOKUP_THROW: "1" });
  const db = f.open();
  f.controller.submitDirect(f.dbPath, NPC, [[`livingUniverseFlightsV2${SEP}f0`, JSON.stringify({ flightID: 0 })]]);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const op = f.controller.submitDirect(f.dbPath, NPC, Array.from({ length: 4 }, (_, i) => job(i, 1000)));
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  await delay(250);
  const s = f.controller.getDirectStats();
  assert.ok(s.npcPlanFallbacks >= 1, `the lookup error is counted, never silent: ${JSON.stringify(s)}`);
  assert.equal(s.npcChunkTxns, 0, "the fallback applied the batch as one transaction");
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${NPC}" WHERE key LIKE ?`).get(`livingEconomyJobsV2${SEP}%`).n, 4, "the batch still landed");
  // the loud half is in the source: one WARN + one message per fallback
  const worker = fs.readFileSync(path.join(__dirname, "../src/gameStore/persistenceWorker.worker.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(worker, /npc-chunk-plan FELL BACK/, "the fallback warns");
  assert.match(worker, /type: "npc-plan-fallback"/, "and reports a message the controller counts");
  assert.match(fs.readFileSync(path.join(__dirname, "../src/gameStore/persistenceWorker.js"), "utf8"), /directStats\.npcPlanFallbacks \+= 1/);
});
