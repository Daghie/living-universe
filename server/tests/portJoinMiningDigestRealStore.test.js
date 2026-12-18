"use strict";

// Port 261126.2 JOIN row (R26 / P2a + conversion B in ONE tree): the REAL store write path (sqliteStore.applyDirectBatch,
// the function the direct lane's worker runs: applyChangeStatements -> getUpsertStatement jsonb + subtreeDigests), not a raw
// INSERT on the view. One rock changed in a 500-rock system rewrites exactly that rock's row; the document reads back equal;
// and the store opened as the shared schema keeps LU's rowSubsplit OFF for the typed mining table.
// Mutant (run by the builder): no digest plan registered for miningRuntimeState -> all 500 rock rows are rewritten.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const sqliteStore = require("../src/gameStore/sqliteStore");
const rowSubsplit = require("../src/gameStore/rowSubsplit");
const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");

const KEY = "systems\u001f30000142";
const ROCKS = 500;
const rock = (id, extra = {}) => ({ version: 1, revision: 0, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s",
  siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore",
  unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: 5000, originalRadius: 10, updatedAtMs: 1764300000000, ...extra });
function systemDoc() {
  const entities = {};
  for (let i = 0; i < ROCKS; i += 1) entities[String(900000 + i)] = rock(900000 + i);
  return { entities, belts: {}, moonBelts: {} };
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "join-mining-"));
  const dbPath = path.join(dir, "store.sqlite");
  const seed = new Database(dbPath);
  seed.pragma(`application_id = ${APPLICATION_ID}`);
  seed.pragma(`user_version = ${SCHEMA_VERSION}`);
  seed.pragma("foreign_keys = ON");
  installRuntimeTable(seed, "miningRuntimeState", "miningSchemas.js");
  seed.exec(`CREATE TABLE ledger (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0); INSERT INTO ledger VALUES ('rock', 0);
    CREATE TRIGGER count_rock AFTER INSERT ON mining_resources BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'rock'; END;`);
  seed.close();
  sqliteStore.init(dbPath);
  const reader = new Database(dbPath, { readonly: true });
  t.after(() => { reader.close(); sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const rocks = () => reader.prepare("SELECT n FROM ledger WHERE name = 'rock'").get().n;
  const doc = () => JSON.parse(reader.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json);
  return { rocks, doc };
}

test("real store write: 1 changed rock of 500 rewrites 1 mining_resources row, reads back equal, split stays OFF", t => {
  const f = setup(t);
  assert.equal(rowSubsplit.tableHasSplit("miningRuntimeState"), false, "typed store: rowSubsplit chunk layout off");
  const full = systemDoc();
  sqliteStore.applyDirectBatch("miningRuntimeState", [[KEY, JSON.stringify(full)]], []);
  assert.equal(f.rocks(), ROCKS, "first save inserts every rock once");
  assert.deepEqual(f.doc(), full, "first save reads back equal");

  const before = f.rocks();
  const changed = structuredClone(full);
  changed.entities["900250"].remainingQuantity = 4989;
  changed.entities["900250"].revision = 1;
  sqliteStore.applyDirectBatch("miningRuntimeState", [[KEY, JSON.stringify(changed)]], []);
  assert.equal(f.rocks() - before, 1, "exactly the changed rock's row was rewritten (not 500)");
  assert.deepEqual(f.doc(), changed, "incremental save reads back equal");

  const again = f.rocks();
  sqliteStore.applyDirectBatch("miningRuntimeState", [[KEY, JSON.stringify(changed)]], []);
  assert.equal(f.rocks() - again, 0, "an identical save rewrites nothing");
});
