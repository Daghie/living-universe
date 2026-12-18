"use strict";

// The 4 October release shelf is already included in the native Tritanium
// target. Its freight may draw strategic placement stock, which is a SELL
// floor, while protecting real source requests and HQ/selected reserve shelves. These
// helpers only offer finite cargo to the ordinary authorized freight planner.
function shelfFor(base, employer, typeID) {
  return employer?.pirate && (base.kind === "headquarters" || base.kind === "reserve" && base.pirateReserveDock) &&
    Number(typeID) === 34 ? 200000 : 0;
}
function need(target, inbound) {
  return Math.min(target.shortfall, Math.max(0, (target.headquartersShelf || 0) - target.available - inbound));
}
function surplus(target, available, protectedRequests) {
  return Math.max(0, available - protectedRequests - (target?.headquartersShelf || 0));
}
function cargoNeeded(destination, ordinarySurplus) {
  const priorityNeed = Math.max(destination.factoryNeed, destination.headquartersShelfNeed || 0);
  return priorityNeed + Math.min(Math.max(0, destination.shortfall - priorityNeed), ordinarySurplus);
}
module.exports = { shelfFor, need, surplus, cargoNeeded };
