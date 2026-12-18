"use strict";

// R0b (P1; coord FINAL 05:00, analysis ANALYSIS-P3-stalls-38b369432 sec 'R0b'): the npc chunk train's R0 diag names what
// the FINAL transaction carries. Before this, the per-txn r0-topdocs record did not say which record was the FINAL, and the
// npc-chunk-batch line did not name the FINAL's largest class, so the telemetry singleton (a flat row in FINAL) could only
// be inferred by subtraction. Diag-only: off, the saved bytes are unchanged.
//
//   r1  with the diag on, a FINAL txn holding one 2 MB flat row produces an r0-topdocs record with finalTxn: true whose
//       top doc is that flat row's class with its bytes (RED on 38b369432: no finalTxn marker).
//   r2  the npc-chunk-batch totals carry finalTopClass (the FINAL's largest class) - the log line prints it, and it is on
//       getDirectStats() (RED on 38b369432: no such field).
//   r3  with the diag off, the same write stores byte-identical bytes (the diag changes no saved byte).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const SEP = "\u001f";
const NPC = "npcRuntimeState";
const FLAT = "livingEconomyTelemetryV2";

function records(database) {
  const directory = `${database}.diagnostics`;
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.includes(".jsonl"))
    .flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").trim().split("\n")
      .filter(Boolean).map(line => { try { return JSON.parse(line); } catch (_) { return null; } }))
    .filter(Boolean);
}

function scratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: "0", ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-r0b-"));
  const dbPath = path.join(root, "r0b.sqlite");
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
  return { controller, dbPath, open };
}

const job = (i, pad) => [`livingEconomyJobsV2${SEP}j${i}`, JSON.stringify({ jobID: `j${i}`, pad })];
const flat = (pad) => [FLAT, JSON.stringify({ snapshots: pad })];

// A chunked npc batch whose FINAL carries the 2 MB flat row: the job rows exist and are chunkable (one per 400 KB chunk),
// the flat row has no separator so it is never allowlisted and always lands in FINAL.
function submitFinalBatch(f, pad) {
  f.controller.submitDirect(f.dbPath, NPC, [0, 1, 2, 3].map(i => job(i, "o")).concat([flat("seed")]));
  assert.equal(f.controller.drain(10000).timedOut, false);
  const rows = [0, 1, 2, 3].map(i => job(i, "x".repeat(250000)));
  rows.push(flat(pad));
  rows.push([`livingEconomyDepositsV2${SEP}dNew`, JSON.stringify({ depositID: "dNew" })]);
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, [`livingEconomyJobsV2${SEP}j3`]);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  return op;
}

async function waitFor(f, predicate, ms = 8000) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < ms) {
    const found = records(f.dbPath).filter(predicate);
    if (found.length) return found;
    await delay(100);
  }
  return [];
}

test("r1: the FINAL txn's r0-topdocs record is marked finalTxn and names the 2 MB flat row's class", async t => {
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1", EVEJS_DELETE_KEY_CLASSES: "1", EVEJS_DIRECT_CHUNK_MAX_BYTES: "400000" });
  const pad = "y".repeat(2_000_000);
  submitFinalBatch(f, pad);
  const finals = await waitFor(f, r => r.event === "diag-record" && r.type === "r0-topdocs" && r.finalTxn === true);
  assert.ok(finals.length, "a post-commit r0-topdocs record marked finalTxn");
  const record = finals.find(r => (r.topDocs || []).some(doc => doc.class === FLAT));
  assert.ok(record, `the FINAL record lists the flat row: ${JSON.stringify(finals.map(r => r.topDocs))}`);
  const top = record.topDocs[0];
  assert.equal(top.class, FLAT, "the largest FINAL doc is the flat row");
  assert.ok(top.bytes >= 2_000_000, `its bytes: ${JSON.stringify(top)}`);
  assert.ok(top.nodes > 0, "the node walk runs after the commit, as before");
  // the chunk records are NOT marked: the marker names the FINAL txn only
  const chunkRecords = records(f.dbPath).filter(r => r.event === "diag-record" && r.type === "r0-topdocs" && r.finalTxn !== true);
  assert.ok(chunkRecords.length, "the chunk txns still write their own records, unmarked");
});

test("r2: the npc batch totals carry finalTopClass, so the npc-chunk-batch line names the FINAL's largest class", async t => {
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1", EVEJS_DELETE_KEY_CLASSES: "1", EVEJS_DIRECT_CHUNK_MAX_BYTES: "400000" });
  submitFinalBatch(f, "z".repeat(2_000_000));
  const startedAt = performance.now();
  while (performance.now() - startedAt < 8000) {
    if (f.controller.getDirectStats().npcFinalTopClass === FLAT) break;
    await delay(50);
  }
  const stats = f.controller.getDirectStats();
  assert.equal(stats.npcFinalTopClass, FLAT, `the FINAL's largest class rides the batch totals: ${JSON.stringify(stats)}`);
});

test("r3: with the diag off the same write stores byte-identical bytes", async t => {
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1", EVEJS_DIRECT_CHUNK_MAX_BYTES: "400000" });
  const pad = "w".repeat(2_000_000);
  submitFinalBatch(f, pad);
  const db = f.open();
  const row = db.prepare(`SELECT json FROM "${NPC}" WHERE key = ?`).get(FLAT);
  assert.ok(row, "the flat row is stored");
  const stored = typeof row.json === "string" ? row.json : Buffer.from(row.json).toString("utf8");
  assert.equal(stored, JSON.stringify({ snapshots: pad }), "the saved bytes are the submitted JSON, diag on or off");
  assert.equal(records(f.dbPath).filter(r => r.type === "r0-topdocs").length, 0, "diag off: no r0-topdocs record");
});
