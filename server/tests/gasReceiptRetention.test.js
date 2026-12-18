"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const refs = reference.linkReferenceData();
const skip = !refs.available && refs.reason;
const LEDGER = "__evejsInventoryGrantReceipts";

test("source-confirmed gas pruning is targeted, durable and leaves item indexes and unrelated receipts intact", { skip }, () => {
  const items = require("../src/services/inventory/itemStore");
  const store = require("../src/gameStore");
  const grant = items.grantItemToOwnerLocationIdempotent(90000999, 777, 5, 30370, 1,
    { receiptKey: "gas:1:1", requireDurable: true });
  assert.equal(grant.success, true); assert.equal(grant.durable, true);
  const source = structuredClone(store.read("items", "/").data);
  for (let i = 0; i < 10000; i++) source[LEDGER][encodeURIComponent(`unrelated:${i}`)] =
    { receiptKey: `unrelated:${i}`, state: "completed" };
  assert.equal(items._writeItemsForTest(source, { indexDelta: { upsertedIDs: [], removedIDs: [] } }), true);
  const before = items.listContainerItems(null, 777);
  const rebuilds = items._itemIndexStatsForTest().fullRebuildCount;
  let examined = 0;
  const result = items.pruneIdempotentGrantReceipts(receipt => {
    examined++; return receipt.receiptKey === "gas:1:1";
  }, { receiptKeys: ["gas:1:1"], requireDurable: true });
  assert.equal(result.success, true); assert.equal(result.durable, true);
  assert.equal(result.removed, 1); assert.equal(examined, 1);
  assert.deepEqual(items.listContainerItems(null, 777), before);
  assert.equal(items._itemIndexStatsForTest().fullRebuildCount, rebuilds);
  assert.equal(items.getIdempotentGrantReceipt("gas:1:1").found, false);
  assert.equal(items.getIdempotentGrantReceipt("unrelated:9999").found, true);
});

test("a failed targeted prune write retains its receipt; a failed flush blocks retirement until durable retry", { skip }, () => {
  const items = require("../src/services/inventory/itemStore");
  const store = require("../src/gameStore");
  assert.equal(items.grantItemToOwnerLocationIdempotent(90000999, 777, 5, 30370, 1,
    { receiptKey: "gas:2:1", requireDurable: true }).success, true);
  const prune = () => items.pruneIdempotentGrantReceipts(row => row.receiptKey === "gas:2:1",
    { receiptKeys: ["gas:2:1"], requireDurable: true });
  const write = store.write;
  store.write = (...args) => args[0] === "items" ? { success: false, errorMsg: "INJECTED_PRUNE_WRITE" } : write(...args);
  try { assert.equal(prune().success, false); }
  finally { store.write = write; }
  assert.equal(items.getIdempotentGrantReceipt("gas:2:1", { requireDurable: false }).found, true);
  const flush = store.flushTableSync;
  store.flushTableSync = (...args) => args[0] === "items" ? { success: false, errorMsg: "INJECTED_PRUNE_FLUSH" } : flush(...args);
  try { assert.equal(prune().success, false); }
  finally { store.flushTableSync = flush; }
  assert.equal(prune().durable, true);
  assert.equal(items.getIdempotentGrantReceipt("gas:2:1").found, false);
  assert.equal(items.listContainerItems(null, 777).reduce((sum, item) => sum + item.quantity, 0), 2);
});
