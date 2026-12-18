"use strict";

// Port 261126.2 P1: tools/xeve-port/unsplit-mining-rows.js joins LU's row-split miningRuntimeState rows
// (rowSubsplit.js) back into one row per system, the layout the stock converter reads.
// Fixture rows are produced by LU's own rowSubsplit.splitRecord from an in-memory system record
// (no world data). Bites: the split rows fed to the typed schema WITHOUT the step are refused;
// a torn store (chunk row without its system row) aborts; ids moved are counted and equal.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");

const rowSubsplit = require("../src/gameStore/rowSubsplit");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { unsplit } = require("../../tools/xeve-port/unsplit-mining-rows");

const SEP = rowSubsplit.SEP;
const TABLE = "miningRuntimeState";

function rock(id) {
  return { version: 1, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s", yieldTypeID: 1230, yieldKind: "ore",
    unitVolume: 0.1, originalQuantity: 100, remainingQuantity: 90, originalRadius: 10, updatedAtMs: 1764300000000 };
}

function systemRecord() {
  const entities = {};
  for (const id of [5, 31, 32, 95, 900000, 900001]) entities[String(id)] = rock(id); // several 32-buckets
  return { entities, virtualMiningTransactions: { "tx-1": { transactionID: "tx-1", quantity: 3 }, "tx-2": { transactionID: "tx-2", quantity: 4 } }, belts: {} };
}

function splitRows(id, record) {
  const spec = rowSubsplit.specFor(TABLE, "systems");
  const { remainder, chunks } = rowSubsplit.splitRecord(spec, record);
  const rows = [[`systems${SEP}${id}`, remainder]];
  for (const chunk of chunks) rows.push([rowSubsplit.chunkRowKey("systems", String(id), chunk.field, chunk.bucket), chunk.value]);
  return rows;
}

function buildDb(rows) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "unsplit-"));
  const db = new Database(path.join(dir, "legacy.sqlite"));
  db.exec(`CREATE TABLE "${TABLE}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, ?)`);
  insert.run("systems", "{}");
  for (const [key, doc] of rows) insert.run(key, JSON.stringify(doc));
  return db;
}

test("split rows are joined back into one row per system, ids equal, idempotent", () => {
  const original = systemRecord();
  const rows = [...splitRows(30000142, original), ...splitRows(30000144, systemRecord())];
  assert.ok(rows.length > 4, "fixture really is split into chunk rows");
  const db = buildDb(rows);
  const check = unsplit(db, { write: false });
  assert.equal(check.systemsJoined, 2);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${TABLE}"`).get().n, rows.length + 1, "--check writes nothing");
  const result = unsplit(db, { write: true });
  assert.equal(result.idsMoved, 2 * (6 + 2));
  const after = db.prepare(`SELECT key, json FROM "${TABLE}" ORDER BY key`).all();
  assert.deepEqual(after.map(r => r.key), ["systems", `systems${SEP}30000142`, `systems${SEP}30000144`]);
  assert.deepEqual(JSON.parse(after[1].json), original);
  const again = unsplit(db, { write: true });
  assert.deepEqual(again, { systemsJoined: 0, chunkRowsFolded: 0, idsMoved: 0 });
  db.close();
});

test("the joined rows convert through the stock typed insert; the raw split rows are refused (bite)", () => {
  const rows = splitRows(30000142, systemRecord());
  const typed = () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "unsplit-t-"));
    const db = new Database(path.join(dir, "t.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, TABLE, "miningSchemas.js");
    return db;
  };
  const raw = typed();
  assert.throws(() => {
    for (const [key, doc] of rows) raw.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, ?)`).run(key, JSON.stringify(doc));
  }, /Invalid mining_|Unrecognized|CHECK/);
  raw.close();
  const db = buildDb(rows);
  unsplit(db, { write: true });
  const joined = db.prepare(`SELECT key, json FROM "${TABLE}" ORDER BY key`).all();
  const converted = typed();
  for (const row of joined) converted.prepare(`INSERT INTO "${TABLE}"(key, json) VALUES (?, ?)`).run(row.key, row.json);
  const back = new Map(converted.prepare(`SELECT key, json FROM "${TABLE}"`).all().map(r => [r.key, JSON.parse(r.json)]));
  for (const row of joined) assert.deepStrictEqual(back.get(row.key), JSON.parse(row.json));
  converted.close(); db.close();
});

test("bite: a chunk row without its system row is torn and aborts without changes", () => {
  const rows = splitRows(30000142, systemRecord()).slice(1); // system row missing
  const db = buildDb(rows);
  assert.throws(() => unsplit(db, { write: true }), /torn/);
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "${TABLE}"`).get().n, rows.length + 1);
  db.close();
});

test("bite: a target inside a protected owner folder is refused (exit 2) before anything is opened", () => {
  const tool = path.join(__dirname, "../../tools/xeve-port/unsplit-mining-rows.js");
  for (const target of [
    "/srv/drive3/EveJS LU/server/gamestore.sqlite",
    "/srv/evejs-update-test/x/../gamestore.sqlite",
  ]) {
    const result = spawnSync(process.execPath, [tool, target], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /protected owner folder/);
  }
  const ok = path.join(os.tmpdir(), "elsewhere.sqlite");
  const { insideProtected } = require("../../tools/xeve-port/unsplit-mining-rows");
  assert.equal(insideProtected(ok), false);
});
