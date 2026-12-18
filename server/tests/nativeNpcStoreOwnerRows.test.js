"use strict";

// The per-entity readers on the native NPC store.
//
// `listNativeModulesForEntity` and `listNativeCargoForEntity` are the hot path
// under turret fire: one call per shot, and at fleet scale they read a table of
// ~1,264 rows to return the 8 that belong to the firing ship. They used to do
// that by deep-cloning the whole table and filtering the copy, which measured
// 1.88 ms per shot and made `readCollection` 6.3% of the tick profile. They now
// index the store's collection and clone only the rows they return.
//
// That is a real hazard as well as a saving: the scan sees the live object the
// store is holding, so the clone-on-return is the only thing standing between a
// caller and the persisted table. These tests pin that contract -- a caller may
// mutate what it receives, including nested objects, and the store must not
// notice.

// Must precede every product import: gameStore refuses to load in a node:test
// process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const store = require(path.join(repoRoot, "server/src/space/npc/nativeNpcStore"));
const database = require(path.join(repoRoot, "server/src/gameStore"));

test("warm ship lookups do not scan collections, including after another ship changes", () => {
  const mine = 980050899001;
  const other = 980050899002;
  for (let i = 0; i < 100; i++) {
    addModule(other + i);
    addCargo(other + i);
  }
  addModule(mine);
  addCargo(mine);
  store.listNativeModulesForEntity(mine);
  store.listNativeCargoForEntity(mine);
  addModule(other);
  addCargo(other);
  const collections = new Set([
    database.read("npcModules", "/modules").data,
    database.read("npcCargo", "/cargo").data,
  ]);
  const original = Object.values;
  const originalEntries = Object.entries;
  let scans = 0;
  Object.values = value => {
    if (collections.has(value)) scans++;
    return original(value);
  };
  Object.entries = value => {
    if (collections.has(value)) scans++;
    return originalEntries(value);
  };
  try {
    for (let i = 0; i < 20; i++) {
      assert.equal(store.listNativeModulesForEntity(mine).length, 1);
      assert.equal(store.listNativeCargoForEntity(mine).length, 1);
    }
  } finally {
    Object.values = original;
    Object.entries = originalEntries;
  }
  assert.equal(scans, 0, "ship lookup must not enumerate the fleet's inventory");
});

for (const [table, key, id, add, list, upsert, remove] of [
  ["npcModules", "modules", "moduleID", addModule, store.listNativeModulesForEntity, store.upsertNativeModule, store.removeNativeModule],
  ["npcCargo", "cargo", "cargoID", addCargo, store.listNativeCargoForEntity, store.upsertNativeCargo, store.removeNativeCargo],
]) {
  test(`${key} index follows moves, deletes, external writes and table replacement`, () => {
    const a = allocateEntityID(), b = allocateEntityID();
    const row = add(a);
    assert.equal(list(a).length, 1);
    assert.equal(upsert({ ...row, entityID: b }, { transient: true }).success, true);
    assert.deepEqual(list(a), []);
    assert.equal(list(b).length, 1);
    assert.equal(database.write(table, `/${key}/${row[id]}/entityID`, a, { transient: true }).success, true);
    assert.deepEqual(list(b), []);
    assert.equal(list(a).length, 1);
    const root = JSON.parse(JSON.stringify(database.read(table, "/").data));
    root[key][row[id]].entityID = b;
    assert.equal(database.write(table, "/", root, { transient: true }).success, true);
    assert.deepEqual(list(a), []);
    assert.equal(list(b).length, 1);
    assert.equal(remove(row[id]).success, true);
    assert.deepEqual(list(b), []);
    assert.equal(remove(row[id]).success, false);
    assert.deepEqual(list(b), []);
  });
}

// Each test claims its own entity IDs, so the shared transient table does not
// carry one test's rows into another's assertions.
let nextEntityID = 980_050_900_000;
function allocateEntityID() {
  nextEntityID += 1;
  return nextEntityID;
}

