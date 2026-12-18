"use strict";

// Port 261126.2: subtree-digest plan for miningRuntimeState systems (R23/coord spec 28 Nov).
// One mined rock in a 500-rock system must rewrite that rock's rows only; belts likewise.
// Counts are statements that really wrote: AFTER INSERT triggers on mining_resources,
// mining_belt_generations and the extension fragment table count into a ledger table.
// Mutant: the same save WITHOUT digests (what a store with no plan sends) rewrites all 500.
// Round trip: after every incremental save the system reads back equal to the saved document.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { hasSubtreeDigests, subtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");

const KEY = `systems\u001f30000142`;
const ROCKS = 500;

function rock(id, extra = {}) {
  return { version: 1, revision: 0, entityID: id, visualTypeID: 17428, beltID: 40000001, fieldStyleID: "s", siteInstanceID: 0,
    resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1,
    originalQuantity: 5000, remainingQuantity: 5000, originalRadius: 10, updatedAtMs: 1764300000000, ...extra };
}

function belt(id, seed) {
  return { version: 2, source: "composition", sourceSha256: "ab", fieldSeed: seed, fieldStyleID: "s", geometryRngSkip: 3, typeIDs: [1230],
    fieldOrigin: { x: 1, y: 2, z: 3 }, fieldProfile: { count: 3, authoredCount: 3, multiBeltOrbit: false } };
}

function systemDoc() {
  const entities = {};
  for (let i = 0; i < ROCKS; i += 1) entities[String(900000 + i)] = rock(900000 + i);
  return { entities, belts: { 40000001: belt(1, 11), 40000002: belt(2, 22) }, moonBelts: { 1: { deposits: [] } } };
}

const scratchDirs = [];
test.after(() => { for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function open() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "mdigest-"));
  scratchDirs.push(dir);
  const db = new Database(path.join(dir, "s.sqlite"));
  db.pragma("foreign_keys = ON");
  installRuntimeTable(db, "miningRuntimeState", "miningSchemas.js");
  db.exec(`CREATE TABLE ledger (name TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0);
    INSERT INTO ledger(name) VALUES ('rock'), ('belt'), ('fragment');
    CREATE TRIGGER count_rock AFTER INSERT ON mining_resources BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'rock'; END;
    CREATE TRIGGER count_belt AFTER INSERT ON mining_belt_generations BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'belt'; END;
    CREATE TRIGGER count_fragment AFTER INSERT ON mining_state_documents BEGIN UPDATE ledger SET n = n + 1 WHERE name = 'fragment'; END;`);
  return db;
}

function counts(db) {
  return Object.fromEntries(db.prepare("SELECT name, n FROM ledger").all().map(r => [r.name, r.n]));
}

function save(db, doc, { digests = true } = {}) {
  const json = JSON.stringify(doc);
  const before = counts(db);
  // The store's own statements (sqliteStore.js:1105): jsonb(?) for the document and the digests.
  if (digests) {
    db.prepare('INSERT INTO "miningRuntimeState"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))')
      .run(KEY, json, subtreeDigests("miningRuntimeState", KEY, json));
  } else {
    db.prepare('INSERT INTO "miningRuntimeState"(key, json) VALUES (?, jsonb(?))').run(KEY, json);
  }
  const after = counts(db);
  return { rock: after.rock - before.rock, belt: after.belt - before.belt, fragment: after.fragment - before.fragment };
}

function readBack(db) {
  return JSON.parse(db.prepare('SELECT json FROM "miningRuntimeState" WHERE key = ?').get(KEY).json);
}

test("the store registers a digest plan for miningRuntimeState", () => {
  assert.equal(hasSubtreeDigests("miningRuntimeState"), true);
  const digests = JSON.parse(subtreeDigests("miningRuntimeState", KEY, JSON.stringify(systemDoc())));
  assert.ok(digests["entities/900000"] && digests["belts/40000001"], "per-member digests present");
  assert.equal(subtreeDigests("miningRuntimeState", "systems", "{}"), null, "the group wrapper row has no digests");
});

