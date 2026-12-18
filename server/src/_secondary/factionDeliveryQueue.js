"use strict";

const CLASSES = { grounded: 0, factory: 1, resupply: 2, working: 3, reserve: 4, moveup: 5 };

function deliveryClass(row) {
  if (row.moveupOnly) return "moveup";
  if (row.stockpileTopup) return "reserve";
  if (row.hasGrounded) return "grounded";
  if (row.factoryNeed > 0) return "factory";
  if (row.headquartersShelfNeed > 0 || row.hasResupply) return "resupply";
  if (row.workingMineralResupply) return "working";
  return !row.hasReplacement && !row.hasStock && row.reserveQuantity > 0 && !(row.headquartersShelfNeed > 0)
    ? "reserve" : "resupply";
}

// Keep urgency/loss scoring, then the existing stable station/item tie-breaks.
// Absolute units of different goods are not comparable (minerals vs modules).
function compareDestinations(a, b) {
  return CLASSES[deliveryClass(a)] - CLASSES[deliveryClass(b)] || b.priority - a.priority ||
    a.stationID - b.stationID || a.typeID - b.typeID || a.factionID - b.factionID;
}

// Each iterable is already in normal order. Only its next offer is buffered;
// the selected rows are bounded by the lane cap. No all-offer array or sort.
// This factory lives for one planning pass.
//
// b29 T2 item D: an offer walk may yield PAUSE between destinations (a long walk
// asking to stop there). `select.steps` passes it up and asks the same lane
// again, so a caller can give the event loop a turn; `select` runs straight
// through. Neither changes which offers are taken or their order.
const PAUSE = Symbol("factionDeliveryQueue.pause");
function* pull(iterator) {
  let next = iterator.next();
  while (!next.done && next.value === PAUSE) {
    yield PAUSE;
    next = iterator.next();
  }
  return next;
}
function createFactionDeliveryQueue({ compare }) {
  function* steps(factions, limit) {
    if (!(limit > 0)) return [];
    const active = [];
    for (const offers of factions.values()) {
      const iterator = offers[Symbol.iterator](), next = yield* pull(iterator);
      if (!next.done) active.push({ iterator, next });
    }
    if (!active.length) return [];
    const selected = [], share = Math.floor(limit / active.length);
    function* take(lane) {
      selected.push(lane.next.value);
      lane.next = yield* pull(lane.iterator);
    }
    for (const lane of active) {
      for (let i = 0; i < share && !lane.next.done; i++) yield* take(lane);
    }
    // Unfilled shares and integer-rounding leftovers use normal global order.
    while (selected.length < limit) {
      let best = null;
      for (const lane of active) {
        if (!lane.next.done && (!best || compare(lane.next.value, best.next.value) < 0)) best = lane;
      }
      if (!best) break;
      yield* take(best);
    }
    return selected.sort(compare);
  }
  function select(factions, limit) {
    const run = steps(factions, limit);
    let step = run.next();
    while (!step.done) step = run.next();
    return step.value;
  }
  select.steps = steps;
  return select;
}

module.exports = { CLASSES, PAUSE, deliveryClass, compareDestinations, createFactionDeliveryQueue };
