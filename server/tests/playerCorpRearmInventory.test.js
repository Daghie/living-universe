"use strict";
require("./helpers/testEnv")({ durableFenceQueue: false });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const { createKitTaker } = require("../src/_secondary/playerCorporations/ships/kitTaker");
const database = require("../src/gameStore");
const items = require("../src/services/inventory/itemStore");
const fittingState = require("../src/services/fitting/liveFittingState");
const fittingRuntime = require("../src/_secondary/fitting/fittingRuntime");
const { handoffFence } = require("../src/gameStore/durableHandoff");
const CORP = 98000001, CHAR = 2129000150, STATION = 60003760, OFFICE = 22;
const fit = { fittingID: 2, shipTypeID: 602, fitData: [[499, 27, 1], [499, 28, 1], [499, 29, 1], [210, 5, 480]] };
const rung = { rungID: "combat_1", hullTypeID: 602, fit: { fittingID: 2 }, modules: [{ typeID: 499, quantity: 3 }],
  charges: [{ typeID: 210, moduleTypeIDs: [499], quantityPerModule: 160 }], cargo: [{ typeID: 210, quantity: 480 }] };
function grant(owner, location, flag, typeID, quantity = 1, options = {}) {
  const result = items.grantItemToOwnerLocation(owner, location, flag, typeID, quantity, options);
  assert.equal(result.success, true, JSON.stringify(result)); return result.data.items[0].itemID;
}
function fixture() {
  assert.equal(reference.available, true, reference.reason);
  const itemID = grant(CHAR, STATION, 4, 602, 1, { singleton: 1 });
  const modules = [27, 28, 29].map(flag => grant(CHAR, itemID, flag, 499, 1, { singleton: 1 }));
  const hull = { itemID, typeID: 602, hullID: `${CHAR}-${itemID}`, source: "issued", rungID: "combat_1" };
  const member = { corporationID: CORP, characterID: CHAR, homeStationID: STATION };
  const taker = createKitTaker({ standIn: {}, services: {}, itemStore: () => items, getOffice: () => ({ officeID: OFFICE, stationID: STATION }),
    getRung: () => rung, getFitting: () => fit, assetsFlag: () => 117, consumablesFlag: () => 118,
    flushItems: () => handoffFence(database, "items", { caller: "test.rearm.inventory" }),
    readRearmPlan: itemID => database.readPersisted("items", `/${itemID}`),
    rearmLimits: (_, root) => ({ cargoCapacity: fittingRuntime.getShipFittingSnapshot(CHAR, root.itemID)?.resourceState?.cargoCapacity,
      chargeCompatibility: (moduleTypeID, chargeTypeID) => fittingState.evaluateModuleChargeCompatibility(moduleTypeID, chargeTypeID) }),
  });
  return { itemID, hull, member, modules, taker };
}
const ammo = id => items.listContainerItems(CHAR, id, null).filter(row => row.categoryID === 8).reduce((sum, row) => sum + row.stacksize, 0);
test.after(async () => { await database.shutdown("rearm-focused-inventory"); });

test("actual item normalization preserves malformed markers for quarantine and clears only real custody/package changes", () => {
  const f = fixture();
  for (const marker of [{ version: 999 }, {}, [], false, 0, null]) {
    assert.equal(items.updateInventoryItemsAtomic([f.itemID], row => ({ ...row, issuedRearm: marker })).success, true);
    assert.deepEqual(items.findItemById(f.itemID).issuedRearm, marker);
    assert.equal(f.taker.rearmStatus(f.member, f.hull).pending, true);
    assert.equal(database.flushTableSync("items").success, true);
    assert.deepEqual(database.readPersisted("items", `/${f.itemID}`).data.issuedRearm, marker);
  }
  const marker = { version: 999, original: "unreadable" };
  items.updateInventoryItemsAtomic([f.itemID], row => ({ ...row, issuedRearm: marker }));
  assert.equal(items.transferItemToOwnerLocation(f.itemID, CHAR, STATION + 1, 4).success, true);
  assert.deepEqual(items.findItemById(f.itemID).issuedRearm, marker, "same-owner move keeps the unknown plan");
  assert.equal(items.transferItemToOwnerLocation(f.itemID, CHAR + 1, STATION, 4).success, true);
  assert.equal(Object.hasOwn(items.findItemById(f.itemID), "issuedRearm"), false);
  assert.equal(items.transferItemToOwnerLocation(f.itemID, CHAR, STATION, 4).success, true);
  assert.equal(Object.hasOwn(items.findItemById(f.itemID), "issuedRearm"), false, "a return cannot resurrect it");
  items.updateInventoryItemsAtomic([f.itemID], row => ({ ...row, issuedRearm: marker }));
  assert.equal(items.setShipPackagingState(f.itemID, true).success, true);
  assert.equal(Object.hasOwn(items.findItemById(f.itemID), "issuedRearm"), false);
});

