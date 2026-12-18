"use strict";

// Blocker 12 (R27 B-1..B-3): a mining system's receipt history (virtualMiningTransactions) is a MAP CHILD with member digests: a save writes only the
// new / changed receipts. Real store write path (sqliteStore.applyDirectBatch), insert-trigger counts on mining_transactions / mining_transaction_results.
// Bite: the parent commit keeps receipts in the extension fragment (no such tables; re-inserted whole on every receipt change).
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

const keyOf = n => `systems\u001f${30000000 + n}`;
const rock = (id, remaining = 5000) => ({ version: 1, revision: 0, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s",
  siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore",
  unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: remaining, originalRadius: 10, updatedAtMs: 1764300000000 });
// Receipts as virtualMiningTransactions.js writes them: accepted entries carry every field, rejected ones only the allocation + reason; yieldKind may be null.
const receipt = (n, sys = 0) => ({ version: 1, status: "COMMITTED", transactionID: `tx-${n}`, eventID: `flight-${n}`, requestFingerprint: `fp-${n}`,
  systemID: 30000000 + sys, beltID: 40000001, totalRequestedQuantity: 22, totalAcceptedQuantity: 11,
  results: [
    { entityID: 900001, requestedQuantity: 11, acceptedQuantity: 11, remainingBefore: 5000, remainingAfter: 4989, revisionBefore: 0, revisionAfter: 1,
      yieldTypeID: 1230, yieldKind: n % 2 ? null : "ore", resourceSource: "belt", resourceGeneration: 1, reason: "ACCEPTED", futureKey: { n } },
    { entityID: 900002, requestedQuantity: 11, acceptedQuantity: 0, reason: "DEPLETED" }],
  completedAtMs: 1764300000000 + n });
const doc = (sys, { receipts = 0, changedRock = null } = {}) => {
  const entities = {}, virtualMiningTransactions = {};
  for (let i = 0; i < 40; i += 1) entities[String(900000 + i)] = rock(900000 + i, 900000 + i === changedRock ? 4989 : 5000);
  for (let i = 0; i < receipts; i += 1) virtualMiningTransactions[`tx-${i}`] = receipt(i, sys);
  return { entities, belts: {}, moonBelts: { a: { revision: 1 } }, virtualMiningTransactions };
};
const ms = fn => { const t0 = performance.now(); fn(); return performance.now() - t0; };