let nextModuleID = 980_150_900_000;
let nextCargoID = 980_250_900_000;

function addModule(entityID, overrides = {}) {
  nextModuleID += 1;
  const record = {
    moduleID: nextModuleID,
    entityID,
    flagID: 27,
    typeID: 3090,
    groupID: 74,
    categoryID: 7,
    itemName: "425mm Railgun II",
    moduleState: { online: true, isOnline: true, active: false, isActive: false },
    ...overrides,
  };
  const result = store.upsertNativeModule(record, { transient: true });
  assert.equal(result.success, true);
  return record;
}

function addCargo(entityID, overrides = {}) {
  nextCargoID += 1;
  const record = {
    cargoID: nextCargoID,
    entityID,
    moduleID: 0,
    flagID: 5,
    typeID: 12608,
    groupID: 83,
    categoryID: 8,
    itemName: "Caldari Navy Antimatter Charge L",
    quantity: 4000,
    ...overrides,
  };
  const result = store.upsertNativeCargo(record, { transient: true });
  assert.equal(result.success, true);
  return record;
}

// ---------------------------------------------------------------------------
// Selection and ordering
// ---------------------------------------------------------------------------

test("modules for an entity exclude every other entity's rows", () => {
  const mine = allocateEntityID();
  const theirs = allocateEntityID();
  addModule(mine);
  addModule(theirs);
  addModule(mine);
  addModule(theirs);

  const rows = store.listNativeModulesForEntity(mine);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.entityID, mine);
  }
});

test("cargo for an entity excludes every other entity's rows", () => {
  const mine = allocateEntityID();
  const theirs = allocateEntityID();
  addCargo(mine);
  addCargo(theirs);
  addCargo(mine);

  const rows = store.listNativeCargoForEntity(mine);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.entityID, mine);
  }
});

test("rows come back ordered by their own ID", () => {
  const entityID = allocateEntityID();
  const first = addModule(entityID);
  const second = addModule(entityID);
  const third = addModule(entityID);

  const moduleIDs = store.listNativeModulesForEntity(entityID).map((row) => row.moduleID);
  assert.deepEqual(moduleIDs, [first.moduleID, second.moduleID, third.moduleID]);

  const cargoFirst = addCargo(entityID);
  const cargoSecond = addCargo(entityID);
  const cargoIDs = store.listNativeCargoForEntity(entityID).map((row) => row.cargoID);
  assert.deepEqual(cargoIDs, [cargoFirst.cargoID, cargoSecond.cargoID]);
});

test("an entity with no rows reads as empty, not as everything", () => {
  const populated = allocateEntityID();
  addModule(populated);
  addCargo(populated);

  const empty = allocateEntityID();
  assert.deepEqual(store.listNativeModulesForEntity(empty), []);
  assert.deepEqual(store.listNativeCargoForEntity(empty), []);
});

// ---------------------------------------------------------------------------
// The clone-on-return contract
// ---------------------------------------------------------------------------

test("mutating a returned module row does not reach the store", () => {
  const entityID = allocateEntityID();
  addModule(entityID);

  const [row] = store.listNativeModulesForEntity(entityID);
  row.itemName = "CLOBBERED";
  row.entityID = 1;
  row.moduleState.isActive = true;
  row.moduleState.online = false;

  const [reread] = store.listNativeModulesForEntity(entityID);
  assert.equal(reread.itemName, "425mm Railgun II");
  assert.equal(reread.entityID, entityID);
  assert.equal(reread.moduleState.isActive, false);
  assert.equal(reread.moduleState.online, true);
});

test("mutating a returned cargo row does not reach the store", () => {
  const entityID = allocateEntityID();
  addCargo(entityID);

  const [row] = store.listNativeCargoForEntity(entityID);
  row.quantity = 0;
  row.itemName = "CLOBBERED";

  const [reread] = store.listNativeCargoForEntity(entityID);
  assert.equal(reread.quantity, 4000);
  assert.equal(reread.itemName, "Caldari Navy Antimatter Charge L");
});

