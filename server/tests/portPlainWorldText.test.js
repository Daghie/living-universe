"use strict";

// Port 261223.2: a world played in plain EveJS (stock 261223.2) cannot be taken over by LU yet. The server refused it
// with "no such table: main.mining_cargo_prior_resources_extensions"; it is refused at the same step, but now says why.
// A new LU world and a 1.0.2 world open as before, and any other failure keeps its own text.

require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const crypto = require("node:crypto"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const Database = require("better-sqlite3");
const SCHEMA = path.join(__dirname, "../src/gameStore/shared-schema");
const { installSharedSchema } = require(path.join(SCHEMA, "install"));
const { applySharedSchemaUpgrades } = require(path.join(SCHEMA, "upgrades"));
const { miningSchemas } = require(path.join(SCHEMA, "miningSchemas"));
const { corporationRuntimeSchema } = require(path.join(SCHEMA, "corporationRuntimeSchema"));
const corporationSqlBeforeMedalAwards = require("./helpers/corporationSqlBeforeMedalAwards");
const STOCK = require("./fixtures/stock261223MiningCargoTables.json");

const SENTENCE = "LU needs a new world. A world already played in plain EveJS cannot be taken over yet; " +
  "the server stops and leaves it unchanged. Planned for 1.0.4.1.";

function withStore(run) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "plain-world-"));
  const file = path.join(dir, "gamestore.sqlite");
  const db = new Database(file);
  try {
    installSharedSchema(db);
    return run(db, file);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// Takes every table, view and trigger of one domain out of the store.
function dropDomain(db, schemaSql) {
  const reference = new Database(":memory:");
  reference.exec(schemaSql);
  const objects = reference.prepare("SELECT type, name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid DESC").all();
  reference.close();
  db.pragma("foreign_keys = OFF");
  for (const kind of ["trigger", "view", "table"]) {
    for (const { type, name } of objects) if (type === kind) db.exec(`DROP ${kind.toUpperCase()} IF EXISTS "${name}"`);
  }
}
// LU's mining cargo tables out, stock's in: what a plain world has there.
function makePlain(db) {
  dropDomain(db, miningSchemas.miningCargoCommits());
  for (const sql of STOCK.tables) db.exec(sql);
}
// As the store opens: every step inside one transaction (sqliteStore.js initializePersistenceSchema).
const open = db => db.transaction(() => applySharedSchemaUpgrades(db, Database)).immediate();
const sha = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const layout = db => db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();

test("a world played in plain EveJS is refused with LU's sentence, and the save file is unchanged", () => withStore((db, file) => {
  makePlain(db);
  const before = layout(db), bytes = sha(file);
  assert.throws(() => open(db), (error) => {
    assert.equal(error.message, SENTENCE);
    assert.equal(error.code, "LU_PLAIN_EVEJS_WORLD");
    assert.match(error.cause.message, /^no such table: (main\.)?mining_cargo_/, "the old error is kept as the cause");
    return true;
  });
  assert.deepEqual(layout(db), before);
  assert.equal(sha(file), bytes, "not one byte written");
}));

test("a new LU world opens, twice", () => withStore((db) => {
  assert.equal(open(db).miningCargoCustodyColumns, false);
  const before = layout(db);
  open(db);
  assert.deepEqual(layout(db), before);
}));

test("an LU 1.0.2 world opens and takes stock's medal step", () => withStore((db) => {
  dropDomain(db, corporationRuntimeSchema());
  db.exec(corporationSqlBeforeMedalAwards());
  const steps = open(db);
  assert.equal(steps.pendingMedalAwardTables, true, "it was the older layout");
  assert.equal(steps.miningCargoCustodyColumns, false);
}));

test("another failure in the same step keeps its own text", () => {
  const { applyLuUpgrades } = require(path.join(SCHEMA, "luUpgrades"));
  for (const message of ["disk I/O error", "no such table: main.inventory_items", "no such table: mining_cargo_commits"]) {
    withStore((db) => {
      const own = new Error(message);
      const step = (_db, _Database, table) => { if (table === "mining_cargo_commits") throw own; return false; };
      const stock = { addColumns: step, addColumnsByTable: () => false, addTables: () => false, tableColumns: () => new Set() };
      assert.throws(() => applyLuUpgrades(db, Database, stock), error => error === own, message);
    });
  }
});