function setup(t) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "receipts-"));
  const dbPath = path.join(dir, "store.sqlite");
  const seed = new Database(dbPath);
  seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`); seed.pragma("foreign_keys = ON");
  installRuntimeTable(seed, "miningRuntimeState", "miningSchemas.js");
  seed.exec(`CREATE TABLE ledger (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0); INSERT INTO ledger VALUES ('tx', 0), ('rext', 0), ('ext', 0);
    CREATE TRIGGER count_tx AFTER INSERT ON mining_transactions BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'tx'; END;
    CREATE TRIGGER count_rext AFTER INSERT ON mining_transactions_extensions BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'rext'; END;
    CREATE TRIGGER count_ext AFTER INSERT ON mining_systems_extensions BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'ext'; END;`);
  seed.close();
  sqliteStore.init(dbPath);
  const reader = new Database(dbPath, { readonly: true });
  t.after(() => { reader.close(); sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const count = name => reader.prepare("SELECT n FROM ledger WHERE name = ?").get(name).n;
  return { dbPath, tx: () => count("tx"), rext: () => count("rext"), ext: () => count("ext"),
    rows: () => reader.prepare("SELECT count(*) AS n FROM mining_transactions").get().n,
    read: sys => JSON.parse(reader.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(keyOf(sys)).json) };
}
const save = (sys, d) => sqliteStore.applyDirectBatch("miningRuntimeState", [[keyOf(sys), JSON.stringify(d)]], []);

test("readback is equal for 0, 1 and 1,024 receipts (accepted + rejected entries, null yieldKind, an unknown key, moonBelts)", t => {
  const f = setup(t);
  for (const [sys, n] of [[1, 0], [2, 1], [3, 1024]]) {
    const d = doc(sys, { receipts: n });
    save(sys, d);
    assert.deepEqual(f.read(sys), d, `${n} receipts`);
  }
  assert.equal(f.rows(), 1025, "one member row per receipt");
});

test("appending ONE receipt to a 1,024-receipt system writes one receipt (plus its 2 results); an identical save and a rock-only change write none; cost does not grow with the history", t => {
  const f = setup(t);
  save(1, doc(1, { receipts: 1024 })); save(2, doc(2, { receipts: 16 }));
  let before = [f.tx(), f.rext(), f.ext()];
  save(1, doc(1, { receipts: 1024 }));
  assert.deepEqual([f.tx() - before[0], f.rext() - before[1], f.ext() - before[2]], [0, 0, 0], "an IDENTICAL save writes no receipt member, no receipt fragment, no system fragment");
  before = [f.tx(), f.rext(), f.ext()];
  const rockOnly = doc(1, { receipts: 1024, changedRock: 900007 });
  save(1, rockOnly);
  assert.deepEqual([f.tx() - before[0], f.rext() - before[1], f.ext() - before[2]], [0, 0, 0], "a rock-only change writes no receipt row");
  assert.deepEqual(f.read(1), rockOnly);
  before = [f.tx(), f.rext(), f.ext()];
  const grown = doc(1, { receipts: 1025, changedRock: 900007 });
  save(1, grown);
  assert.deepEqual([f.tx() - before[0], f.rext() - before[1]], [1, 1], "ONE new receipt member + its one fragment row (results ride inside the member JSON)");
  assert.equal(f.ext() - before[2], 0, "the extension fragment (moonBelts) is untouched");
  assert.deepEqual(f.read(1), grown);
  // relative cost, same run: appending to a 1,024-history vs a 16-history
  const append = (sys, n) => { const d = doc(sys, { receipts: n + 1, changedRock: 900008 }); return ms(() => save(sys, d)); };
  // best-of-7 per side: one stalled sample (GC / a loaded CPU in the parallel full set, seen 106 ms vs 2 ms) cannot decide a ratio check;
  // a real whole-fragment rewrite is slow in EVERY sample, so the 4x+20 ms bound is unchanged and still bites.
  const N = 7, bigMs = [], smallMs = [];
  for (let i = 0; i < N; i++) { bigMs.push(append(1, 1025 + i)); smallMs.push(append(2, 16 + i)); }
  const big = Math.min(...bigMs), small = Math.min(...smallMs);
  assert.ok(big < small * 4 + 20, `append to 1,024 history ${big.toFixed(1)} ms vs 16 history ${small.toFixed(1)} ms (whole-fragment rewrite is ~60x)`);
});

test("a rock change and a new receipt in ONE batch are both-or-neither (one transaction); a batch with an invalid second row leaves the first system untouched", t => {
  const f = setup(t);
  const base = doc(1, { receipts: 3 });
  save(1, base);
  const both = doc(1, { receipts: 4, changedRock: 900003 });
  save(1, both);
  assert.deepEqual(f.read(1), both, "rock change + new receipt landed together");
  const bad = doc(2, { receipts: 2 }); bad.entities["900000"].entityID = 5;   // violates CHECK (entity_id IS NULL OR member_key = CAST(entity_id AS TEXT))
  const next = doc(1, { receipts: 5, changedRock: 900004 });
  assert.throws(() => sqliteStore.applyDirectBatch("miningRuntimeState", [[keyOf(1), JSON.stringify(next)], [keyOf(2), JSON.stringify(bad)]], []));
  assert.deepEqual(f.read(1), both, "the whole batch rolled back: neither the rock change nor the receipt of system 1 landed");
});

test("D3: the receipt map keeps its key ORDER through save + load: 1,024 history + prune of the oldest + append stays deep-equal, in order", t => {
  const f = setup(t);
  const d = doc(1, { receipts: 1024 });
  save(1, d);
  const entries = Object.entries(d.virtualMiningTransactions).slice(1);
  entries.push(["tx-1024", receipt(1024, 1)]);
  const next = { ...d, virtualMiningTransactions: Object.fromEntries(entries) };
  save(1, next);
  const back = f.read(1);
  assert.deepEqual(back, next);
  assert.deepEqual(Object.keys(back.virtualMiningTransactions), Object.keys(next.virtualMiningTransactions), "member order = insertion order (oldest first)");
  assert.equal(f.rows(), 1024);
});

test("a pruned receipt leaves no member row; replaying an existing transactionID reads the same stored receipt", t => {
  const f = setup(t);
  const d = doc(1, { receipts: 6 });
  save(1, d);
  const pruned = { ...d, virtualMiningTransactions: Object.fromEntries(Object.entries(d.virtualMiningTransactions).slice(2)) };
  save(1, pruned);
  assert.equal(f.rows(), 4, "the two oldest receipts are gone");
  assert.deepEqual(f.read(1), pruned);
  assert.deepEqual(f.read(1).virtualMiningTransactions["tx-2"], receipt(2, 1), "the oldest KEPT receipt reads back exactly (replay compares requestFingerprint)");
});

test("BITE (R27 3): with NO digests (what memberDigests OFF amounts to) the same append rewrites the whole history - the counter row above would be red", t => {
  const f = setup(t);
  save(1, doc(1, { receipts: 1024 }));
  const before = f.tx();
  const writer = new Database(f.dbPath);
  try {
    // the typed write WITHOUT subtree_digests: every part of the row is rewritten (the trigger cannot prove any member unchanged)
    writer.prepare('INSERT INTO "miningRuntimeState"(key, json) VALUES (?, jsonb(?))').run(keyOf(1), JSON.stringify(doc(1, { receipts: 1025, changedRock: 900007 })));
  } finally { writer.close(); }
  assert.ok(f.tx() - before >= 1000, `no digests: ${f.tx() - before} receipt members rewritten (with digests: 1)`);
  assert.deepEqual(f.read(1), doc(1, { receipts: 1025, changedRock: 900007 }), "and it still reads back equal");
});
