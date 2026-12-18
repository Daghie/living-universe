"use strict";

// Retires the custody receipts of explorer loot once the site they came from
// is gone from eve.js.
//
// Each stack an explorer loots out of a hacked can moves with an idempotency
// key "dc-explore:<instanceID>:<canItemID>:<itemID>" (exploreSites.lootCan)
// or "dc-ongrid-explore:<instanceID>:<canItemID>:<itemID>" (onGridExplore).
// eve.js keeps a receipt per key in the items table forever unless the caller
// retires it, and its receipt ledger is scanned and cloned whole in several
// places, so the receipts piled up (8,409 of them in the perf base world).
//
// When no retry can happen: a key is only ever built from an item that is in
// that site's can, and a can only exists while its dungeon instance does. Once
// eve.js no longer has the instance (dungeonRuntime.purgeInstance deleted it),
// its cans are gone, and the instanceID never comes back: eve.js allocates
// instance IDs from nextInstanceSequence and never reuses one. So no key with
// that instanceID can be built again, and its receipts protect nothing.
// A site that is only completed (still in eve.js) keeps its receipts.
//
// Even a replay of a retired key cannot pay twice: both loot paths move a
// whole stack by its itemID, which eve.js never reuses, and with no receipt a
// local move falls through to the source check (itemCustody's
// executeLocalInventoryTransfer), which refuses an item no longer in the can
// (ITEM_CUSTODY_SOURCE_MISMATCH, or ITEM_NOT_FOUND once it merged). The
// instance argument above is what makes the replay impossible; this is what
// makes it harmless.
//
// deps:
//   instanceExists(instanceID) -> true | false | null (null: cannot tell, keep)
//   retireReceipts(keys) -> { success }            itemCustody.retireCommittedReceipts
//   pruneReceipts(predicate) -> { success, removed } itemStore.pruneIdempotentGrantReceipts;
//     the predicate sees each receipt (a copy) and returns true to drop it
//   log?

const KEY_PATTERN = /^(dc-explore|dc-ongrid-explore):(\d+):\d+:\d+$/;
const LOCAL_CUSTODY_PREFIX = "item-custody:local:";

function instanceIDOfKey(key) {
  const match = KEY_PATTERN.exec(String(key || ""));
  return match ? Number(match[2]) : 0;
}

function createLootReceipts(deps = {}) {
  for (const name of ["instanceExists", "retireReceipts", "pruneReceipts"]) {
    if (typeof deps[name] !== "function") throw new TypeError(`createLootReceipts requires ${name}`);
  }
  const { instanceExists, retireReceipts, pruneReceipts } = deps;
  const log = deps.log || null;
  const keysByInstance = new Map(); // instanceID -> Set of keys looted this run

  function gone(instanceID) {
    try {
      return instanceExists(instanceID) === false;
    } catch (_) {
      return false; // cannot tell: keep
    }
  }

  // A loot move that succeeded: its key is retired once its site is gone.
  function note(key) {
    const instanceID = instanceIDOfKey(key);
    if (!instanceID) return;
    if (!keysByInstance.has(instanceID)) keysByInstance.set(instanceID, new Set());
    keysByInstance.get(instanceID).add(String(key));
  }

  // Retires the keys of every noted site eve.js no longer has. Cheap: one
  // lookup per noted site, no ledger scan. Returns the number of keys sent.
  function sweep() {
    let sent = 0;
    for (const [instanceID, keys] of [...keysByInstance]) {
      if (!gone(instanceID)) continue;
      let result = null;
      try {
        result = retireReceipts([...keys]);
      } catch (error) {
        if (log) log.warn(`[ExploreLoot] receipts of site ${instanceID} not retired: ${error.message}`);
        continue;
      }
      if (!result || result.success !== true) {
        if (log) log.warn(`[ExploreLoot] receipts of site ${instanceID} not retired: ${(result && result.errorMsg) || "unknown"}`);
        continue; // kept: tried again on the next sweep
      }
      sent += keys.size;
      keysByInstance.delete(instanceID);
    }
    return sent;
  }

  // Once, at start: the completed explorer loot receipts an earlier run left
  // behind, for sites eve.js no longer has. Reads the whole ledger.
  function pruneLeftovers() {
    const known = new Map(); // instanceID -> gone, asked once per site
    let result = null;
    try {
      result = pruneReceipts((receipt) => {
        if (!receipt || receipt.state !== "completed") return false;
        if (!String(receipt.receiptKey || "").startsWith(LOCAL_CUSTODY_PREFIX)) return false;
        const custody = receipt.metadata && receipt.metadata.itemCustody;
        const instanceID = instanceIDOfKey(custody && custody.idempotencyKey);
        if (!instanceID) return false;
        if (!known.has(instanceID)) known.set(instanceID, gone(instanceID));
        return known.get(instanceID);
      });
    } catch (error) {
      if (log) log.warn(`[ExploreLoot] leftover receipts not pruned: ${error.message}`);
      return 0;
    }
    if (!result || result.success !== true) {
      if (log) log.warn(`[ExploreLoot] leftover receipts not pruned: ${(result && result.errorMsg) || "unknown"}`);
      return 0;
    }
    if (log && result.removed > 0) log.info(`[ExploreLoot] retired ${result.removed} explorer loot receipts of sites eve.js no longer has`);
    return result.removed || 0;
  }

  return Object.freeze({ note, sweep, pruneLeftovers, pendingSites: () => keysByInstance.size });
}

module.exports = { createLootReceipts, instanceIDOfKey };
