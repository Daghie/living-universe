"use strict";

// Ore mined in idle windows ("Corp on the real market", phase A; decided
// 2026-11-09): it always lands as real ore in the corp's Industry division
// through the corp buyback, and the trader sells it with everything else.
// There is no seed pool to sell it into any more.
//
// This replaces lib/lu/playerCorpOreMarket for the simulation, with the same
// shape:
//   price({ homeStationID, corporationID, ore }) -> { success, data: { sales, marketAnswered } }
//       each line valued at the real market (the bids the HQ can reach, walked
//       over the line's quantity and capped near the 30-day average; else
//       the 30-day average, else the catalog), which is what the buyback
//       percentage applies to. Step 11b: with a trade center, at the trade hub
//       nearest to the member's base (deps.tradeStationFor(corporationID,
//       homeStationID) -> stationID, 0 for none); else at the home station.
//   deliver() -> refused: nothing is sold outside the buyback
//   catalogPrice(typeID)

const SALE_REFUSED = "PLAYER_CORP_ORE_SALE_REFUSED";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function createIdleOreMarket(deps = {}) {
  const { realMarket } = deps;
  if (!realMarket) throw new TypeError("createIdleOreMarket requires realMarket");
  const catalogPrice = typeof deps.catalogPrice === "function" ? deps.catalogPrice : () => 0;
  const tradeStationFor = typeof deps.tradeStationFor === "function" ? deps.tradeStationFor : () => 0;

  async function price(request = {}) {
    let stationID = toPositiveInt(request.homeStationID, 0);
    try {
      stationID = toPositiveInt(tradeStationFor(toPositiveInt(request.corporationID, 0), stationID), 0) || stationID;
    } catch (_) {
      // The home station prices it, as before.
    }
    const ore = (Array.isArray(request.ore) ? request.ore : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), quantity: toPositiveInt(entry && entry.quantity, 0) }))
      .filter((entry) => entry.typeID && entry.quantity);
    let marketAnswered = true;
    const sales = [];
    for (const entry of ore) {
      const value = await realMarket.unitValue(entry.typeID, stationID, entry.quantity);
      if (!value || value.source === "catalog") marketAnswered = false;
      const unitPrice = roundIsk(value ? value.price : 0);
      sales.push({ typeID: entry.typeID, quantity: entry.quantity, stationID, unitPrice, value: roundIsk(unitPrice * entry.quantity), regional: Boolean(value && value.source === "bid"), createRow: false });
    }
    return { success: true, data: { sales, marketAnswered } };
  }

  async function deliver() {
    return { success: false, errorMsg: SALE_REFUSED };
  }

  return Object.freeze({ catalogPrice, deliver, price });
}

module.exports = { SALE_REFUSED, createIdleOreMarket };
