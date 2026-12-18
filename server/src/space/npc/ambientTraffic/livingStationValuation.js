"use strict";

// Quantities weight actual trades. A single small fill never replaces the
// captured reference, and each review changes the previous valuation by <=5%.
function valueFromHistory({ reference, previous = reference, samples = [], nowMs,
  minimumVolume = 1, minimumTrades = 5, windowMs = 30 * 86400000 }) {
  if (!(reference > 0) || !Number.isFinite(reference) || !(previous > 0) || !Number.isFinite(previous)) {
    throw Error("TRADING_REFERENCE_INVALID");
  }
  const valid = samples.filter(row => Number.isFinite(row.price) && row.price > 0 &&
    Number.isSafeInteger(row.quantity) && row.quantity > 0 && row.atMs <= nowMs &&
    row.atMs > nowMs - windowMs && row.selfTrade !== true && row.source !== "seed");
  const volume = valid.reduce((sum, row) => sum + row.quantity, 0);
  let target = reference;
  if (valid.length >= minimumTrades && volume >= minimumVolume) {
    valid.sort((a, b) => a.price - b.price);
    let accumulated = 0;
    for (const row of valid) { accumulated += row.quantity; if (accumulated >= volume / 2) { target = row.price; break; } }
  }
  target = Math.max(reference * 0.5, Math.min(reference * 2, target));
  return Math.max(0.01, Math.round(Math.max(previous * 0.95, Math.min(previous * 1.05, target)) * 100) / 100);
}

module.exports = { valueFromHistory };
