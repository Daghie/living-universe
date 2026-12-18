"use strict";
const crypto = require("node:crypto");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const sum = values => Object.values(values || {}).reduce((total, units) => total + Number(units), 0);

// This settles the mining custody mirror after faction stock has credited the
// frozen cargo. It never calls the mining delivery stock-credit callback.
function createMiningSafeReturns(d) {
  return function returnHolding(row) {
    const corp = row.corpDelivery || null;
    const id = corp?.manifestID || "lu-safe-return:" + crypto.createHash("sha256").update(row.id).digest("hex");
    const address = `/deliveriesByManifestID/${id}`, prior = d.read(address);
    if (corp && (JSON.stringify(prior?.corpOp) !== JSON.stringify(corp.corpOp) || prior?.fingerprint !== corp.fingerprint))
      throw Error("CORP_MINING_CUSTODY_RECEIPT_COLLISION");
    if (prior && (!corp || prior.status === "delivered")) {
      if (corp) return d.fenceCorpDelivery() ? { success: true, receipt: copy(prior), ledger: copy(d.read("/ledger")) } : { success: false };
      if (prior.safeReturnID !== row.id || prior.sourceEntityID !== row.entityID || prior.destinationID !== row.stationID)
        throw Error("SAFE_RETURN_MINING_RECEIPT_COLLISION");
      d.flush(); return { success: true, receipt: copy(prior), ledger: copy(d.read("/ledger")) };
    }
    const holdAddress = `/holdingsByEntityID/${row.entityID}`, holdings = d.read(holdAddress);
    if (!holdings || !Object.keys(holdings).length) return { success: !corp };
    const ledger = copy(d.read("/ledger"));
    if (!ledger) throw Error("SAFE_RETURN_MINING_LEDGER_REQUIRED");
    const cargo = new Map(row.cargo.map(item => [Number(item.typeID), Number(item.quantity)]));
    const lines = Object.entries(holdings).map(([typeID, units]) => ({ typeID: Number(typeID), units: Number(units) }));
    for (const line of lines) {
      if (!Number.isSafeInteger(line.units) || line.units <= 0 || (cargo.get(line.typeID) || 0) < line.units ||
          Number(ledger.outstandingUnitsByTypeID?.[line.typeID] || 0) < line.units)
        throw Error("SAFE_RETURN_MINING_CARGO_MISMATCH");
      ledger.deliveredUnitsByTypeID[line.typeID] = Number(ledger.deliveredUnitsByTypeID[line.typeID] || 0) + line.units;
      const left = ledger.outstandingUnitsByTypeID[line.typeID] - line.units;
      if (left) ledger.outstandingUnitsByTypeID[line.typeID] = left;
      else delete ledger.outstandingUnitsByTypeID[line.typeID];
    }
    ledger.deliveredUnits = sum(ledger.deliveredUnitsByTypeID);
    ledger.outstandingUnits = sum(ledger.outstandingUnitsByTypeID);
    ledger.deliveryCount = Number(ledger.deliveryCount || 0) + 1;
    const serial = Number(d.read("/meta/nextManifestSerial") || 1);
    if (corp && (sum(holdings) !== corp.totalUnits ||
        corp.lines.some(line => holdings[line.typeID] !== line.units))) throw Error("CORP_MINING_CUSTODY_LEDGER_MISMATCH");
    const receipt = corp ? { ...corp, status: "delivered", stockCredit: "credited", cargoPlan: undefined,
      deliveredAtMs: row.atMs, stockReceipt: row.id } : { version: ledger.version, status: "delivered", manifestID: id, serial,
      safeReturnID: row.id, sourceEntityID: row.entityID, destinationID: row.stationID, trigger: "noncombat-safe-return",
      stockCredit: "credited", stockReceipt: row.id, lines, totalUnits: sum(holdings), deliveredAtMs: row.atMs };
    const changes = [["/ledger", ledger], [address, receipt], ["/meta/nextManifestSerial", serial + 1], [holdAddress, null]];
    const previous = changes.map(([key]) => [key, copy(d.read(key))]);
    try {
      for (const [key, value] of changes) if (!(value === null ? d.remove(key) : d.write(key, value)))
        throw Error("SAFE_RETURN_MINING_WRITE_FAILED");
    } catch (error) {
      for (const [key, value] of previous) if (!(value == null ? d.remove(key) : d.write(key, value)))
        throw Error("SAFE_RETURN_MINING_ROLLBACK_FAILED");
      throw error;
    }
    // A failed fence keeps the cache ahead. Replaying the same receipt fences
    // all four rows before allowing native removal or updating service caches.
    if (corp && !d.fenceCorpDelivery()) return { success: false, staged: true, ledger };
    if (!corp) d.flush();
    return { success: true, receipt: copy(receipt), ledger };
  };
}
module.exports = { createMiningSafeReturns };
