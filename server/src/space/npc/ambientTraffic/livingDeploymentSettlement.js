"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");

// b31 P3b F7-1 (R19): callers that wait on the credit (the mining refit) must tell 'deferred because the stock fence is owed'
// (retry, quietly) from 'refused' (report it): creditDemand returns false for both, so the owed deferral is remembered here.
const owedDeferred = new WeakSet();
const owedDeferral = demand => owedDeferred.has(demand);
function creditDemand(ledger, demand, nowMs) {
  if (demand && typeof demand === "object") owedDeferred.delete(demand);
  if (!demand || demand.status !== "fulfilled" || demand.stockCreditedAtMs > 0) return false;
  if (!(Number(demand.corporationID) > 0) || !(Number(demand.stationID) > 0)) return false;
  const items = demand.requirements || [];
  if (!items.length || !items.every(item => Number(demand.fulfilledQuantities?.[item.typeID] || 0) >= item.quantity)) return false;
  const result = ledger.deployments.credit({
    corporationID: Number(demand.corporationID), stationID: Number(demand.stationID),
    token: `replacement:${demand.demandID}:${demand.createdAtMs}` +
      (demand.stockCreditRevision > 0 ? `:restock:${demand.stockCreditRevision}` : ""),
    shipTypeID: Number(demand.shipTypeID) || 0,
    authority: "living-economy", reason: `replacement demand ${demand.demandID} fulfilled`,
    items, nowMs,
  });
  if (!result.success) {
    // A credit result that is itself pending (R19 F7-1 note) is an owed deferral too, not a refusal.
    if (require("../../../_secondary/persistencePending").isPending(result)) owedDeferred.add(demand);
    return false;
  }
  // b31 P3b F9 (R19): the latch is the economy table's proof that the stock credit landed. While the stock ledger still owes
  // its fence the credit is only in the cache: do not latch; the next pass replays the same token (idempotent) and latches
  // once the mark is clear.
  if (typeof ledger.stockOwedMark === "function" && ledger.stockOwedMark()) { owedDeferred.add(demand); return false; }
  demand.stockCreditedAtMs = nowMs;
  return true;
}

function retryCompleted(state, ledger, nowMs, reportFailure) {
  for (const demand of Object.values(state.replacementDemands || {})) {
    try {
      creditDemand(ledger, demand, nowMs);

    } catch (error) {
      failItem(state, "replacementDemand", demand, error, nowMs, reportFailure);
    }
  }
}

module.exports = { creditDemand, owedDeferral, retryCompleted };
