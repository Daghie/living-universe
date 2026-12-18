"use strict";

// The gameStore table-ownership guard.
//
// tableOwnership.js has said since Phase 0 that it is "consumed by the ownership
// guard test (Phase 0 / 0.D, live/green)" and that "the guard test only enforces
// COMPLETENESS (every real table is classified) and NO-STALE (no entry for a
// non-existent table)". No such test existed, so the map could drift and nothing
// said so. This is that guard, and it enforces exactly what the header claims --
// completeness and no-stale, never the correctness of a domain label.
//
// The strong invariant is in-tree and needs no world: the header states a table
// is runtime "iff it is in gameStore's SQLITE_TABLES set", and both halves of
// that iff are checked below. The static half needs a generated store to compare
// against, so it skips on a bare checkout rather than half-passing.

// Must precede every product import: gameStore refuses to load in a node:test
// process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const ownership = require(path.join(repoRoot, "server/src/gameStore/tableOwnership"));
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));

const SQLITE_TABLES = new Set(gameStore._sqliteTables);

// There is no allowlist. There was one -- the three family-estate tables were
// runtime state persisted as per-table JSON and classified nowhere, so the sweep
// below carried them by name (2026-08-28-estate-tables-are-unclassified). They
// were migrated into SQLITE_TABLES and classified `service:estate` on
// 2026-08-28 and the list went with them. If a table needs to be exempted again,
// the honest thing is to add the set back rather than to narrow a case, because
// a named exemption is readable and a narrowed assertion is not.

// The generated world store. This is what the sweep compares against, and it is
// the thing a bare checkout does not have -- the test process's own store root
// is a throwaway scratch directory and never stands in for it.
const WORLD_DATA_DIR = path.join(repoRoot, "_local/gameStore/data");

// A handful of static tables are checked into the tree instead of generated, so
// this directory contributes names but never decides whether the sweep can run.
const IN_TREE_DATA_DIR = path.join(repoRoot, "server/src/gameStore/data");

// The third home, and the one this sweep used to miss. DatabaseCreator ships 32
// static tables in git; seedStaticTables.js copies any of them a store lacks.
// Most are in the creator's REQUIRED_TABLES and so land in every generated
// store, which is why looking only at the store above worked for so long -- but
// `stationDockingPlacements` is not required. It is generator *input*, read
// through readStaticTableOverride at tools/DatabaseCreator/database-creator.js:898
// and folded into the `stations` table, so no store ever holds a table by that
// name and the sweep called a correct classification stale
// (2026-09-07, issue #111). Its data is on disk and in git; this is where.
const SHIPPED_STATIC_TABLE_DIR = path.join(repoRoot, "tools/DatabaseCreator/staticTables");

function readTableNames(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  return entries.map((entry) =>
    entry.isDirectory() ? entry.name : entry.name.replace(/\.json$/, ""),
  );
}

function tablesPresentOnDisk() {
  const world = readTableNames(WORLD_DATA_DIR);
  if (world === null) {
    return { present: new Set(), worldStorePresent: false };
  }
  const present = new Set(world);
  for (const dir of [IN_TREE_DATA_DIR, SHIPPED_STATIC_TABLE_DIR]) {
    for (const name of readTableNames(dir) || []) {
      present.add(name);
    }
  }
  return { present, worldStorePresent: true };
}

// ── COMPLETENESS ─────────────────────────────────────────────────────

test("every SQLite-backed table carries a classification", () => {
  const unclassified = [...SQLITE_TABLES].filter((table) => !ownership.isClassified(table));
  assert.deepEqual(
    unclassified,
    [],
    `unclassified SQLite tables -- add them to tableOwnership.js: ${unclassified.join(", ")}`,
  );
});

test("every SQLite-backed table is classified runtime, not static", () => {
  const misfiled = [...SQLITE_TABLES].filter(
    (table) => ownership.isClassified(table) && !ownership.isRuntimeTable(table),
  );
  assert.deepEqual(
    misfiled,
    [],
    `SQLite-backed tables classified static: ${misfiled.join(", ")}`,
  );
});

test("every runtime classification is SQLite-backed", () => {
  // The other half of the header's iff. A runtime table missing from
  // SQLITE_TABLES persists as JSON, which is the 2026-06-25 backfill's whole
  // subject -- so this going red means either the table needs migrating or the
  // header's claim needs retiring.
  const notSqlite = ownership
    .listTables()
    .filter((table) => ownership.isRuntimeTable(table) && !SQLITE_TABLES.has(table));
  assert.deepEqual(
    notSqlite,
    [],
    `runtime tables that are not SQLite-backed: ${notSqlite.join(", ")}`,
  );
});

test("every classification declares a tier the map defines", () => {
  const tiers = new Set(Object.values(ownership.TIERS));
  const confidences = new Set(Object.values(ownership.CONFIDENCE));
  for (const table of ownership.listTables()) {
    const entry = ownership.getTableOwnership(table);
    assert.equal(entry.table, table, `${table} entry has a mismatched table key`);
    assert.ok(tiers.has(entry.tier), `${table} has unknown tier "${entry.tier}"`);
    assert.ok(
      confidences.has(entry.confidence),
      `${table} has unknown confidence "${entry.confidence}"`,
    );
    // A runtime table with no domain cannot be routed to an owning node, which
    // is the entire purpose of the map.
    if (entry.tier === ownership.TIERS.RUNTIME) {
      assert.ok(
        typeof entry.domain === "string" && entry.domain.trim() !== "",
        `${table} is runtime with no owning domain`,
      );
    }
  }
});

test("no table is left flagged for review", () => {
  // `review` means "runtime-persisted, owner not confidently attributed". The
  // map is meant to be empty of them; one appearing is a human pass owed.
  assert.deepEqual(ownership.listForReview(), []);
});

// ── NO-STALE, and the world-store sweep ──────────────────────────────

test("every classified static table has data somewhere", () => {
  const { present, worldStorePresent } = tablesPresentOnDisk();
  if (!worldStorePresent) {
    // A bare checkout has no generated world. Reporting unavailable beats
    // asserting against an empty set and calling it green.
    console.log(`skip: no generated world store at ${WORLD_DATA_DIR}`);
    return;
  }
  // Port 261126.2: stock still classifies `stationDockingPlacements` (a retired build input, kept "for legacy local-data
  // inventories") but ships no data for it since 261126.2 (VERIFIED: git ls-tree stock-261126.2 has no such file). It is
  // exempt by name; any other classified static table without data still fails.
  const RETIRED_NO_DATA = new Set(["stationDockingPlacements"]);
  const missing = ownership
    .listTables()
    .filter((table) => !ownership.isRuntimeTable(table) && !present.has(table) && !RETIRED_NO_DATA.has(table));
  assert.deepEqual(
    missing,
    [],
    `static tables classified with no data on disk (stale entries?): ${missing.join(", ")}`,
  );
});

test("no table with data on disk is unclassified", () => {
  // All three sources, not just the generated store: a static table shipped in
  // git is as real as a generated one, and going unclassified is what
  // researchFieldAuthority did (#111). It still gates on the world store,
  // because a bare checkout would otherwise sweep the shipped tables alone and
  // report a partial pass as a whole one.
  const { present, worldStorePresent } = tablesPresentOnDisk();
  if (!worldStorePresent) {
    console.log(`skip: no generated world store at ${WORLD_DATA_DIR}`);
    return;
  }
  const unclassified = [...present]
    .filter((table) => !ownership.isClassified(table))
    .sort();
  assert.deepEqual(
    unclassified,
    [],
    `tables with data on disk and no classification: ${unclassified.join(", ")}`,
  );
});
