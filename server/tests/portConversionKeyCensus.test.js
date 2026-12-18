"use strict";

// R26 R1 (28 Nov): code census of top-level keys LU writes, so the converter cannot stop on the NEXT key
// (G1-A batch stopped on miningRuntimeState[moonBeltClock] after a unit accept built from knowledge, not a census).
//  1. The census of write paths in server/src (tools/xeve-port/writer-census.js) equals the pinned list
//     fixtures/luTopLevelWriters.json: a new writer key is red until it is classified there.
//  2. Every typed:<table> key has a root in that table's typed schema (a `when` that accepts the key as a row
//     key, or as a group row key<SEP>id). Plus the _splitStorage manifest key for every createRuntimeStore table.
// LIMITS (R26 F2): a TRIPWIRE, not a proof. It reads literal paths only: writers under gameStore/ and tests/ are not
// scanned, template paths ('/${key}'), computed keys and whole-root writes ('/') are invisible; table attribution needs
// a string constant of a typed table in the same file (a file naming exactly one typed table is attributed to it, else
// "other"). The decisive gate is the counts-only world sweep (g1-convert-sweep.js) plus G3b/live smoke.
// Bites: census with an extra fake writer -> pin red; the mining schema without the moonBeltClock root -> coverage red.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const { census } = require("../../tools/xeve-port/writer-census");
const TREE = path.join(__dirname, "../..");
const pinned = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/luTopLevelWriters.json"), "utf8"));

// typed table -> roots [{when}] captured while the schema generator runs. Once per process: the schema modules keep the
// first nestedRecordSchema wrapper they loaded, so a second capture would record nothing.
let capturedOnce = null;
function rootsByTable() {
  if (capturedOnce) return capturedOnce;
  const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
  const captured = {};
  const original = nested.nestedRecordSchema;
  nested.nestedRecordSchema = (view, roots, options) => { captured[view] = roots; return original(view, roots, options); };
  const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
  const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
  for (const [table, file] of TYPED_TABLES) {
    const db = new Database(":memory:");
    try { installRuntimeTable(db, table, file); } catch { /* generator output is what we read */ }
    db.close();
  }
  nested.nestedRecordSchema = original;
  capturedOnce = captured;
  return captured;
}

function accepts(db, roots, key) {
  const group = `${key}\u001f1`;
  return roots.some(root => [key, group].some(candidate => {
    const sql = `SELECT (${String(root.when).replaceAll("NEW.key", "?")}) AS hit`;
    const bound = (sql.match(/\?/g) || []).length;
    return db.prepare(sql).get(...Array(bound).fill(candidate)).hit === 1;
  }));
}

function uncovered(entries, captured) {
  const db = new Database(":memory:");
  const missing = [];
  for (const [id, kind] of Object.entries(entries)) {
    if (!kind.startsWith("typed:")) continue;
    const table = kind.slice(6);
    const key = id.split(":").pop();
    if (!captured[table]) continue; // table installs from a plain SQL file (no nested roots): not census-able here
    if (!accepts(db, captured[table], key)) missing.push(`${table}:${key} (${id})`);
  }
  db.close();
  return missing;
}

test("pin: the code census equals the pinned writer list (a new writer key goes red until classified)", () => {
  assert.deepEqual(census(TREE), pinned);
});

test("every typed table key LU code writes has a root in the typed schema", () => {
  const captured = rootsByTable();
  assert.deepEqual(uncovered(pinned, captured), []);
  const { declarations } = require("../src/gameStore/runtimeStoreDeclarations");
  const db = new Database(":memory:");
  for (const table of Object.keys(declarations)) {
    assert.ok(captured[table] && accepts(db, captured[table], "_splitStorage"), `${table}: _splitStorage manifest root`);
  }
  db.close();
});

test("bite: a new writer key is caught by the pin", () => {
  const withFake = { ...census(TREE), "services/fake/fakeWriter.js:luNewClock": "typed:miningRuntimeState" };
  assert.notDeepEqual(withFake, pinned);
});

test("bite: dropping a root (moonBeltClock) is caught by the coverage check", () => {
  const captured = rootsByTable();
  const mutated = { ...captured, miningRuntimeState: captured.miningRuntimeState.filter(root => !String(root.when).includes("moonBeltClock")) };
  const missing = uncovered(pinned, mutated);
  assert.ok(missing.some(entry => entry.startsWith("miningRuntimeState:moonBeltClock")), missing.join(", "));
});
