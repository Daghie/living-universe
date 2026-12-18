"use strict";

// #255 Phase 1: one treasury per faction, kept on the existing account
// (livingFactionAccounts) so the one-wallet rule holds and every write rides
// the account's existing durable checkpoint.
//
// THE LEDGER IS BOOKKEEPING, NEVER MONEY. It records, in whole cents and
// without loss, every way cash or escrow changes from the moment it opens:
//
//   cash + escrow = baseline + sources - sinks + proceeds - payments
//
// Sources are where money enters from nowhere (the Q1 opening grant, the Q2
// daily allowance, legacy starting capital, the retired war subsidy, legacy
// pirate ore sales) and are reported as such. Sinks are fees and tax. Proceeds
// are real buyers' payments; payments are what the faction paid sellers.
// Moving cash into escrow and back changes neither side. Call a note BEFORE
// the mutation it describes: a ledger that opens there takes the untouched
// balances as its baseline.
//
// Owner Q15 (4 Oct evening): all regions use the same available cash. Only
// the separate Q18 emergency budget is held aside; it is a claim, never cash.

const policy = require("./policy");

const SOURCES = Object.freeze(["opening", "allowance", "startingGrant", "warSubsidy", "pirateOreSale", "transfer"]);
// b27 L6b: "freight" = paid-hauler trip fees, an ISK sink (owner 16 Nov). Ledgers opened before it have no key.
const SINKS = Object.freeze(["broker", "tax", "loss", "freight"]);

const cents = value => {
  const result = Math.round(Number(value || 0) * 100);
  if (!Number.isSafeInteger(result)) throw Error("TREASURY_MONEY_INVALID");
  return result;
};
const whole = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw Error("TREASURY_AMOUNT_INVALID");
  return value;
};

function ensureLedger(account, nowMs = Date.now()) {
  if (account.ledger?.version === 1) return account.ledger;
  account.ledger = {
    version: 1, openedAtMs: nowMs,
    baseline: { cashCents: cents(account.cashISK), escrowCents: cents(account.escrowISK) },
    // Q16: balances that predate the ledger stay and are shown, not capped.
    legacy: { cashISK: Number(account.cashISK || 0), escrowISK: Number(account.escrowISK || 0),
      startingCapitalISK: Number(account.startingCapitalISK || 0), warSubsidyISK: Number(account.warSubsidyISK || 0),
      tradingAllowanceISK: Number(account.tradingAllowanceISK || 0), miningIncomeISK: Number(account.miningIncomeISK || 0) },
    sources: Object.fromEntries(SOURCES.map(kind => [kind, 0])),
    sinks: Object.fromEntries(SINKS.map(kind => [kind, 0])),
    proceedsCents: 0, paymentsCents: 0,
    openingGrant: null,
    treasury: null,
    contributions: { rows: [], totals: { units: 0, proceedsCents: 0, taxCents: 0, brokerCents: 0, basisCents: 0, contributionCents: 0 } },
    basis: {},
  };
  return account.ledger;
}

function noteSource(account, kind, amountCents, nowMs) {
  if (!SOURCES.includes(kind)) throw Error("TREASURY_SOURCE_UNKNOWN");
  const ledger = ensureLedger(account, nowMs);
  ledger.sources[kind] += whole(amountCents);
}
function noteSink(account, kind, amountCents, nowMs) {
  if (!SINKS.includes(kind)) throw Error("TREASURY_SINK_UNKNOWN");
  const ledger = ensureLedger(account, nowMs);
  ledger.sinks[kind] = (ledger.sinks[kind] || 0) + whole(amountCents);
}
function noteProceeds(account, amountCents, nowMs) { ensureLedger(account, nowMs).proceedsCents += whole(amountCents); }
function notePayment(account, amountCents, nowMs) { ensureLedger(account, nowMs).paymentsCents += whole(amountCents); }

// The conservation check: what the ledger says cash plus escrow must be.
function balance(account) {
  const ledger = account.ledger;
  if (!ledger) return null;
  const sum = values => Object.values(values).reduce((total, value) => total + value, 0);
  const expectedCents = ledger.baseline.cashCents + ledger.baseline.escrowCents + sum(ledger.sources) -
    sum(ledger.sinks) + ledger.proceedsCents - ledger.paymentsCents;
  const actualCents = cents(account.cashISK) + cents(account.escrowISK);
  return { expectedCents, actualCents, balanced: expectedCents === actualCents };
}

