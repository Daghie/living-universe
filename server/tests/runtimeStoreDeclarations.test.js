"use strict";

// What the root tables are declared to hold, and the two places that have to agree
// about it.
//
// `runtimeStoreDeclarations` says which top-level keys are entity COLLECTIONS -- the
// ones the split engine writes one row per entity for. `sqliteStore.ROW_GROUPS` says
// which top-level keys SQLite SHARDS into one row per child key. They are different
// questions, so they are not one list; but a collection that is not also a row group
// is a per-entity split that lands on disk as a single row anyway, which is the whole
// cost the split was paid to avoid, and nothing said so.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createFakePersistenceStore } = require(path.join(__dirname, "helpers/fakePersistenceStore"));
const { createRuntimeStore, declarations } = require(path.join(__dirname, "../src/gameStore/runtimeStoreDeclarations"));
const { createRootSplitStorage } = require(path.join(__dirname, "../src/gameStore/rootSplitStorage"));
const { rowGroupsFor } = require(path.join(__dirname, "../src/gameStore/sqliteStore"));
const { collectionOptionName, completeCollectionSpec } =
  require(path.join(__dirname, "../src/gameStore/splitStorage"));

// A row group that is deliberately NOT a split collection. `sovereignty.resources`
// holds the planet, star and upgrade DEFINITION arrays -- keyed by name, not by
// entity ID, and rewritten as a set when the catalogue changes. It is sharded so a
// sovereignty save does not restate the whole catalogue, and it stays out of the
// declarations because it has no entity identity to split on. Anything added here
// is a deliberate act; the point of the list is that it cannot happen by accident.
const SHARDED_BUT_NOT_COLLECTIONS = { sovereignty: ["resources"] };

test("every declared collection is also sharded per entity in SQLite", () => {
  for (const [table, specs] of Object.entries(declarations)) {
    const groups = rowGroupsFor(table);
    assert.ok(groups, `${table} declares collections but sqliteStore shards nothing for it`);
    for (const spec of specs) {
      assert.ok(groups.includes(spec.stateKey),
        `${table}.${spec.stateKey} is split per entity but stored as one SQLite row`);
    }
  }
});

test("a key SQLite shards but nothing declares is listed on purpose", () => {
  for (const [table, specs] of Object.entries(declarations)) {
    const declared = new Set(specs.map((spec) => spec.stateKey));
    const extra = rowGroupsFor(table).filter((key) => !declared.has(key));
    assert.deepEqual(extra, SHARDED_BUT_NOT_COLLECTIONS[table] || [],
      `${table}: sharded keys that no declaration covers`);
  }
});

test("the option a collection answers to is derived once, not restated", () => {
  const spec = completeCollectionSpec({ stateKey: "jobs", idField: "jobID" });
  assert.equal(spec.dirtyOption, collectionOptionName("dirty", "jobs"));
  assert.equal(spec.dirtyOption, "dirtyJobsIDs");
  assert.equal(spec.removedOption, "removedJobsIDs");
});

// ---------------------------------------------------------------------------
// The two paths rootSplitStorage guards with typeof, which a fake missing those
// methods silently skipped.
// ---------------------------------------------------------------------------

function seededStore(table = "industryJobs") {
  const database = createFakePersistenceStore();
  const store = createRuntimeStore(database, table);
  const state = { _meta: { nextID: 4 }, jobs: Object.fromEntries(["1", "2"].map((id) => [id,
    { jobID: Number(id), quantity: 1 }])) };
  assert.equal(store.writeState(state).success, true);
  return { database, store, state };
}

test("a failed save quarantines the table, and a good one releases it", () => {
  const { database, store, state } = seededStore();
  const next = structuredClone(state);
  next.jobs["1"].quantity = 9;

  database.failPath = "/jobs/1";
  assert.equal(store.writeState(next).success, false);
  assert.equal(database.isFlushSuspended("industryJobs"), true,
    "a half-written table must not reach disk under its own flush");
  assert.deepEqual(database.flushControl.at(-1),
    { action: "suspend", table: "industryJobs", reason: "ROOT_SPLIT_SAVE_FAILED" });

  database.failPath = null;
  assert.equal(store.writeState(next).success, true);
  assert.equal(database.isFlushSuspended("industryJobs"), false);
  assert.deepEqual(database.flushControl.at(-1), { action: "resume", table: "industryJobs" });
});

// b29 L11 (R4 point 5, R5 nit 2): a root table read never goes through the split engine's validation
// (the root IS the rows), so a newer build's manifest is still read whole; it is the WRITE that must
// not restate this build's view over it. The engine refuses it as torn and the table is quarantined.
test("a root table whose manifest a newer build stamped is never written over", () => {
  const { database, store, state } = seededStore();
  const manifest = database.read("industryJobs", "/_splitStorage").data;
  assert.equal(database.write("industryJobs", "/_splitStorage",
    { ...manifest, storageSchemaVersion: manifest.storageSchemaVersion + 1 }, { force: true }).success, true);
  const before = structuredClone(database.read("industryJobs", "/").data);
  const next = structuredClone(state);
  next.jobs["1"].quantity = 9;
  const result = store.writeState(next);
  assert.equal(result.success, false);
  assert.equal(result.torn, true);
  assert.deepEqual(database.read("industryJobs", "/").data, before, "not one row changed");
  assert.equal(database.isFlushSuspended("industryJobs"), true);
  assert.deepEqual(store.readState().jobs, state.jobs, "the newer rows still read whole");
});

test("a table that was never quarantined is not resumed on every save", () => {
  const { database, store, state } = seededStore();
  const next = structuredClone(state);
  next.jobs["2"].quantity = 5;
  assert.equal(store.writeState(next).success, true);
  assert.deepEqual(database.flushControl, [],
    "resuming a table nobody suspended would re-enable a flush somebody else stopped");
});

test("the revision comes from the store's counter when it has one", () => {
  const { database, store, state } = seededStore();
  const before = store.getRevision();
  assert.equal(typeof before, "number");
  const next = structuredClone(state);
  next.jobs["1"].quantity = 12;
  assert.equal(store.writeState(next).success, true);
  assert.ok(store.getRevision() > before,
    "two saves in the same millisecond have to be told apart");
});

test("a store with no counter still answers a usable revision", () => {
  const database = createFakePersistenceStore();
  // A small injected store -- exactly what the typeof guard exists for.
  const minimal = {
    read: (...args) => database.read(...args),
    write: (...args) => database.write(...args),
    remove: (...args) => database.remove(...args),
  };
  const store = createRootSplitStorage({ database: minimal, tableName: "industryJobs",
    collections: declarations.industryJobs });
  assert.equal(store.writeState({ jobs: { 1: { jobID: 1, quantity: 1 } } }).success, true);
  const before = store.getRevision();
  assert.equal(typeof before, "string");
  assert.equal(store.writeState({ jobs: { 1: { jobID: 1, quantity: 2 } } }).success, true);
  assert.notEqual(store.getRevision(), before);
});