test("two reads hand out independent objects", () => {
  const entityID = allocateEntityID();
  addCargo(entityID);

  const [first] = store.listNativeCargoForEntity(entityID);
  const [second] = store.listNativeCargoForEntity(entityID);
  assert.notEqual(first, second);
  first.quantity = 1;
  assert.equal(second.quantity, 4000);
});

// ---------------------------------------------------------------------------
// The write the turret path actually makes
// ---------------------------------------------------------------------------

test("a decremented cargo row reads back at its new quantity", () => {
  const entityID = allocateEntityID();
  addCargo(entityID);

  const [row] = store.listNativeCargoForEntity(entityID);
  const result = store.upsertNativeCargo({ ...row, quantity: row.quantity - 1 }, {
    transient: true,
  });
  assert.equal(result.success, true);

  const [reread] = store.listNativeCargoForEntity(entityID);
  assert.equal(reread.quantity, 3999);
  assert.equal(reread.cargoID, row.cargoID);
  assert.equal(store.listNativeCargoForEntity(entityID).length, 1);
});
test("11,000 wreck items keep warm custody replay targeted across moves and deletions", () => {
  const items = {}, wrecks = {}, mine = 980350900001, other = 980350900002;
  for (let i = 0; i < 11000; i++) items[980450900000 + i] = { wreckItemID: 980450900000 + i,
    wreckID: other, typeID: 1, quantity: 1 };
  items[980450920000] = { wreckItemID: 980450920000, wreckID: mine, typeID: 1, quantity: 3 };
  wrecks[mine] = { wreckID: mine, sourceEntityID: 1 }; wrecks[other] = { wreckID: other, sourceEntityID: 2 };
  assert.equal(database.write("npcWreckItems", "/", { nextWreckItemID: 980450930000, items }, { transient: true }).success, true);
  assert.equal(database.write("npcWrecks", "/", { nextWreckID: 980350930000, wrecks }, { transient: true }).success, true);
  assert.equal(store.listNativeWreckItemsForWreck(mine).length, 1); store.getNativeWreck(mine);
  // Reading the root matches the native owner. Registering a whole-collection
  // read with the test mutation detector adds its own later serializations.
  const collection = database.read("npcWreckItems", "/").data.items;
  const rootWrecks = database.read("npcWrecks", "/").data.wrecks;
  const originals = { entries: Object.entries, values: Object.values, stringify: JSON.stringify }; const scans = [];
  Object.entries = value => { if (value === collection) scans.push(new Error("entries scan").stack); return originals.entries(value); };
  Object.values = value => { if (value === collection) scans.push(new Error("values scan").stack); return originals.values(value); };
  JSON.stringify = (value, ...rest) => { if (value === rootWrecks || value === collection) scans.push(new Error("stringify scan").stack); return originals.stringify(value, ...rest); };
  try {
    const item = store.listNativeWreckItemsForWreck(mine)[0]; item.quantity = 0;
    assert.equal(store.listNativeWreckItemsForWreck(mine)[0].quantity, 3);
    for (let i = 0; i < 20; i++) { store.listNativeWreckItemsForWreck(mine); store.getNativeWreck(mine); }
    assert.equal(store.upsertNativeWreckItem({ ...item, wreckID: other }, { transient: true }).success, true);
    assert.deepEqual(store.listNativeWreckItemsForWreck(mine), []);
    assert.equal(store.removeNativeWreckItem(item.wreckItemID).success, true);
    assert.equal(store.listNativeWreckItemsForWreck(other).length, 11000);
  } finally { Object.assign(Object, { entries: originals.entries, values: originals.values }); JSON.stringify = originals.stringify; }
  assert.equal(scans.length, 0, scans.join("\n"));
});