test("real owner holds the plan fence and refuses an inventory mutation without losing its key or legacy receipts", () => {
  const f = fixture(), stock = grant(CORP, OFFICE, 118, 210, 480);
  const legacyKey = "rearm-existing-schema-two";
  const legacy = items.grantItemsToOwnerLocationIdempotent(CORP, OFFICE, 115, [{ itemType: { typeID: 34 }, quantity: 1 }], { receiptKey: legacyKey });
  assert.equal(legacy.success, true);
  const legacyReceipt = items.getIdempotentGrantReceipt(legacyKey, { requireDurable: true }).data;
  assert.equal(legacyReceipt.schemaVersion, 2);
  const release = database.holdTableFlush("items");
  try { assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).pending, true); assert.equal(ammo(f.itemID), 0); }
  finally { release(); }
  const key = items.findItemById(f.itemID).issuedRearm.key;
  assert.equal(database.flushTableSync("items").success, true);
  const write = database.write;
  database.write = function(table, ...rest) { return table === "items" ? { success: false, errorMsg: "INJECTED_REARM_WRITE_REFUSAL" } : write.call(this, table, ...rest); };
  try {
    assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).pending, true);
    assert.equal(ammo(f.itemID), 0); assert.equal(items.findItemById(stock).stacksize, 480);
  } finally { database.write = write; }
  assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).success, true);
  assert.equal(items.findItemById(f.itemID).issuedRearm.key, key);
  assert.equal(ammo(f.itemID), 480);
  const compatibility = fittingState.evaluateModuleChargeCompatibility(499, 210);
  assert.equal(compatibility.capacity.status, "authoritative"); assert.equal(compatibility.maximumQuantity, 40);
  assert.deepEqual(items.listContainerItems(CHAR, f.itemID, null).filter(row => row.categoryID === 8 && row.flagID !== 5).map(row => row.stacksize), [40, 40, 40]);
  assert.deepEqual(items.getIdempotentGrantReceipt(legacyKey, { requireDurable: true }).data, legacyReceipt);
  assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).success, true);
  assert.equal(ammo(f.itemID), 480);
});

test("real Native retirement holds its old reference until pruning is durably acknowledged, then retains only the current schema3 receipt", () => {
  const f = fixture(); grant(CORP, OFFICE, 118, 210, 100);
  assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).success, true);
  const oldKey = items.findItemById(f.itemID).issuedRearm.key;
  const stock = grant(CORP, OFFICE, 118, 210, 380);
  const prune = items.pruneIdempotentGrantReceipts;
  let release;
  items.pruneIdempotentGrantReceipts = function(predicate, options) {
    release ||= database.holdTableFlush("items");
    return prune.call(this, predicate, options);
  };
  let currentKey;
  try {
    assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).pending, true);
    const saved = items.findItemById(f.itemID).issuedRearm;
    currentKey = saved.key;
    assert.equal(saved.previousKey, oldKey); assert.notEqual(currentKey, oldKey);
    assert.equal(ammo(f.itemID), 100); assert.equal(items.findItemById(stock).stacksize, 380);
    assert.equal(database.readPersisted("items", `/${f.itemID}`).data.issuedRearm.previousKey, oldKey,
      "the NEW marker reached Native SQLite before the old receipt was pruned");
    assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).pending, true);
    assert.equal(items.findItemById(f.itemID).issuedRearm.key, currentKey);
  } finally { items.pruneIdempotentGrantReceipts = prune; release?.(); }
  assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).success, true);
  assert.equal(ammo(f.itemID), 480);
  assert.equal(items.findItemById(f.itemID).issuedRearm.previousKey, undefined);
  assert.equal(items.getIdempotentGrantReceipt(oldKey, { requireDurable: true }).found, false);
  const current = items.getIdempotentGrantReceipt(currentKey, { requireDurable: true });
  assert.equal(current.found, true); assert.equal(current.durable, true); assert.equal(current.data.schemaVersion, 3);
});

test("normal initialized-owner status reads selected Native receipts and plan without flushing dirty unrelated inventory", () => {
  const f = fixture(); grant(CORP, OFFICE, 118, 210, 480);
  assert.equal(f.taker.rearmIssuedHull(f.member, f.hull).success, true);
  const unrelated = grant(CHAR, STATION, 4, 34, 1);
  const flush = database.flushTableSync, persisted = database.readPersisted;
  let flushes = 0;
  database.flushTableSync = function(...args) { flushes++; return flush.apply(this, args); };
  try {
    assert.equal(f.taker.rearmStatus(f.member, f.hull).data.needed, false);
    assert.equal(f.taker.rearmStatus(f.member, f.hull, { pendingOnly: true }).data.pending, false);
    database.readPersisted = function(table, key) {
      if (table === "items" && key.includes("__evejsInventoryGrantReceipts")) return { success: false, errorMsg: "INJECTED_READ_REFUSAL" };
      return persisted.call(this, table, key);
    };
    assert.equal(f.taker.rearmStatus(f.member, f.hull, { pendingOnly: true }).data.pending, true);
    database.readPersisted = function(table, key) {
      const result = persisted.call(this, table, key);
      if (table === "items" && key === `/${f.itemID}` && result?.data) return { ...result, data: { ...result.data, issuedRearm: {} } };
      return result;
    };
    assert.equal(f.taker.rearmStatus(f.member, f.hull, { pendingOnly: true }).data.pending, true);
    assert.equal(flushes, 0);
    assert.ok(items.findItemById(unrelated));
  } finally { database.flushTableSync = flush; database.readPersisted = persisted; }
});
