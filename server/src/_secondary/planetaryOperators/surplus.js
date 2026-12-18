"use strict";

// Seam for market traders (#255). Nothing here trades or moves goods.
//
// Owner decision (4 Oct 2026): planet goods above a faction's reserve target
// are also hauled to its hub, up to a second, larger cap (freight.js). Later,
// market traders may ask for those goods to be moved to a station for sale.
// This module answers the one question such a trader needs first: how much of
// each PI product the hub holds ABOVE its reserve target, so a sale never
// eats into what the faction's factories rely on.
//
// The contract for #255 (not built here):
//   1. Read `hubSurplus(...)` for the faction. `transferable` is the most a
//      trader may take of that product from `hubStationID`.
//   2. Move it with the faction stock owner's ordinary freight custody
//      (`factionResources.transfer` from `hubStationID` to the sale station,
//      settled by a real hauler like every other faction freight job). That
//      path already debits the hub on pickup and credits only on delivery.
//   3. Re-read before each request: deliveries, factories and other traders
//      change the hub's stock between passes.
//
// Dependencies are explicit; runtime.js supplies the world defaults:
//   pool       faction stock owner (`available(factionID, typeID, stationID)`)
//   hub        (factionID, livingState) -> { corporationID, stationID } | null
//   catalog    planetary catalog (`product(typeID)`)
//   needs      Map<typeID, recipeNeed> (reserves.recipeNeeds)
//   config     resolved config (burstFraction, hubSurplusCapFactor)
const { hubTargets } = require("./reserves");

function hubSurplus({ pool, hub, catalog, needs, config, factionID, livingState = null }) {
  const row = hub(factionID, livingState);
  if (!row) return { available: false, reason: "PI_NO_HUB", rows: [] };
  const rows = [];
  for (const [typeID, need] of [...needs].sort((a, b) => a[0] - b[0])) {
    const { reserve, surplusCap } = hubTargets(need, config);
    const held = pool.available(Number(factionID), Number(typeID), Number(row.stationID));
    rows.push({ factionID: Number(factionID), typeID: Number(typeID), name: catalog.product(typeID)?.name || null,
      hubStationID: Number(row.stationID), hubCorporationID: Number(row.corporationID),
      held, reserveTarget: reserve, surplusCap, transferable: Math.max(0, held - reserve) });
  }
  return { available: true, hubStationID: Number(row.stationID), rows };
}

module.exports = { hubSurplus };
