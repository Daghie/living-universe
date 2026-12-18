"use strict";

require("./helpers/testEnv")();

// Explorer loot receipts: retired only once eve.js no longer has the site.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createLootReceipts, instanceIDOfKey } = require("../src/_secondary/playerCorporations/explore/lootReceipts");

function world({ live = [7], retireFails = false } = {}) {
  const instances = new Set(live);
  const ledger = new Map(); // idempotency key -> receipt
  const retired = [];
  const receiptOf = (key, state = "completed") => ({
    receiptKey: `item-custody:local:${key.length}`,
    state,
    metadata: { itemCustody: { idempotencyKey: key } },
  });
  const receipts = createLootReceipts({
    instanceExists: (instanceID) => instances.has(instanceID),
    retireReceipts: (keys) => {
      if (retireFails) return { success: false, errorMsg: "IDEMPOTENT_GRANT_RECEIPT_PRUNE_FAILED" };
      for (const key of keys) { ledger.delete(key); retired.push(key); }
      return { success: true, removed: keys.length };
    },
    pruneReceipts: (predicate) => {
      let removed = 0;
      for (const [key, receipt] of [...ledger]) {
        if (predicate(structuredClone(receipt)) === true) { ledger.delete(key); removed += 1; }
      }
      return { success: true, removed };
    },
  });
  return { instances, ledger, retired, receipts, receiptOf };
}

test("the instance ID is read only from explorer loot keys", () => {
  assert.equal(instanceIDOfKey("dc-explore:2801:9001:9002"), 2801);
  assert.equal(instanceIDOfKey("dc-ongrid-explore:2223:9001:9002"), 2223);
  assert.equal(instanceIDOfKey("dynamicCorp:haul:2801:9001"), 0);
  assert.equal(instanceIDOfKey("dc-explore:2801:9001"), 0);
  assert.equal(instanceIDOfKey(""), 0);
});

test("a retried loot still finds its receipt while its site exists", () => {
  const w = world({ live: [7] });
  w.ledger.set("dc-explore:7:100:101", w.receiptOf("dc-explore:7:100:101"));
  w.receipts.note("dc-explore:7:100:101");
  assert.equal(w.receipts.sweep(), 0);
  assert.ok(w.ledger.has("dc-explore:7:100:101"), "kept while the site exists");
  // The site is gone: the receipt goes on the next sweep, and only once.
  w.instances.delete(7);
  assert.equal(w.receipts.sweep(), 1);
  assert.deepEqual(w.retired, ["dc-explore:7:100:101"]);
  assert.equal(w.receipts.sweep(), 0);
  assert.equal(w.receipts.pendingSites(), 0);
});

test("a failed retire is kept and tried again", () => {
  const w = world({ live: [], retireFails: true });
  w.receipts.note("dc-ongrid-explore:9:1:2");
  assert.equal(w.receipts.sweep(), 0);
  assert.equal(w.receipts.pendingSites(), 1);
});

test("a site whose existence cannot be read keeps its receipts", () => {
  const receipts = createLootReceipts({
    instanceExists: () => { throw new Error("runtime not loaded"); },
    retireReceipts: () => assert.fail("must not retire"),
    pruneReceipts: (predicate) => ({ success: true, removed: predicate({ state: "completed", receiptKey: "item-custody:local:x", metadata: { itemCustody: { idempotencyKey: "dc-explore:1:2:3" } } }) ? 1 : 0 }),
  });
  receipts.note("dc-explore:1:2:3");
  assert.equal(receipts.sweep(), 0);
  assert.equal(receipts.pruneLeftovers(), 0);
  // A null answer (no lookup available) keeps them too.
  const unknown = createLootReceipts({
    instanceExists: () => null,
    retireReceipts: () => assert.fail("must not retire"),
    pruneReceipts: () => ({ success: true, removed: 0 }),
  });
  unknown.note("dc-explore:1:2:3");
  assert.equal(unknown.sweep(), 0);
});

test("at start, only completed explorer loot receipts of gone sites are pruned", () => {
  const w = world({ live: [7] });
  const add = (key, state, receiptKey) => w.ledger.set(key, { ...w.receiptOf(key, state), ...(receiptKey ? { receiptKey } : {}) });
  add("dc-explore:5:1:2", "completed");             // gone site: pruned
  add("dc-ongrid-explore:5:3:4", "completed");      // gone site, on grid: pruned
  add("dc-explore:7:1:2", "completed");             // live site: kept
  add("dc-explore:6:1:2", "pending");               // not completed: kept
  add("dc-explore:6:5:6", "completed", "item-custody:native-wreck:x"); // not a local custody receipt: kept
  add("dynamicCorp:haul:5:1", "completed");         // another family: kept
  add("market:seller-fills:5", "completed");        // eve.js's own: kept
  assert.equal(w.receipts.pruneLeftovers(), 2);
  assert.deepEqual([...w.ledger.keys()].sort(), [
    "dc-explore:6:1:2", "dc-explore:6:5:6", "dc-explore:7:1:2", "dynamicCorp:haul:5:1", "market:seller-fills:5",
  ]);
});

test("each site's existence is asked once per start prune", () => {
  const asked = [];
  const receipts = createLootReceipts({
    instanceExists: (instanceID) => { asked.push(instanceID); return false; },
    retireReceipts: () => ({ success: true }),
    pruneReceipts: (predicate) => {
      let removed = 0;
      for (const item of [1, 2, 3]) {
        if (predicate({ state: "completed", receiptKey: "item-custody:local:x", metadata: { itemCustody: { idempotencyKey: `dc-explore:4:${item}:${item}` } } })) removed += 1;
      }
      return { success: true, removed };
    },
  });
  assert.equal(receipts.pruneLeftovers(), 3);
  assert.deepEqual(asked, [4]);
});
