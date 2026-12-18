"use strict";

// Immutable, bounded item floors compiled from the reviewed lore matrix and
// actual wing sizes. No actor scans, store reads or stock grants at lookup time.
const plan = require("./loreFleetStockTargets.json");
const byType = new Map(plan.items.map(row => [Number(row.typeID), Number(row.targetQuantity)]));
function targetFor(station, good) {
  const usage = station?.pilotProductionUsage;
  if (station?.factionResourceAccess !== true || usage?.state !== "available" || typeof usage.has !== "function" ||
      !usage.has(Number(station.factionID), Number(good?.typeID))) return 0;
  return byType.get(Number(good?.typeID)) || 0;
}
module.exports = { targetFor };
