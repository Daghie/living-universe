"use strict";

// The saved identity of a faction stock move. Refinery recovery compares saved
// receipts against it, so changing it orphans every saved fingerprint.
function operationFingerprint(status, details, items, collection = null) {
  return JSON.stringify([status, Number(details.stationID), items,
    details.actorID || "", details.shipTypeID || 0, details.destinationStationID || 0,
    ...(collection ? [collection] : [])]);
}

// b31 token diagnostic (log-only): the collision error carries the stored status and both fingerprint texts as NON-enumerable
// detail, so the economy WARN can name which input differs. Message, type and own keys are unchanged.
function tokenCollision(old, fingerprint) {
  const error = new Error("FACTION_TOKEN_COLLISION");
  Object.defineProperty(error, "collisionDetail", { value: { status: old && old.status, stored: old && old.fingerprint, next: fingerprint }, enumerable: false });
  return error;
}

module.exports = { operationFingerprint, tokenCollision };
