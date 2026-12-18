"use strict";

// Blocker 12 (mining3: an IDENTICAL re-save of a system row with a 5,000-receipt history cost ~0.65 s): the extension fragment of a mining
// system row (virtualMiningTransactions receipts, moonBelts) is rewritten only when ITS digest ("$ext") changed. Real store write path
// (sqliteStore.applyDirectBatch); the rewrite is counted by an insert trigger on the extension table.
//   identical save / rock-only change => fragment NOT rewritten; a new receipt => rewritten once; a saved row without the digest => rewritten once;
//   every case reads back equal. Bite: the parent commit rewrites it on every upsert (rows 2 and 3 red).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");

const KEY = "systems\u001f30000777";
const rock = (id, remaining = 5000) => ({ version: 1, revision: 0, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s",
  siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore",
  unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: remaining, originalRadius: 10, updatedAtMs: 1764300000000 });
const receipt = n => ({ transactionID: `tx-${n}`, requestFingerprint: `fp-${n}`, eventID: `flight-${n}`, systemID: 30000777, beltID: 40000001,
  totalRequestedQuantity: 11, totalAcceptedQuantity: 11, results: [{ entityID: 900001, requestedQuantity: 11, acceptedQuantity: 11 }], completedAtMs: 1764300000000 + n });
function doc({ rocks = 60, receipts = 300, changedRock = null } = {}) {
  const entities = {}, virtualMiningTransactions = {};
  for (let i = 0; i < rocks; i += 1) entities[String(900000 + i)] = rock(900000 + i, 900000 + i === changedRock ? 4989 : 5000);
  for (let i = 0; i < receipts; i += 1) virtualMiningTransactions[`tx-${i}`] = receipt(i);
  return { entities, belts: {}, moonBelts: { a: { revision: 1 } }, virtualMiningTransactions };
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "ext-digest-"));
  const dbPath = path.join(dir, "store.sqlite");
  const seed = new Database(dbPath);
  seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`); seed.pragma("foreign_keys = ON");
  installRuntimeTable(seed, "miningRuntimeState", "miningSchemas.js");
  assert.ok(seed.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mining_systems_extensions'").get(), "extension table name");
  seed.exec(`CREATE TABLE ledger (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0); INSERT INTO ledger VALUES ('ext', 0), ('rock', 0);
    CREATE TRIGGER count_ext AFTER INSERT ON mining_systems_extensions BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'ext'; END;
    INSERT INTO ledger VALUES ('tx', 0);
    CREATE TRIGGER count_tx AFTER INSERT ON mining_transactions BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'tx'; END;
    CREATE TRIGGER count_rock AFTER INSERT ON mining_resources BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'rock'; END;`);
  seed.close();
  sqliteStore.init(dbPath);
  const reader = new Database(dbPath, { readonly: true });
  t.after(() => { reader.close(); sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dbPath,
    ext: () => reader.prepare("SELECT n FROM ledger WHERE name = 'ext'").get().n,
    tx: () => reader.prepare("SELECT n FROM ledger WHERE name = 'tx'").get().n,
    rocks: () => reader.prepare("SELECT n FROM ledger WHERE name = 'rock'").get().n,
    read: () => JSON.parse(reader.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json) };
}
const save = d => sqliteStore.applyDirectBatch("miningRuntimeState", [[KEY, JSON.stringify(d)]], []);

test("the system extension fragment (moonBelts; receipts live in member rows) is rewritten only when it changed; every case reads back equal", t => {
  const f = setup(t);
  const base = doc();
  save(base);
  assert.equal(f.ext(), 1, "first save inserts the fragment once");
  assert.deepEqual(f.read(), base);

  let before = f.ext();
  save(base);
  assert.equal(f.ext() - before, 0, "an IDENTICAL save does not rewrite the receipt fragment");
  assert.deepEqual(f.read(), base);

  before = f.ext(); const rocksBefore = f.rocks();
  const rockOnly = doc({ changedRock: 900007 });
  save(rockOnly);
  assert.equal(f.rocks() - rocksBefore, 1, "one rock row rewritten");
  assert.equal(f.ext() - before, 0, "a rock-only change does not rewrite the receipt fragment");
  assert.deepEqual(f.read(), rockOnly);

  before = f.ext(); const txBefore = f.tx();
  const withReceipt = doc({ changedRock: 900007, receipts: 301 });
  save(withReceipt);
  assert.equal(f.ext() - before, 0, "a NEW receipt writes NO system fragment: receipts left the fragment (member rows now)");
  assert.equal(f.tx() - txBefore, 1, "and exactly ONE receipt member row (mining_transactions): not a loosening, the cost moved to the new receipt only");
  assert.deepEqual(f.read(), withReceipt);

  before = f.ext();
  const withoutMoon = { ...withReceipt, moonBelts: { a: { revision: 2 } } };
  save(withoutMoon);
  assert.equal(f.ext() - before, 1, "moonBelts is part of the fragment too");
  assert.deepEqual(f.read(), withoutMoon);
});

test("a saved row WITHOUT the fragment digest (stored before this seam / filled by the old tool) is rewritten once, then skipped", t => {
  const f = setup(t);
  const base = doc();
  save(base);
  const writer = new Database(f.dbPath);
  try {
    writer.prepare(`UPDATE mining_systems SET subtree_digests = jsonb(json_remove(json(subtree_digests), '$."$ext"')) WHERE legacy_key = ?`).run(KEY);
  } finally { writer.close(); }
  let before = f.ext();
  save(base);
  assert.equal(f.ext() - before, 1, "no saved '$ext' digest: the fragment is rewritten once (and its digest stored)");
  before = f.ext();
  save(base);
  assert.equal(f.ext() - before, 0, "then it is skipped");
  assert.deepEqual(f.read(), base);
});
