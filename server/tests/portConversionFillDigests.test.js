"use strict";

// Install step 4c (tools/xeve-port/fill-subtree-digests.js): rows the converter wrote WITHOUT digests get them offline, so the
// first in-game save of a mining system is incremental (1 changed rock = 1 rock row) instead of a full rewrite of the system.
// Rows are written the way the converter writes them (plain INSERT, no digests), then the tool runs; counts are real inserts.
// Bites: without the step the same one-rock save rewrites all rocks; the tool refuses a protected owner folder (exit 2);
// the documents read back identical before and after the step.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const Database = require("better-sqlite3");

const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { subtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");
const { fill } = require("../../tools/xeve-port/fill-subtree-digests");

const KEY = `systems\u001f30000142`;
const ROCKS = 200;
const dirs = [];
test.after(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

function rock(id) {
  return { version: 1, revision: 0, entityID: id, visualTypeID: 1, beltID: 4, fieldStyleID: "s", siteInstanceID: 0, resourceSource: "belt",
    resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 10,
    remainingQuantity: 10, originalRadius: 1, updatedAtMs: 1 };
}
function doc() { const entities = {}; for (let i = 0; i < ROCKS; i += 1) entities[String(900000 + i)] = rock(900000 + i); return { entities, belts: {} }; }

function convertedStore() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "filldig-")); dirs.push(dir);
  const file = path.join(dir, "s.sqlite");
  const db = new Database(file); db.pragma("foreign_keys = ON");
  installRuntimeTable(db, "miningRuntimeState", "miningSchemas.js");
  db.prepare('INSERT INTO "miningRuntimeState"(key, json) VALUES (?, ?)').run("systems", "{}");
  db.prepare('INSERT INTO "miningRuntimeState"(key, json) VALUES (?, ?)').run(KEY, JSON.stringify(doc())); // converter: no digests
  db.exec(`CREATE TABLE ledger (n INTEGER NOT NULL DEFAULT 0); INSERT INTO ledger VALUES (0);
    CREATE TRIGGER count_rock AFTER INSERT ON mining_resources BEGIN UPDATE ledger SET n = n + 1; END;`);
  return { db, file };
}

function oneRockSave(db) {
  const before = db.prepare("SELECT n FROM ledger").get().n;
  const d = JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json);
  d.entities["900100"].remainingQuantity = 3;
  const json = JSON.stringify(d);
  db.prepare('INSERT INTO "miningRuntimeState"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))')
    .run(KEY, json, subtreeDigests("miningRuntimeState", KEY, json));
  return db.prepare("SELECT n FROM ledger").get().n - before;
}

test("control: with the step, the first in-game save of a converted system rewrites only the changed rock", () => {
  const { db } = convertedStore();
  const before = db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json;
  const counts = fill(db, { write: true });
  assert.equal(counts.miningRuntimeState.saved, 1);
  assert.deepStrictEqual(JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json), JSON.parse(before), "documents unchanged by the step");
  const reset = db.prepare("UPDATE ledger SET n = 0"); reset.run();
  assert.equal(oneRockSave(db), 1);
  db.close();
});

test("bite: without the step the same first save rewrites every rock", () => {
  const { db } = convertedStore();
  assert.equal(oneRockSave(db), ROCKS);
  db.close();
});

