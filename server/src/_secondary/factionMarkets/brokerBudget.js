"use strict";

// b22 C3 (#355): ONE per-faction daily broker budget, shared by the old sell branch and the surplus
// path. It lives in runtimeState.stationTradingLegacyBrokerDays (one entry per faction, today only):
// fixed at the faction's first listing attempt of the day as percent x spendable, spent by the broker
// fee the exchange really DEBITED.
//
// S1: the exchange debits the fee before place(). A place() that throws leaves the fee paid, so the
// fee is counted from the onCreated callback (which runs before place()), once per row.

const DAY_MS = 86_400_000;
const DEFAULT_PERCENT = 0.25;

function createBrokerBudget({ state, nowMs, percent = DEFAULT_PERCENT }) {
  const today = Math.floor(nowMs / DAY_MS);
  const days = () => (state.stationTradingLegacyBrokerDays ||= {});
  const counted = new WeakSet(), countedTrades = new Set();
  const share = Number(percent) >= 0 && Number(percent) <= 1 ? Number(percent) : DEFAULT_PERCENT;

  // The faction's entry of today; created on the first call of the day from `spendableISK`.
  function dayFor(factionID, spendableISK) {
    const rows = days();
    const row = rows[factionID];
    if (row && row.day === today) return row;
    return rows[factionID] = { day: today, budgetISK: Math.max(0, Number(spendableISK) || 0) * share / 100, spentISK: 0 };
  }

  const left = row => row.budgetISK - row.spentISK;

  // Adds one listing's DEBITED fee, once per row object (the stage wrapper calls onCreated twice).
  function count(factionID, row) {
    if (!row || typeof row !== "object" || counted.has(row)) return false;
    if (row.tradeID && countedTrades.has(row.tradeID)) return false;
    const fee = Number(row.brokerFeeISK);
    if (!(fee > 0)) return false;
    counted.add(row);
    if (row.tradeID) countedTrades.add(row.tradeID);
    const entry = days()[factionID];
    // Never reachable through dayFor-first callers; a missing entry blocks the rest of the day.
    (entry && entry.day === today ? entry : days()[factionID] = { day: today, budgetISK: 0, spentISK: 0 }).spentISK += fee;
    return true;
  }

  // The listing callback: counts before place() runs.
  const onCreated = (factionID, ...next) => row => { count(factionID, row); for (const fn of next) fn?.(row); };

  return { today, dayFor, left, count, onCreated };
}

// The configured percent: the new key when it is a number in 0-1, else the old b21.x key, else the default.
function resolvePercent(config = {}) {
  for (const key of ["livingEconomyFactionSellDailyBrokerBudgetPercent", "livingEconomyFactionLegacySellDailyBrokerBudgetPercent"]) {
    const value = config[key], percent = Number(value);
    if (value !== undefined && value !== null && value !== "" && percent >= 0 && percent <= 1) return percent;
  }
  return DEFAULT_PERCENT;
}

module.exports = { createBrokerBudget, resolvePercent, DEFAULT_PERCENT };
