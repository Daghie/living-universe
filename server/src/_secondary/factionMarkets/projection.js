"use strict";

// #255 Phase 1: the operator view of faction markets. A pure projection over
// the economy state (livingEconomyInspector's rule): no store, no config.
//
// Per faction: cash and escrow, whether the ledger balances, every money
// source and sink, the opening grant, balances that predate the ledger (Q16:
// kept and shown, never capped), emergency budget, open asks and held trades,
// and the named blockers the last reviews hit.

const { balance } = require("./treasury");

const LARGE_LEGACY_BALANCE_ISK = 1_000_000_000;
const isk = centsValue => Math.round(Number(centsValue || 0)) / 100;

// `employerOf(corporationID)` names a trade's faction; the caller supplies it.
function summarizeFactionMarkets(state, nowMs = Date.now(), { employerOf = () => null } = {}) {
  const factions = Object.values(state?.procurement?.factions || {});
  const trades = Object.values(state?.stationTrades || {});
  const blockers = state?.factionMarkets?.blockers || {};
  const asks = new Map(), held = new Map();
  for (const trade of trades) {
    const factionID = employerOf(trade.corporationID)?.factionID;
    if (!factionID) continue;
    if (trade.kind === "sell" && ["reserving", "placing", "open", "cancelling"].includes(trade.status)) {
      const row = asks.get(factionID) || { count: 0, oldestCreatedAtMs: null };
      row.count += 1;
      row.oldestCreatedAtMs = row.oldestCreatedAtMs === null ? trade.createdAtMs : Math.min(row.oldestCreatedAtMs, trade.createdAtMs);
      asks.set(factionID, row);
    }
    if (trade.holdReason) held.set(factionID, (held.get(factionID) || 0) + 1);
  }
  return {
    factions: factions.map(account => {
      const ledger = account.ledger;
      const check = balance(account);
      const open = asks.get(account.factionID);
      return {
        factionID: account.factionID,
        cashISK: Number(account.cashISK || 0),
        escrowISK: Number(account.escrowISK || 0),
        ledgerBalanced: check ? check.balanced : null,
        ledgerDifferenceISK: check ? isk(check.actualCents - check.expectedCents) : null,
        sourcesISK: ledger ? Object.fromEntries(Object.entries(ledger.sources).map(([kind, value]) => [kind, isk(value)])) : null,
        sinksISK: ledger ? Object.fromEntries(Object.entries(ledger.sinks).map(([kind, value]) => [kind, isk(value)])) : null,
        proceedsISK: ledger ? isk(ledger.proceedsCents) : 0,
        paymentsISK: ledger ? isk(ledger.paymentsCents) : 0,
        openingGrant: ledger?.openingGrant || null,
        legacyBalance: ledger ? { ...ledger.legacy, large: ledger.legacy.cashISK >= LARGE_LEGACY_BALANCE_ISK } : null,
        treasury: ledger?.treasury ? {
          rebalancedAtMs: ledger.treasury.rebalancedAtMs,
          spendableISK: Math.max(0, Number(account.cashISK || 0) - isk(ledger.treasury.emergencyCents)),
          emergencyISK: isk(ledger.treasury.emergencyCents),
        } : null,
        contributionISK: ledger ? isk(ledger.contributions.totals.contributionCents) : 0,
        openAsks: open ? { count: open.count, oldestAgeMs: Math.max(0, nowMs - open.oldestCreatedAtMs) } : { count: 0, oldestAgeMs: 0 },
        heldTrades: held.get(account.factionID) || 0,
        blockers: blockers[account.factionID] || {},
      };
    }),
    estateDispatchBlocker: state?.estateDispatchBlocker || null,
    // b27 L7: trade-war campaigns (open, and closed in the last 7 days kept by campaigns.js); [] while the switch is off.
    // Market lane C: the rows carry the war score (units the campaign moved) and its top movers, read from the
    // durable fills; nothing here writes. See warStatus.js.
    tradeWars: require("./warStatus").summarizeTradeWars(state, nowMs),
  };
}

module.exports = { summarizeFactionMarkets, LARGE_LEGACY_BALANCE_ISK };
