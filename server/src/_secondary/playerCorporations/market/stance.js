"use strict";

// The corp's market stance (corp selling v2, decision N1): Cautious, Steady or
// Aggressive, set by the CEO in Settings > Tax & wallet (V-9) and kept at
// /marketStance/<corpID> = { stance } (surplusSales.stanceOf, setStance); a
// corp that never set it is Steady. It sets three things:
//
//   stance       ambition  stop price margin               sale runs fly at most
//   cautious     75%       net 5% above the stop            5 jumps
//   steady       100%      the stop itself                  10 jumps
//   aggressive   150%      as steady; below the floor, sale 15 jumps
//                          goods of unknown cost sell under
//                          the hold line too
//
// The ambition is the share of the corp's own 7-day costs the sale pipeline's
// expected profit may reach while sale material goals are still raised
// (lib/market/saleGoals, V-9).
//
//   cautious    sells only while the next unit nets 5% above its stop
//   steady      sells down to the stop itself
//   aggressive  as steady; while the corp is below its wallet floor, sale goods
//               of unknown cost sell under the 30-day hold line too (a known
//               unit cost is the stop in every stance)
//
// The stop, one rule for everything that sells or plans a sale (the trader,
// the sale runs, the sale builds and goals, the scouts' unsold list):
//   sale good, unit cost known  unit cost x margin, net of tax; the hold line
//                               does not count (the 30-day low is only what
//                               the corp itself was last paid)
//   sale good, cost unknown     hold line x margin
//   floor sale (general stock)  hold line x margin
// stopFor({ stance, floorSale, unitCost, belowFloor }) -> { hold, cost, margin }
//   hold: whether the 30-day hold line counts; cost: the unit cost (0: none known)
// stopParts(stop, holdLine) -> { gross, net }: the two prices of a stop. gross
//   is the hold line's (a market price, held against the bid before tax), net
//   the unit cost's (what the corp spent, held against what a unit nets after
//   the seller's tax and any haul). 0: that part does not count.
// clears(parts, { bid, tax, haul }) -> whether a unit sold at `bid` is at or
//   above the stop
// lowestBid(parts, { tax, haul }) -> the lowest bid that clears (0: any)
// stopNet(stop, holdLine, tax) -> the stop as one price net of tax
// passStop(parts, stopBid, anchor) -> the bid one pass (or one run) sells down
//   to: the stop (stopBid). For a sale good of known unit cost (parts.net),
//   never under DEFAULT_STOP_SHARE of the anchor either: its cost may be far
//   below the bid, where the hold line of other goods is near it. It limits
//   how many units go at once, never what the stop is: units between the two
//   sell later, as the corp's own pressure decays.
// orderPrice(parts, { bid, homeNet, tax }) -> a sale run's order price for a
//   pilot with that sales tax, or null when no floor is known: the highest of
//   the lowest bid that clears, RUN_BID_FLOOR_SHARE of the bid the run goes
//   for, and what the goods net at home; the net ones grossed up. The route
//   (which tags a line) and the run (which sends a pilot) both ask it.

const STANCES = Object.freeze({
  cautious: Object.freeze({ margin: 1.05, ambition: 0.75, runJumps: 5 }),
  steady: Object.freeze({ margin: 1, ambition: 1, runJumps: 10 }),
  aggressive: Object.freeze({ margin: 1, ambition: 1.5, runJumps: 15 }),
});
const DEFAULT_STANCE = "steady";
// A pass sells a good of known unit cost, or one with no usable stop at all,
// only while the modelled price stays at or above this share of the anchor;
// with no usable stop the walk down the bids ends there too.
const DEFAULT_STOP_SHARE = 0.9;
// A run never sells under this share of the bid it went for (the corp's own
// pressure on the way may lower it a little).
const RUN_BID_FLOOR_SHARE = 0.9;
// The lowest price a sell order may name.
const MIN_PRICE = 0.01;

function normaliseStance(value) {
  const key = String(value || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(STANCES, key) ? key : DEFAULT_STANCE;
}

function stopFor({ stance = DEFAULT_STANCE, floorSale = false, unitCost = 0, belowFloor = false } = {}) {
  const key = normaliseStance(stance);
  const cost = Math.max(0, Number(unitCost) || 0);
  const { margin } = STANCES[key];
  if (floorSale) return { hold: true, cost: 0, margin };
  if (cost > 0) return { hold: false, cost, margin };
  return { hold: !(key === "aggressive" && belowFloor), cost: 0, margin };
}

const keepOf = (taxRate) => 1 - Math.min(1, Math.max(0, Number(taxRate) || 0));

// No stop given: the hold line alone.
function stopParts(stop, holdLine = 0) {
  const line = Math.max(0, Number(holdLine) || 0);
  if (!stop) return { gross: line, net: 0 };
  const margin = Number(stop.margin) > 0 ? Number(stop.margin) : 1;
  return { gross: stop.hold ? line * margin : 0, net: Math.max(0, Number(stop.cost) || 0) * margin };
}

function clears(parts, { bid, tax = 0, haul = 0 } = {}) {
  const price = Number(bid) || 0;
  if (!parts) return price > 0;
  return price > 0 && price >= parts.gross && price * keepOf(tax) - Math.max(0, Number(haul) || 0) >= parts.net;
}

function lowestBid(parts, { tax = 0, haul = 0 } = {}) {
  return Math.max(parts.gross, (parts.net + Math.max(0, Number(haul) || 0)) / Math.max(1e-9, keepOf(tax)));
}

function stopNet(stop, holdLine, taxRate = 0) {
  const parts = stopParts(stop, holdLine);
  return Math.max(parts.gross * keepOf(taxRate), parts.net);
}

const passStop = (parts, stopBid, anchor) =>
  Math.max(Math.max(0, Number(stopBid) || 0), parts.net > 0 ? DEFAULT_STOP_SHARE * Math.max(0, Number(anchor) || 0) : 0);

// Rounded up to the cent, a float's dust over one left out.
function orderPrice(parts, { bid = 0, homeNet = 0, tax = 0 } = {}) {
  const floor = Math.max(
    lowestBid(parts, { tax }),
    Math.max(0, Number(bid) || 0) * RUN_BID_FLOOR_SHARE,
    Math.max(0, Number(homeNet) || 0) / Math.max(1e-9, keepOf(tax)),
  );
  if (!(floor > 0)) return null;
  return Math.max(MIN_PRICE, Math.ceil(floor * 100 * (1 - 1e-12)) / 100);
}

// The ambition (a share, 0.75 to 1.5) and the farthest a sale run flies, in jumps.
const ambitionOf = (stance) => STANCES[normaliseStance(stance)].ambition;
const runJumpsOf = (stance) => STANCES[normaliseStance(stance)].runJumps;

module.exports = {
  DEFAULT_STANCE, DEFAULT_STOP_SHARE, MIN_PRICE, RUN_BID_FLOOR_SHARE, STANCES, ambitionOf, clears, lowestBid, normaliseStance, orderPrice, passStop, runJumpsOf, stopFor, stopNet, stopParts,
};
