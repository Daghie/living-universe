"use strict";

const path = require("node:path");
const { integer } = require(path.join(__dirname, "ledger"));

function reservePlan({ onHand, inbound = 0, openBuys = 0, minimum, desired, saleThreshold }) {
  for (const value of [onHand, inbound, openBuys, minimum, desired, saleThreshold]) integer(value, "reserve quantity");
  if (minimum > desired || desired > saleThreshold) throw new Error("Invalid reserve thresholds");
  return {
    buy: Math.max(0, desired - onHand - inbound - openBuys),
    sell: Math.max(0, onHand - saleThreshold),
    urgent: onHand < minimum,
    usable: onHand,
  };
}

function chooseOffer({ owner, item, quantity, budget, ceiling, offers, routes, maxCandidates = 16 }) {
  const candidates = [];
  for (const offer of offers.slice(0, maxCandidates)) {
    const route = routes[String(offer.station)];
    if (offer.item !== item || offer.bid || offer.state !== "open" || String(offer.owner) === String(owner) || !route?.accessible || !route.slot) continue;
    const fixed = route.fee || 0;
    const perUnit = offer.price + (route.lossCostPerUnit || 0) + (route.delayCostPerUnit || 0);
    const units = Math.min(quantity, offer.remaining, route.capacity, Math.floor((budget - fixed) / perUnit));
    if (units <= 0 || perUnit + fixed / units > ceiling) continue;
    candidates.push({ offer, route, quantity: units, batchCost: fixed + perUnit * units, unitCost: perUnit + fixed / units });
  }
  candidates.sort((a, b) => a.unitCost - b.unitCost || b.quantity - a.quantity || a.offer.id.localeCompare(b.offer.id));
  return candidates[0] || null;
}

function priceFromReserve({ reference, onHand, desired, previous = reference, minRatio = 0.7, maxRatio = 1.5 }) {
  integer(reference, "reference cents", true);
  const target = Math.round(reference * Math.max(minRatio, Math.min(maxRatio, 1 + 0.35 * (1 - onHand / Math.max(1, desired)))));
  return Math.max(1, Math.round(Math.max(reference * minRatio, Math.min(reference * maxRatio,
    Math.max(previous * 0.95, Math.min(previous * 1.05, target))))));
}

// Allocate the aggregate before rounding, using largest remainders. No station
// gets its own copy of the total population's coverage allowance.
function allocateStock(total, shares) {
  integer(total, "seed budget");
  if (!shares.length || shares.some(s => !Number.isFinite(s.weight) || s.weight < 0)) throw new Error("Invalid station shares");
  const weight = shares.reduce((sum, s) => sum + s.weight, 0);
  if (weight <= 0) throw new Error("No station liquidity");
  const rows = shares.map(s => { const exact = total * s.weight / weight; return { station: s.station, quantity: Math.floor(exact), remainder: exact % 1 }; });
  let rest = total - rows.reduce((sum, row) => sum + row.quantity, 0);
  rows.sort((a, b) => b.remainder - a.remainder || String(a.station).localeCompare(String(b.station)));
  for (const row of rows) if (rest-- > 0) row.quantity++;
  return rows.map(({ station, quantity }) => ({ station, quantity }));
}

module.exports = { reservePlan, chooseOffer, priceFromReserve, allocateStock };