test("first save writes everything; one changed rock rewrites exactly that rock", () => {
  const db = open();
  const doc = systemDoc();
  assert.equal(save(db, doc).rock, ROCKS);
  assert.deepStrictEqual(readBack(db), doc);
  doc.entities["900123"].remainingQuantity = 4200;
  const wrote = save(db, doc);
  assert.equal(wrote.rock, 1, "one rock row rewritten");
  assert.equal(wrote.belt, 0, "no belt row rewritten");
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("an LU extension key change on one rock rewrites that rock and its fragment only (the unchanged system fragment is skipped)", () => {
  const db = open();
  const doc = systemDoc();
  save(db, doc);
  doc.entities["900007"].resourceGeneration = 2;
  const wrote = save(db, doc);
  assert.equal(wrote.rock, 1);
  assert.equal(wrote.fragment, 1, "that rock's fragment only: the UNCHANGED system-level fragment (moonBelts, receipts) is skipped by its digest (extdigest, blocker 12)");
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("added and removed rocks and belts: only the new and changed members are written, removed ones are gone", () => {
  const db = open();
  const doc = systemDoc();
  save(db, doc);
  delete doc.entities["900001"];
  doc.entities["999999"] = rock(999999);
  doc.entities["900002"].remainingQuantity = 1;
  doc.belts["40000002"].fieldSeed = 23;
  delete doc.belts["40000001"];
  const wrote = save(db, doc);
  assert.equal(wrote.rock, 2, "the new rock + the changed rock");
  assert.equal(wrote.belt, 1, "the changed belt");
  assert.deepStrictEqual(readBack(db), doc);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mining_resources").get().n, ROCKS);
  assert.equal(db.prepare("SELECT count(*) AS n FROM mining_belt_generations").get().n, 1);
  db.close();
});

test("bite: the same one-rock change saved without digests (no plan) rewrites all 500 rocks", () => {
  const db = open();
  const doc = systemDoc();
  save(db, doc);
  doc.entities["900123"].remainingQuantity = 4200;
  const wrote = save(db, doc, { digests: false });
  assert.equal(wrote.rock, ROCKS);
  assert.deepStrictEqual(readBack(db), doc);
  db.close();
});

test("control: a changed rock is never skipped (its new value is read back)", () => {
  const db = open();
  const doc = systemDoc();
  save(db, doc);
  doc.entities["900050"].originalRadius = 11;
  const wrote = save(db, doc);
  assert.equal(wrote.rock, 1);
  assert.equal(readBack(db).entities["900050"].originalRadius, 11);
  db.close();
});

test("no orphan extension fragments after incremental saves; a member key with a quote is rewritten, not an error", () => {
  const db = open();
  const doc = systemDoc();
  save(db, doc);
  doc.entities["900010"].resourceGeneration = 5;
  delete doc.entities["900011"];
  doc.entities['odd"key'] = rock(1, { entityID: null });
  save(db, doc);
  doc.entities['odd"key'].remainingQuantity = 2;
  const wrote = save(db, doc);
  assert.equal(wrote.rock, 1, "the quoted key is always rewritten, nothing else");
  assert.deepStrictEqual(readBack(db), doc);
  const fragments = db.prepare("SELECT count(*) AS n FROM mining_state_documents").get().n;
  const owners = ["mining_systems_extensions", "mining_resources_extensions", "mining_belt_generations_extensions"]
    .map(table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n).reduce((a, b) => a + b, 0);
  assert.equal(fragments, owners, "every fragment document belongs to a live owner row");
  db.close();
});

test("timing row (reported, bounded): a 1-rock save in a 500-rock system is faster with digests than without", () => {
  const db = open();
  const doc = systemDoc();
  save(db, doc);
  const timeSaves = digests => {
    const times = [];
    for (let i = 0; i < 15; i += 1) {
      doc.entities["900100"].remainingQuantity -= 1;
      const start = process.hrtime.bigint();
      save(db, doc, { digests });
      times.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    return times.sort((a, b) => a - b)[7];
  };
  const withDigests = timeSaves(true);
  const without = timeSaves(false);
  console.log(`# timing 1-rock save in ${ROCKS}-rock system: digests ${withDigests.toFixed(2)} ms, none ${without.toFixed(2)} ms (median of 15)`);
  // The saves above and the '# timing' line always run and print. The ratio assert is load-sensitive (a saturated machine slowed BOTH paths
  // 10-20x once), so it is only judged in the exclusive window (LU_TIMING_ROWS=1); anywhere else it is NOT MEASURED, never a pass.
  if (process.env.LU_TIMING_ROWS === "1") assert.ok(withDigests < without * 0.8, `no clear gain: ${withDigests} vs ${without}`);
  else console.log("MINING-DIGEST-TIMING NOT MEASURED: the ratio assert runs only in the exclusive window (LU_TIMING_ROWS=1)");
  db.close();
});
