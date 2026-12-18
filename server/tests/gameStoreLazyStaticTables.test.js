"use strict";

// preloadAll used to parse every table under the data directory into the store cache, including
// three static tables nothing reads through the store: dungeonAuthority and dungeonClientContent
// (their readers parse the file themselves) and typeDogma (referenceData normalizes its own copy).
// The dungeonAuthority copy alone was ~200 MB of heap. They load on first read instead, which
// every table already did when preloadAll had not run.

require("./helpers/testEnv")();

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const database = require("../src/gameStore");
const ownership = require("../src/gameStore/tableOwnership");
const log = require("../src/utils/logger");

const dataDir = process.env.EVEJS_GAMESTORE_DATA_DIR;

function writeTable(table, payload) {
  const dir = path.join(dataDir, table);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(payload));
}

const LAZY = ["dungeonAuthority", "dungeonClientContent", "typeDogma"];

test("the lazily loaded tables are static-tier tables, not runtime state", () => {
  for (const table of LAZY) {
    assert.equal(ownership.getTableOwnership(table).tier, ownership.TIERS.STATIC, table);
    assert.equal(database._sqliteTables.has(table), false, table);
  }
});

test("preloadAll leaves them on disk, and a read loads them on first use", () => {
  writeTable("dungeonAuthority", { version: 1, templatesByID: { a: { templateID: "a" } } });
  writeTable("dungeonClientContent", { schema: "evejs.dungeon-client-content.v1", templatesByID: {} });
  writeTable("typeDogma", { typesByTypeID: { "587": { typeID: 587 } } });
  writeTable("shipTypes", { ships: [{ shipTypeID: 587 }] });

  const warnings = [];
  const realWarn = log.warn;
  log.warn = (line) => { warnings.push(String(line)); };
  try {
    database.preloadAll();
    assert.deepEqual(warnings, [], "boot must not warn: the lazy tables are skipped on purpose");
    runReads();
  } finally {
    log.warn = realWarn;
  }

  // A load after preloadAll means a new reader went through the store: one WARN per table naming
  // the table and the first caller line outside gameStore, never a repeat.
  assert.equal(warnings.length, LAZY.length, warnings.join("\n"));
  for (const table of LAZY) {
    const line = warnings.filter((w) => w.includes(`'${table}'`));
    assert.equal(line.length, 1, `${table}: ${warnings.join("\n")}`);
    assert.match(line[0], /loaded through the store after preloadAll/);
    assert.match(line[0], /gameStoreLazyStaticTables\.test\.js/, "names the caller");
  }
  database.read("dungeonAuthority", "/templatesByID/a");
  assert.equal(warnings.length, LAZY.length, "a second read does not warn again");
});

function runReads() {
  assert.equal(database._isTableCachedForTests("shipTypes"), true, "ordinary tables still preload");
  for (const table of LAZY) {
    assert.equal(database._isTableCachedForTests(table), false, `${table} was preloaded`);
  }

  const dungeon = database.read("dungeonAuthority", "/templatesByID/a");
  assert.deepEqual(dungeon, { success: true, errorMsg: null, data: { templateID: "a" } });
  assert.equal(database._isTableCachedForTests("dungeonAuthority"), true);
  assert.deepEqual(database.read("typeDogma", "/typesByTypeID/587/typeID").data, 587);
  assert.equal(database.read("dungeonClientContent", "/schema").data, "evejs.dungeon-client-content.v1");
  for (const table of LAZY) {
    assert.equal(database._isTableCachedForTests(table), true, `${table} did not load on read`);
  }
}
