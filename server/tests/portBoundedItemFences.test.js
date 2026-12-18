"use strict";

// X1 (port 261126.2; W6 DESIGN sec 17; R33 Opus): the idempotent item writers take an opt-in BOUNDED fence { syncWaitMs, caller } (the shared #430 budget): a fence
// that comes back pending answers { success:false, ambiguous:true, pending:true } and the write stays queued; the SAME key retried later finds the receipt, fences again
// and the effect happened exactly once. Without syncWaitMs the fence is the full one, unchanged.
//   I-1 grantItemsToOwnerLocationIdempotent: bounded fence forwarded, pending answer, the retry grants once (quantity in the office == one grant)
//   I-2 consumeInventoryItemQuantityIdempotent: the same, the stack is reduced once across a pending answer and its retry
//   I-3 no syncWaitMs: flushTableSync gets no options (today's fence); a failure that is not pending carries no pending flag
// RED on 50d3a3dc2: the options are not forwarded and the answer has no pending flag.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const refs = reference.linkReferenceData();
const skip = !refs.available && refs.reason;

const OWNER = 90000999, LOCATION = 777, FLAG = 4, TRITANIUM = 34;

function items() { return require("../src/services/inventory/itemStore"); }
function store() { return require("../src/gameStore"); }
function quantityHere(itemStore) {
  return itemStore.listContainerItems(null, LOCATION).filter(item => item.typeID === TRITANIUM && item.flagID === FLAG)
    .reduce((sum, item) => sum + (item.quantity || item.stacksize || 0), 0);
}
// the next fence on `items` answers pending (as a held persistence worker does within the bounded wait); all later fences are real
function holdNextItemsFence(seen) {
  const gameStore = store();
  const flush = gameStore.flushTableSync;
  let held = true;
  gameStore.flushTableSync = (table, options) => {
    if (table === "items") seen.push(options);
    if (table === "items" && held && options && Number.isFinite(options.syncWaitMs)) {
      held = false;
      return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
    }
    return flush.call(gameStore, table, options);
  };
  return () => { gameStore.flushTableSync = flush; };
}

test("I-1 a bounded grant: the fence gets { syncWaitMs, caller }, a pending answer is ambiguous+pending, the retry with the same key grants once", { skip }, () => {
  const itemStore = items();
  const seen = [];
  const restore = holdNextItemsFence(seen);
  try {
    const key = "x1:grant:1";
    const opts = { receiptKey: key, syncWaitMs: 250, caller: "playerCorp.home" };
    const first = itemStore.grantItemsToOwnerLocationIdempotent(OWNER, LOCATION, FLAG, [{ itemType: TRITANIUM, quantity: 10 }], opts);
    assert.equal(first.success, false);
    assert.equal(first.pending, true, "pending flag");
    assert.equal(first.ambiguous, true);
    assert.deepEqual(seen[0], { syncWaitMs: 250, caller: "playerCorp.home" }, "the bounded fence options reach flushTableSync");
    assert.equal(quantityHere(itemStore), 10, "the grant is in memory once");
    const retry = itemStore.grantItemsToOwnerLocationIdempotent(OWNER, LOCATION, FLAG, [{ itemType: TRITANIUM, quantity: 10 }], opts);
    assert.equal(retry.success, true, JSON.stringify(retry).slice(0, 300));
    assert.equal(retry.duplicate, true, "the retry answers from the receipt");
    assert.equal(quantityHere(itemStore), 10, "granted exactly once across the pending answer and its retry");
  } finally { restore(); }
});

test("I-2 a bounded consume: pending answer, the stack is reduced once across the answer and its retry", { skip }, () => {
  const itemStore = items();
  const stack = itemStore.listContainerItems(null, LOCATION).find(item => item.typeID === TRITANIUM && item.flagID === FLAG);
  assert.ok(stack, "the I-1 stack (or a fresh grant) is here");
  const seen = [];
  const restore = holdNextItemsFence(seen);
  try {
    const before = quantityHere(itemStore);
    const opts = { receiptKey: "x1:consume:1", fingerprint: { operation: "x1-test", itemID: stack.itemID, quantity: 3 }, syncWaitMs: 250, caller: "playerCorp.ammo" };
    const first = itemStore.consumeInventoryItemQuantityIdempotent(stack.itemID, 3, opts);
    assert.equal(first.success, false);
    assert.equal(first.pending, true);
    assert.equal(first.ambiguous, true);
    assert.deepEqual(seen[0], { syncWaitMs: 250, caller: "playerCorp.ammo" });
    assert.equal(quantityHere(itemStore), before - 3, "drawn in memory once");
    const retry = itemStore.consumeInventoryItemQuantityIdempotent(stack.itemID, 3, opts);
    assert.equal(retry.success, true, JSON.stringify(retry).slice(0, 300));
    assert.equal(quantityHere(itemStore), before - 3, "the retry draws nothing more");
  } finally { restore(); }
});

test("I-3 without syncWaitMs the fence is the full one (no options), and a plain flush failure carries no pending flag", { skip }, () => {
  const itemStore = items();
  const gameStore = store();
  const flush = gameStore.flushTableSync;
  const seen = [];
  gameStore.flushTableSync = (table, options) => { if (table === "items") seen.push(options); return { success: false, errorMsg: "INJECTED" }; };
  try {
    const result = itemStore.grantItemsToOwnerLocationIdempotent(OWNER, LOCATION, FLAG, [{ itemType: TRITANIUM, quantity: 1 }], { receiptKey: "x1:grant:plain" });
    assert.equal(result.success, false);
    assert.equal(result.ambiguous, true);
    assert.equal(result.pending, undefined, "no pending flag on an ordinary failure");
    assert.ok(seen.length >= 1 && seen.every(options => options === undefined), "the full fence: no options");
  } finally { gameStore.flushTableSync = flush; }
  assert.equal(itemStore.grantItemsToOwnerLocationIdempotent(OWNER, LOCATION, FLAG, [{ itemType: TRITANIUM, quantity: 1 }], { receiptKey: "x1:grant:plain" }).success, true, "a retry once the fence works");
});
