"use strict";

// F3 W2 (go1q 77b; RV finding 2): the PRODUCT-side caller tags, driven through the real domain functions on a real isolated
// store with the direct lane on - not the literal strings. This is the link between the proven worker jump and the player's
// gain: if the producer stops tagging (or tags a different name), the gate silently stops marking the fence and every other
// row stays green.
//  M12 (player cargo tag renamed, e.g. mining.cargoCommitPlayer) -> the player cycle row goes RED.
//  M11 (itemStore.fenceOptionsOf reverted to the old one-liner, or the mining.itemsGrant caller dropped in
//       playerMiningCargo.apply) -> the items grant row goes RED.
// RED on an earlier dev build: no caller tags at all (both tags are the same old string / absent).
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const store = require("../src/gameStore");
const persistenceWorker = require("../src/gameStore/persistenceWorker");
const commits = require("../src/services/mining/miningCargoCommits");
const playerCargo = require("../src/services/mining/playerMiningCargo");
const miningRuntimeState = require("../src/services/mining/miningRuntimeState");
const liveFitting = require("../src/services/fitting/liveFittingState");

const TABLE = "miningCargoCommits";
const ITEMS = "items";

// Capture both seams: the fence's caller tag (store.flushTableSync) and the gate's decision at post (submitDirect jumpable).
function spySeams(t) {
  const flushes = [];
  const posted = [];
  const flush = store.flushTableSync;
  t.mock.method(store, "flushTableSync", (table, options) => {
    flushes.push({ table, caller: options && options.caller });
    return flush(table, options);
  });
  const submit = persistenceWorker.submitDirect;
  t.mock.method(persistenceWorker, "submitDirect", (dbPath, table, upserts, deletes, options) => {
    posted.push({ table, jumpable: options && options.jumpable === true, rows: upserts.length + deletes.length });
    return submit(dbPath, table, upserts, deletes, options);
  });
  return { flushes, posted };
}

const ids = { ROCK: 5_100_001, SHIP: 9_100_001, MODULE: 9_100_002 };
const stateAt = remaining => ({ entityID: ids.SHIP, beltID: 40_000_001, yieldTypeID: 1_230, yieldKind: "ore",
  unitVolume: 0.1, originalQuantity: 1_000, remainingQuantity: remaining });
function input({ cycleMs, remaining, player }) {
  return {
    scene: { systemID: 30000162 }, entity: { itemID: ids.SHIP, transient: false }, target: { itemID: ids.ROCK },
    state: stateAt(remaining), moduleID: ids.MODULE, cycleMs, transferred: player ? 10 : 0,
    mined: player ? 10 : 0, wasted: 0, critical: 0,
    ...(player ? { player: { characterID: 9_000_003, flagID: 5 } } : {}),
  };
}

test("the player mining cycle tags every cargo fence mining.cargoCommit and the gate marks all of them jumpable; an NPC commit tags mining.cargoCommitNpc and is never marked", (t) => {
  t.mock.method(playerCargo, "apply", () => ({ success: true, data: { changes: [] } }));
  t.mock.method(miningRuntimeState, "commitCargoDepletion", () => ({ success: true, data: {} }));
  const { flushes, posted } = spySeams(t);

  const beforePlayer = flushes.length, beforePlayerPosted = posted.length;
  const player = commits.commit(input({ cycleMs: 1_000, remaining: 1_000, player: true }));
  assert.equal(player.success, true, JSON.stringify(player));
  const playerFlushes = flushes.slice(beforePlayer).filter(f => f.table === TABLE);
  assert.equal(playerFlushes.length, 2, "intent + completed fences");
  assert.deepEqual(playerFlushes.map(f => f.caller), ["mining.cargoCommit", "mining.cargoCommit"],
    "the PLAYER branch carries mining.cargoCommit (M12: renamed tag -> RED)");
  const playerPosted = posted.slice(beforePlayerPosted).filter(p => p.table === TABLE);
  assert.deepEqual(playerPosted.map(p => p.jumpable), [true, true],
    "the gate marks both 1-row player fences jumpable (a renamed/broken producer -> not jumpable -> RED)");
  for (const p of playerPosted) assert.ok(p.rows <= 2, `the fence batches are small (${p.rows})`);

  ids.ROCK += 7; ids.SHIP += 7; ids.MODULE += 7;   // a fresh key for the non-player case
  const beforeNpc = flushes.length, beforeNpcPosted = posted.length;
  const npc = commits.commit(input({ cycleMs: 2_000, remaining: 990, player: false }));
  assert.equal(npc.success, true, JSON.stringify(npc));
  const npcFlushes = flushes.slice(beforeNpc).filter(f => f.table === TABLE);
  assert.equal(npcFlushes.length, 2, "intent + completed fences");
  assert.deepEqual(npcFlushes.map(f => f.caller), ["mining.cargoCommitNpc", "mining.cargoCommitNpc"],
    "the non-player branch is tagged separately (C2 player-only)");
  const npcPosted = posted.slice(beforeNpcPosted).filter(p => p.table === TABLE);
  assert.deepEqual(npcPosted.map(p => p.jumpable), [false, false], "an NPC/corp commit is never marked jumpable");
});

test("the items grant's fence is tagged mining.itemsGrant end-to-end: the real grant reaches store.flushTableSync with it, and playerMiningCargo forwards it", (t) => {
  const items = require("../src/services/inventory/itemStore");
  const { flushes } = spySeams(t);
  // (a) the real idempotent grant: the receipt+ore flush must carry the caller tag (fenceOptionsOf without syncWaitMs).
  const before = flushes.length;
  const grant = items.grantItemToOwnerLocationIdempotent(90_000_999, 777, 5, 30_370, 1,
    { receiptKey: "go1q77b:caller-tags:items", requireDurable: true, caller: "mining.itemsGrant" });
  assert.equal(grant.success, true, JSON.stringify(grant));
  const itemsFlushes = flushes.slice(before).filter(f => f.table === ITEMS);
  assert.ok(itemsFlushes.length >= 1, "the grant fenced the items table");
  assert.equal(itemsFlushes.at(-1).caller, "mining.itemsGrant",
    "itemStore.fenceOptionsOf carries a caller tag without syncWaitMs (M11 revert -> undefined -> RED)");

  // (b) the producer: playerMiningCargo.apply forwards the caller into that grant call.
  const captured = [];
  t.mock.method(items, "getIdempotentGrantReceipt", () => ({ success: true, found: false }));
  t.mock.method(items, "findItemById", () => ({ ownerID: 4_242, categoryID: 6, singleton: 1 }));
  t.mock.method(items, "getInventoryItemUnitVolume", () => 1);
  t.mock.method(items, "listContainerItems", () => []);
  t.mock.method(liveFitting, "buildShipResourceState", () => ({ cargoCapacity: 1_000 }));
  t.mock.method(items, "grantItemToOwnerLocationIdempotent", (ownerId, locationId, flagId, typeID, quantity, options) => {
    captured.push({ ownerId, locationId, flagId, typeID, quantity, options });
    return { success: true, data: {} };
  });
  const applied = playerCargo.apply({ characterID: 4_242, shipID: 555, flagID: items.ITEM_FLAGS.CARGO_HOLD,
    typeID: 34, quantity: 1, receiptKey: "go1q77b:caller-tags:forward" });
  assert.equal(applied.success, true, JSON.stringify(applied));
  assert.equal(captured.length, 1, "the grant path ran");
  assert.equal(captured[0].options && captured[0].options.caller, "mining.itemsGrant",
    "playerMiningCargo.apply forwards mining.itemsGrant (M11 call-site drop -> undefined -> RED)");
});
