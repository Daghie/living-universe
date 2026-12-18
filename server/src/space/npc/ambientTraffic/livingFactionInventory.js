"use strict";

// Pool stock becomes real, corporation-custodied inventory before the native
// industry API can consume it. The inventory grant and pool reservation each
// have durable receipts; a restart resumes the same handoff.
function issueInventory({ pool, itemStore, corporationID, stationID, locationID, flagID, token, items }) {
  let reservation = pool.getOperation(corporationID, token);
  if (!reservation) {
    if (!items.length) return { success: true };
    pool.reserve({ corporationID, stationID, token, items, authority: "faction-factory-inventory",
      reason: "Issue materials to native industry custody", locationID, flagID });
    reservation = pool.getOperation(corporationID, token);
  }
  if (reservation.locationID !== locationID || reservation.flagID !== flagID || reservation.stationID !== stationID) {
    throw new Error("FACTION_INVENTORY_CUSTODY_COLLISION");
  }
  if (reservation.status === "issued") return { success: true, replayed: true };
  if (reservation.status !== "reserved") return { success: false, errorMsg: "FACTION_INVENTORY_ALREADY_SETTLED" };
  const result = itemStore.grantItemsToOwnerLocationIdempotent(corporationID, locationID, flagID,
    reservation.items.map(item => ({ itemType: item.typeID, quantity: item.quantity })),
    { receiptKey: token });
  if (!result?.success || !result.durable) return { success: false, errorMsg: "FACTION_INVENTORY_GRANT_PENDING" };
  return pool.issue({ corporationID, token });
}
module.exports = { issueInventory };