// Q1: one opening grant per faction treasury, exactly once. The receipt sits
// on the account beside the cash it adds, so they persist in the same write.
// A later change of the configured amount grants nothing more.
function grantOpening(account, amountISK, nowMs, { existingWorld }) {
  const ledger = ensureLedger(account, nowMs);
  if (ledger.openingGrant) return 0;
  const amountCents = whole(cents(amountISK));
  noteSource(account, "opening", amountCents, nowMs);
  account.cashISK = (cents(account.cashISK) + amountCents) / 100;
  account.updatedAtMs = nowMs;
  ledger.openingGrant = { receiptID: `faction-opening:${account.factionID}`, amountISK: amountCents / 100,
    grantedAtMs: nowMs, existingWorld: Boolean(existingWorld) };
  return amountCents / 100;
}

// Legacy regional allocations and the central reserve were only claims on
// this wallet. Discarding them changes no money, escrow or pending trade.
// In particular, preserve a depleted emergency budget and its profit watermark.
function migrate(account) {
  const saved = account.ledger?.treasury;
  if (!saved || saved.version === 2) return false;
  whole(saved.emergencyCents);
  // Listing fees may leave cumulative contribution below zero. It remains a
  // signed whole-cent watermark, not a nonnegative spending amount.
  if (!Number.isSafeInteger(saved.profitMarkCents)) throw Error("TREASURY_AMOUNT_INVALID");
  saved.version = 2;
  delete saved.centralCents;
  delete saved.allocations;
  delete saved.weights;
  normalize(saved, cents(account.cashISK));
  return true;
}

// Not every debit checks the reserve, so cash can still fall below it.
function normalize(treasury, cashCents) {
  treasury.emergencyCents = Math.min(whole(treasury.emergencyCents), Math.max(0, cashCents));
}

// Q18: reserve 5% once; thereafter only realized profit replenishes it.
// Keep the regions argument for saved callers; it cannot restrict spending.
function rebalance(account, regions, nowMs, { force = false } = {}) {
  const ledger = ensureLedger(account, nowMs);
  migrate(account);
  const previous = ledger.treasury;
  const cashCents = Math.max(0, cents(account.cashISK));
  if (previous) normalize(previous, cashCents);
  if (!force && previous && nowMs - previous.rebalancedAtMs < policy.REBALANCE_INTERVAL_MS) return previous;
  const emergencyTarget = Math.floor(cashCents * policy.EMERGENCY_SHARE);
  const profit = Math.max(0, ledger.contributions.totals.contributionCents - (previous?.profitMarkCents || 0));
  const emergencyCents = previous ? Math.min(emergencyTarget, previous.emergencyCents + profit) : emergencyTarget;
  ledger.treasury = { version: 2, rebalancedAtMs: nowMs, emergencyCents,
    profitMarkCents: ledger.contributions.totals.contributionCents };
  normalize(ledger.treasury, cashCents);
  return ledger.treasury;
}

// The same balance in every region, including regions without factories.
function spendable(account, regionID) {
  migrate(account);
  const treasury = account.ledger?.treasury;
  if (!treasury) return Math.max(0, cents(account.cashISK));
  normalize(treasury, cents(account.cashISK));
  return Math.max(0, cents(account.cashISK)) - treasury.emergencyCents;
}

// The exchange debits cash/escrow immediately after this check, then saves
// both with its intent before any await. There is no second spending balance.
function spend(account, regionID, amountCents) {
  whole(amountCents);
  if (spendable(account, regionID) < amountCents) throw Error("FACTION_CASH_UNAVAILABLE");
  return { version: 2, amountCents, refunded: false };
}

// Cash is refunded by the exchange. A legacy regional debit remains a saved
// trade receipt, but its replay must never reintroduce regional claims.
function refund(account, debit) {
  migrate(account);
  const treasury = account.ledger?.treasury;
  if (!treasury || !debit || debit.refunded) return;
  debit.refunded = true;
  normalize(treasury, cents(account.cashISK));
}

module.exports = { SOURCES, SINKS, cents, ensureLedger, noteSource, noteSink, noteProceeds, notePayment,
  balance, grantOpening, rebalance, spendable, spend, refund, normalize, migrate };
