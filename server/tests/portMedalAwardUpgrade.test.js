"use strict";

// Port 261223.2: stock's one-way step for paid medal awards (shared-schema/upgrades.js addPendingMedalAwards) adds two
// tables and a column and moves the saved property bits of every medal book up by one. A second shift, or a missing
// one, loses the medals of every corporation. The step runs inside the one transaction the store opens with
// (sqliteStore.js initializePersistenceSchema), so a kill must leave the old layout whole.

require("./helpers/testEnv")({ isolate: false });
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path");
const Database = require("better-sqlite3");
const SCHEMA = path.join(__dirname, "../src/gameStore/shared-schema");

const KEY = "corporations\u001f98000001";
const MEDALS = {
  medals: { 7: { medalID: 7, ownerID: 98000001, creatorID: 140000001, title: "Ore", description: "first haul", status: 1,
    createDateTime: "134000000000000000", graphics: [] } },
  recipientsByMedalID: { 7: [{ medalID: 7, characterID: 140000002, issuerID: 140000001, reason: "haul",
    date: "134000000000000000" }] },
};
const DOCUMENT = { version: 1, medals: MEDALS };

// The layout LU 1.0.2 (stock 261130.2) saved: the same generator without the pending-award children.
const oldLayoutSql = require("./helpers/corporationSqlBeforeMedalAwards");

function oldStore() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(oldLayoutSql());
  db.prepare("INSERT INTO corporationRuntime (key, json) VALUES (?, jsonb(?))").run(KEY, JSON.stringify(DOCUMENT));
  return db;
}
const saved = db => JSON.parse(db.prepare("SELECT json FROM corporationRuntime WHERE key = ?").pluck().get(KEY));
const masks = db => db.prepare("SELECT property_mask FROM corp_runtime_medal_books").pluck().all();
const layout = db => db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();
const upgrade = db => require(path.join(SCHEMA, "upgrades")).applySharedSchemaUpgrades(db, Database).pendingMedalAwardTables;

test("a 1.0.2 medal book keeps its medals and recipients, and the bits move exactly once", () => {
  const db = oldStore();
  const [mask] = masks(db);
  assert.ok(mask > 0, "the book was saved with property bits");
  assert.deepEqual(saved(db), DOCUMENT);
  assert.equal(db.transaction(() => upgrade(db)).immediate(), true, "the first open runs the step");
  assert.deepEqual(masks(db), [mask << 1]);
  assert.deepEqual(saved(db), DOCUMENT, "same medals, same recipients");
  assert.equal(db.transaction(() => upgrade(db)).immediate(), false, "the second open finds nothing to do");
  assert.deepEqual(masks(db), [mask << 1]);
  db.close();
});

test("without the shift the saved book would read back wrong (the step is needed)", () => {
  const db = oldStore();
  const [mask] = masks(db);
  db.transaction(() => upgrade(db)).immediate();
  db.prepare("UPDATE corp_runtime_medal_books SET property_mask = ?").run(mask);
  assert.notDeepEqual(saved(db), DOCUMENT);
  db.close();
});

test("a kill after the step and before the commit leaves the old layout whole; the next open does it once", () => {
  const db = oldStore();
  const before = layout(db), [mask] = masks(db);
  assert.throws(() => db.transaction(() => { assert.equal(upgrade(db), true); throw new Error("killed"); }).immediate(), /killed/);
  assert.deepEqual(layout(db), before);
  assert.deepEqual(masks(db), [mask]);
  assert.deepEqual(saved(db), DOCUMENT);
  assert.equal(db.transaction(() => upgrade(db)).immediate(), true);
  assert.deepEqual(masks(db), [mask << 1]);
  assert.deepEqual(saved(db), DOCUMENT);
  db.close();
});

test("a pending award is saved, read back and removed on an upgraded store", () => {
  const db = oldStore();
  db.transaction(() => upgrade(db)).immediate();
  const award = { medalID: 7, accountKey: 1000, cost: 5_000_000, issuerID: 140000001, reason: "haul",
    date: "134000000000000000", recipientIDs: [140000002] };
  const write = db.prepare("INSERT INTO corporationRuntime (key, json) VALUES (?, jsonb(?))");
  const pending = { ...DOCUMENT, medals: { pendingAwards: { "medal-award:1": award }, ...MEDALS } };
  write.run(KEY, JSON.stringify(pending));
  assert.deepEqual(saved(db), pending);
  write.run(KEY, JSON.stringify(DOCUMENT));
  assert.deepEqual(saved(db), DOCUMENT);
  db.close();
});
