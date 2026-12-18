"use strict";

// Blocker 12 (steady mining saves 11-27 s, body not commit): the per-member change test of a map child (a mining system's
// rocks) must be a SET lookup, not a `digests ->> path` JSONB scan per rock (O(N^2) per row). Real store write path
// (sqliteStore.applyDirectBatch). RELATIVE speed rows only (R26: this runs on a shared slot): the identical-save cost of a
// 16,000-rock system against a 4,000-rock one in the SAME run - linear is ~4x, the old ->> form is ~16x - plus loose sanity caps.
// The rows CHANGE one rock per save: an identical save is skipped whole by the part digest and never runs the member test (the G1-B bench showed
// identical 6x8000 = 37 ms/row but 1 changed rock = ~3 s/row).
// The absolute '< 250 ms' bar belongs to the quiet bench / G3b. Bite: the same file on the parent commit (old ->> form).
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

const rock = (id, remaining = 5000) => ({ version: 1, revision: 0, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s",
  siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore",
  unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: remaining, originalRadius: 10, updatedAtMs: 1764300000000 });
const doc = (rocks, changedID = null) => { const entities = {};
  for (let i = 0; i < rocks; i += 1) entities[String(900000 + i)] = rock(900000 + i, 900000 + i === changedID ? 4989 : 5000);
  return { entities, belts: {}, moonBelts: {} }; };
const ms = fn => { const t0 = performance.now(); fn(); return performance.now() - t0; };

function setup(t, key) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "member-set-"));
  const dbPath = path.join(dir, "store.sqlite");
  const seed = new Database(dbPath);
  seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`); seed.pragma("foreign_keys = ON");
  installRuntimeTable(seed, "miningRuntimeState", "miningSchemas.js");
  seed.exec(`CREATE TABLE ledger (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0); INSERT INTO ledger VALUES ('rock', 0);
    CREATE TRIGGER count_rock AFTER INSERT ON mining_resources BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'rock'; END;`);
  seed.close();
  sqliteStore.init(dbPath);
  const reader = new Database(dbPath, { readonly: true });
  t.after(() => { reader.close(); sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { rocks: () => reader.prepare("SELECT n FROM ledger WHERE name = 'rock'").get().n,
    read: () => JSON.parse(reader.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(key).json) };
}
const save = (key, d) => sqliteStore.applyDirectBatch("miningRuntimeState", [[key, JSON.stringify(d)]], []);

test("a 16,000-rock system: identical save rewrites no rock, one changed rock rewrites exactly one, reads back equal", t => {
  const KEY = "systems\u001f30000777", f = setup(t, KEY);
  const full = doc(16000);
  save(KEY, full);
  assert.equal(f.rocks(), 16000, "first save inserts every rock once");
  const before = f.rocks();
  const identicalMs = ms(() => save(KEY, full));
  assert.equal(f.rocks() - before, 0, "an identical save rewrites no rock");
  const changed = doc(16000, 900250), mid = f.rocks();
  const oneMs = ms(() => save(KEY, changed));
  assert.equal(f.rocks() - mid, 1, "exactly the changed rock's row was rewritten");
  assert.deepEqual(f.read(), changed, "reads back equal");
  assert.ok(identicalMs < 20000 && oneMs < 20000, `sanity cap: identical ${identicalMs.toFixed(0)} ms, one rock ${oneMs.toFixed(0)} ms`);
});

test("one-changed-rock save cost is ~linear in the rock count: 16,000 vs 4,000 rocks is not ~16x (same run)", t => {
  const cost = n => {
    const key = `systems\u001f3000${n}`, f = setup(t, key);
    save(key, doc(n));
    // each run changes ANOTHER rock, so every save really runs the member change test (never the whole-part skip)
    return Math.min(...[1, 2, 3].map(i => { const d = doc(n, 900000 + i * 7); return ms(() => save(key, d)); }));
  };
  const small = cost(4000), large = cost(16000), ratio = large / Math.max(small, 1);
  assert.ok(ratio < 8, `1 changed rock: ${small.toFixed(0)} ms at 4,000 rocks, ${large.toFixed(0)} ms at 16,000 = ${ratio.toFixed(1)}x (linear ~4x, quadratic ~16x)`);
});
