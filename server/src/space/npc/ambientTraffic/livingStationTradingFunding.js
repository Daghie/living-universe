"use strict";

const DAY_MS = 86_400_000;

// Allowances are issued once for the current day. A restart, repeated review or
// long downtime never accumulates missed payments.
function fundTradingAccount(account, nowMs, dailyAllowanceISK) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !Number.isSafeInteger(dailyAllowanceISK) || dailyAllowanceISK < 0) {
    throw new Error("STATION_TRADING_FUNDING_INVALID");
  }
  const day = Math.floor(nowMs / DAY_MS);
  if (account.lastTradingAllowanceDay !== undefined && account.lastTradingAllowanceDay >= day) return 0;
  const cashCents = Math.round(Number(account.cashISK) * 100);
  const nextCents = cashCents + dailyAllowanceISK * 100;
  const totalCents = Math.round(Number(account.tradingAllowanceISK || 0) * 100) + dailyAllowanceISK * 100;
  if (!Number.isSafeInteger(cashCents) || cashCents < 0 ||
      !Number.isSafeInteger(nextCents) || !Number.isSafeInteger(totalCents)) {
    throw new Error("STATION_TRADING_CASH_INVALID");
  }
  if (account.openingTradingCashISK === undefined) {
    account.openingTradingCashISK = account.cashISK;
    account.openingTradingEscrowISK = Number(account.escrowISK || 0);
    account.tradingStartedAtMs = nowMs;
  }
  account.fundingPolicy = "bounded-station-trading";
  // #255 Q2: the allowance stays, recorded and reported as an explicit source.
  require("../../../_secondary/factionMarkets/treasury").noteSource(account, "allowance", dailyAllowanceISK * 100, nowMs);
  account.cashISK = nextCents / 100;
  account.lastTradingAllowanceDay = day;
  account.tradingAllowanceISK = totalCents / 100;
  account.updatedAtMs = nowMs;
  (account.fundingEvents ||= []).push({ kind: "trading-allowance", amountISK: dailyAllowanceISK, atMs: nowMs });
  if (account.fundingEvents.length > 100) account.fundingEvents.shift();
  return dailyAllowanceISK;
}

module.exports = { fundTradingAccount, DAY_MS };