test("--check writes nothing; the step is idempotent", () => {
  const { db } = convertedStore();
  const check = fill(db, { write: false });
  assert.equal(check.miningRuntimeState.saved, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mining_systems WHERE subtree_digests IS NOT NULL").get().n, 0);
  fill(db, { write: true });
  fill(db, { write: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM mining_systems WHERE subtree_digests IS NOT NULL").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mining_resources").get().n, ROCKS);
  db.close();
});

test("bite: a target inside a protected owner folder is refused (exit 2) before anything is opened", () => {
  const tool = path.join(__dirname, "../../tools/xeve-port/fill-subtree-digests.js");
  for (const target of ["/srv/drive3/EveJS LU/gamestore.sqlite", "/srv/evejs-update-test/x/../gamestore.sqlite"]) {
    const result = spawnSync(process.execPath, [tool, target], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /protected owner folder/);
  }
});

// ---- corporationRuntime + walletAuthorityState (R26 acceptance row 2) -----------------------------------------------------
const { receiptMap } = require("./helpers/corpWalletReceipts");
const RECEIPTS = 300;
const NOW = 1764300000000;
function divisions() {
  return { 1000: { key: 1000, balance: 100, journal: [], transactions: [], adjustmentReceipts: receiptMap(RECEIPTS, NOW), nodeGraphRewardReceipts: {} },
    1001: { key: 1001, balance: 5, journal: [], transactions: [], adjustmentReceipts: receiptMap(3, NOW, 60_000, "z") } };
}
const CORP_CASES = [
  { table: "corporationRuntime", file: "corporationRuntimeSchema.js", key: "corporations\u001f98000001", receipts: "corp_runtime_wallet_adjustments",
    doc: () => ({ version: 1, wallet: { lpBalance: 0, divisions: divisions() } }) },
  { table: "walletAuthorityState", file: "walletSchema.js", key: "corporation:98000001", receipts: "corporation_wallet_adjustment_receipts",
    doc: () => ({ corporationID: 98000001, wallet: { billBalance: 0, lpBalance: 0, divisions: divisions() } }) },
];

for (const spec of CORP_CASES) {
  const open = () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "filldig-")); dirs.push(dir);
    const db = new Database(path.join(dir, "s.sqlite")); db.pragma("foreign_keys = ON");
    installRuntimeTable(db, spec.table, spec.file);
    db.prepare(`INSERT INTO "${spec.table}"(key, json) VALUES (?, ?)`).run(spec.key, JSON.stringify(spec.doc())); // converter: no digests
    db.exec(`CREATE TABLE ledger (n INTEGER NOT NULL DEFAULT 0); INSERT INTO ledger VALUES (0);
      CREATE TRIGGER count_receipt AFTER INSERT ON ${spec.receipts} BEGIN UPDATE ledger SET n = n + 1; END;`);
    return db;
  };
  const saveWritten = (db, mutate) => {
    const before = db.prepare("SELECT n FROM ledger").get().n;
    const doc = JSON.parse(db.prepare(`SELECT json FROM "${spec.table}" WHERE key = ?`).get(spec.key).json);
    mutate(doc);
    const json = JSON.stringify(doc);
    db.prepare(`INSERT INTO "${spec.table}"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))`)
      .run(spec.key, json, subtreeDigests(spec.table, spec.key, json));
    return db.prepare("SELECT n FROM ledger").get().n - before;
  };
  const changeOne = doc => { const map = doc.wallet.divisions["1000"].adjustmentReceipts; const first = Object.keys(map)[0]; map[first] = { ...map[first], fingerprint: "changed" }; };

  test(`${spec.table}: after the step a no-change save writes 0 receipt rows and a one-receipt change writes 1`, () => {
    const db = open();
    const counts = fill(db, { write: true });
    assert.equal(counts[spec.table].saved, 1);
    assert.equal(saveWritten(db, () => {}), 0);
    assert.equal(saveWritten(db, changeOne), 1);
    db.close();
  });

  test(`bite ${spec.table}: without the step the first save rewrites every receipt`, () => {
    const db = open();
    assert.equal(saveWritten(db, () => {}), RECEIPTS + 3);
    db.close();
  });
}

test("mining: after the step a no-change save writes 0 rock rows", () => {
  const { db } = convertedStore();
  fill(db, { write: true });
  db.prepare("UPDATE ledger SET n = 0").run();
  const d = JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json);
  const json = JSON.stringify(d);
  const before = db.prepare("SELECT n FROM ledger").get().n;
  db.prepare('INSERT INTO "miningRuntimeState"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))').run(KEY, json, subtreeDigests("miningRuntimeState", KEY, json));
  assert.equal(db.prepare("SELECT n FROM ledger").get().n - before, 0);
  db.close();
});
