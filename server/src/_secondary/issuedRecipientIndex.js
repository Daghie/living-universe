"use strict";

// LU's side index of stock's item indexes (services/inventory/itemStore.js, `byIssuedRecipient`).

const SHIP_CATEGORY_ID = 6;

// A wreck can be the last witness for paid shots from several different
// operations. This cache routes the exact recipient to its current hulls.
// It does not attest payment, damage, or durability.
function issuedRecipientKey(scope) {
  const { systemID, sceneKey, siteInstanceID, siteContentKey, targetID, targetTypeID, nativeBirth } = scope || {};
  if (![systemID, siteInstanceID, targetID, targetTypeID, nativeBirth]
    .every(value => Number.isSafeInteger(value) && value > 0) ||
    typeof sceneKey !== "string" || !sceneKey || typeof siteContentKey !== "string" || !siteContentKey) return null;
  return JSON.stringify([systemID, sceneKey, siteInstanceID, siteContentKey, targetID, targetTypeID, nativeBirth]);
}

function indexIssuedRecipients(indexes, item, rawItem, filing) {
  // Item type data can fall back independently of the owned items table.
  // Route an already-written receipt even if normalization cannot expose it.
  if (!rawItem?.issuedCombatAmmo ||
      (rawItem.categoryID !== SHIP_CATEGORY_ID && item.categoryID !== SHIP_CATEGORY_ID) ||
      (rawItem.singleton !== 1 && item.singleton !== 1)) return;
  for (let marker = rawItem.issuedCombatAmmo; marker?.schema === 1; marker = marker.pending?.previous) {
    for (const dispatch of [marker.dispatch, ...Object.values(marker.unresolvedFlights || {})]) {
      if (!dispatch?.scope?.retainedActor || !(dispatch.flight || dispatch.shot?.hit)) continue;
      const key = issuedRecipientKey(dispatch.scope);
      if (!key) continue;
      (filing.issuedRecipients ||= new Set()).add(key);
      if (!indexes.byIssuedRecipient.has(key)) indexes.byIssuedRecipient.set(key, new Set());
      indexes.byIssuedRecipient.get(key).add(item.itemID);
    }
  }
}

function unindexIssuedRecipients(indexes, itemID, filing) {
  if (!filing?.issuedRecipients) return;
  for (const key of filing.issuedRecipients) {
    const hulls = indexes.byIssuedRecipient.get(key);
    hulls?.delete(itemID);
    if (hulls?.size === 0) indexes.byIssuedRecipient.delete(key);
  }
}

module.exports = { indexIssuedRecipients, issuedRecipientKey, unindexIssuedRecipients };
