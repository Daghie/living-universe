"use strict";

const { createHash } = require("node:crypto");
const hash = value => createHash("sha256").update(value).digest("hex");

// Permanent, compact credit proof belongs to the issued fit's custody row,
// alongside the credited balances. The latest display receipt is not authority.
function proof(details) {
  if (!String(details.operationID || "").trim()) throw Error("SAFE_RETURN_IDENTITY_REQUIRED");
  return { key: hash(String(details.operationID)), fingerprint: hash(JSON.stringify([
    details.issueToken, details.generation || 0, details.actorID, details.shipTypeID,
    details.entityID, details.projectionID || "", details.stationID,
    details.cargo || [], details.otherCargo || details.cargo || [], details.freight || null,
  ])), legacyFingerprint: JSON.stringify([details.actorID, details.entityID, details.projectionID || "",
    details.stationID, details.cargo]) };
}

function credited(op, details, credit) {
  const saved = op.safeReturnCredits?.[credit.key];
  if (saved) {
    if (saved.fingerprint !== (saved.version === 1 ? credit.legacyFingerprint : credit.fingerprint))
      throw Error("SAFE_RETURN_RECEIPT_COLLISION");
    return true;
  }
  if (op.safeReturn?.operationID !== details.operationID) return false;
  if (op.safeReturn.fingerprint !== credit.legacyFingerprint && op.safeReturn.fingerprint !== credit.fingerprint)
    throw Error("SAFE_RETURN_RECEIPT_COLLISION");
  return true;
}

function remember(op, credit) {
  const credits = op.safeReturnCredits ||= {};
  // Preserve a pre-upgrade latest receipt before a later return replaces it.
  if (op.safeReturn?.operationID) {
    const priorKey = hash(String(op.safeReturn.operationID));
    credits[priorKey] ||= { version: 1, fingerprint: op.safeReturn.fingerprint };
  }
  credits[credit.key] = { version: 2, fingerprint: credit.fingerprint };
}

module.exports = { proof, credited, remember };
