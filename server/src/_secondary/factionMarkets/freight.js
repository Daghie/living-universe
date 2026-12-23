"use strict";

// b27 L6b: paid haulers. A faction's market pick-up or import trip pays a freight fee when its goods arrive, and the
// fee is an ISK SINK: it leaves the game (owner 16 Nov 14:27), booked as the ledger sink "freight" next to broker,
// tax and loss. Behind livingEconomyMarketFreightFeesEnabled (shipped default on): off, the exchange gets no fee hook.
// Design + review: internal-docs/reviewers/market/DESIGN-b27-L6b-paid-haulers-20261117.md (section 7 = must-fix).
//
//   fee     = base + jumps x m3 x rate              (jumps: the loaded leg; m3: the delivered cargo)
//   charged = min(fee, 5% of the delivered value, today's cap left, spendable cash now)   - never negative, never below 0
//   cap     = 0.25% of spendable cash at the faction's first fee of the sim day (account.freightDay)
//
// The exchange calls the hook inside collect(tradeID, delivered=true), in the same synchronous block and save as the
// arrival credit: charged once (a settled row returns early; the row keeps freightFeeCents), never for a refunded,
// rejected or lost trip (those never reach the delivered branch).

const treasury = require("./treasury");

const DAY_MS = 86_400_000;
const DEFAULT_BASE_ISK = 50_000;
const DEFAULT_RATE_ISK = 5;           // per m3 per jump [A]
const DAILY_CAP_SHARE = 0.0025;       // 0.25% of spendable cash per day (owner)
const TRIP_VALUE_SHARE = 0.05;        // no trip pays more than 5% of what it delivers (review Q1)

const baseOf = value => { const n = Number(value); return Number.isFinite(n) && n >= 0 && n <= 10_000_000 ? n : DEFAULT_BASE_ISK; };
const rateOf = value => { const n = Number(value); return Number.isFinite(n) && n >= 0 && n <= 1_000 ? n : DEFAULT_RATE_ISK; };

// The trip's loaded leg and cargo, read off the collection job (the return leg carries the goods).
function tripOf(row, job) {
  const spec = job?.returnRouteSpec || job?.routeSpec;
  const jumps = Math.max(0, (Array.isArray(spec?.systemIDs) ? spec.systemIDs.length : 1) - 1);
  const unitM3 = Number(job?.quantity) > 0 ? Number(job.cargoVolume || 0) / Number(job.quantity) : 0;
  const m3 = Math.max(0, Number(row.quantity || 0) * (Number.isFinite(unitM3) ? unitM3 : 0));
  return { jumps, m3 };
}

function feeCents({ jumps, m3 }, { baseISK = DEFAULT_BASE_ISK, rateISK = DEFAULT_RATE_ISK } = {}) {
  return Math.max(0, Math.round((baseOf(baseISK) + jumps * m3 * rateOf(rateISK)) * 100));
}

// The hook the exchange calls: books the sink, debits cash, records the trip on the row, returns the cents charged.
// RULING (coordinator d617d0ef, 17 Nov): pirate hauls are SKIPPED - pirate wallets are never refilled and their
// pick-ups have their own daily cash cap (b27 Card 2). A pirate trip returns undefined: no fee, no row fields,
// exactly as with the switch off. `isPirate(corporationID)` is the employer's pirate flag.
function createFreightFee({ baseISK, rateISK, isPirate = () => false } = {}) {
  return function freightFee(row, job, funds, nowMs) {
    if (isPirate(row.corporationID)) return undefined;
    const trip = tripOf(row, job);
    const full = feeCents(trip, { baseISK, rateISK });
    const day = Math.floor(Number(nowMs) / DAY_MS);
    if (funds.freightDay?.day !== day) {
      funds.freightDay = { day, capCents: Math.floor(Math.max(0, treasury.spendable(funds)) * DAILY_CAP_SHARE), usedCents: 0 };
    }
    const valueCents = Math.round(Number(row.price || 0) * 100) * Number(row.quantity || 0);
    const cashCents = Math.max(0, treasury.cents(funds.cashISK));
    // Review must-fix: never below 0 cash, and never into the emergency budget (spendable <= cash).
    const spendableCents = Math.min(cashCents, Math.max(0, treasury.spendable(funds)));
    const charged = Math.max(0, Math.min(full, Math.floor(valueCents * TRIP_VALUE_SHARE),
      funds.freightDay.capCents - funds.freightDay.usedCents, spendableCents));
    if (charged > 0) {
      treasury.noteSink(funds, "freight", charged, nowMs); // noted before the cash moves (conservation)
      funds.cashISK = (cashCents - charged) / 100;
      funds.freightDay.usedCents += charged;
    }
    row.freightJumps = trip.jumps;
    row.freightM3 = Math.round(trip.m3 * 100) / 100;
    row.freightFeeFullCents = full;
    return charged;
  };
}

// Monitor (snapshot): per faction, trips charged, fee and waived totals, today's cap and the latest trips.
function summarize(rows, employerOf, { recent = 5 } = {}) {
  const byFaction = new Map();
  for (const row of rows) {
    if (row?.kind !== "buy" || row.freightFeeCents === undefined) continue;
    const factionID = employerOf(row.corporationID)?.factionID;
    if (!factionID) continue;
    const entry = byFaction.get(factionID) || { factionID, trips: 0, feeISK: 0, waivedISK: 0, recent: [] };
    entry.trips += 1;
    entry.feeISK += row.freightFeeCents / 100;
    entry.waivedISK += Math.max(0, (row.freightFeeFullCents || 0) - row.freightFeeCents) / 100;
    entry.recent.push({ tradeID: row.tradeID, typeID: row.typeID, quantity: row.quantity, jumps: row.freightJumps,
      m3: row.freightM3, feeISK: row.freightFeeCents / 100, fullFeeISK: (row.freightFeeFullCents || 0) / 100,
      settledAtMs: row.collectedAtMs || row.settledAtMs || 0 });
    byFaction.set(factionID, entry);
  }
  return [...byFaction.values()].map(entry => ({ ...entry,
    feeISK: Math.round(entry.feeISK * 100) / 100, waivedISK: Math.round(entry.waivedISK * 100) / 100,
    recent: entry.recent.sort((a, b) => b.settledAtMs - a.settledAtMs).slice(0, recent) }))
    .sort((a, b) => a.factionID - b.factionID);
}

module.exports = { createFreightFee, tripOf, feeCents, summarize, DEFAULT_BASE_ISK, DEFAULT_RATE_ISK, DAILY_CAP_SHARE,
  TRIP_VALUE_SHARE, DAY_MS };
