"use strict";

// Where idle-mined ore is sold: into LU's market seed stock, the same stock
// member hulls are bought from, so the ore adds supply. A member sells at
// regional value: the seed price of that ore at its home station, else at an
// economy station of its home region. With no regional row it sells at the LU
// catalog price (priceAnchor) to the nearest economy station that will take it.
//
// Pricing reads one GetSeedStocks batch per window. Delivery is one
// AdjustSeedStock per ore type, keyed by the caller, so a retried delivery
// never adds the ore twice.

const MARKET_UNAVAILABLE = "PLAYER_CORP_MARKET_UNAVAILABLE";
const SALE_REFUSED = "PLAYER_CORP_ORE_SALE_REFUSED";
// The home region's economy stations, then this many others: enough to find
// a buyer when the home region has no economy station at all.
const MAX_REMOTE_STATIONS = 20;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round(Number(value) * 100) / 100;
}

function createOreMarket(deps = {}) {
  const { catalog, getStationByID, marketDaemon } = deps;
  for (const [name, value] of Object.entries({ catalog, getStationByID, marketDaemon })) {
    if (!value) throw new TypeError(`createOreMarket requires ${name}`);
  }
  const notifyStockMutation = typeof deps.notifyStockMutation === "function" ? deps.notifyStockMutation : null;

  function catalogPrice(typeID) {
    const good = catalog.getGood(toPositiveInt(typeID, 0));
    const price = Number(good && good.priceAnchor);
    return Number.isFinite(price) && price > 0 ? price : 0;
  }

  // The home station, the home region's economy stations, then a few others,
  // each group by station ID. `local` marks a station in the home region.
  function saleStations(homeStationID) {
    // One station per solar system (owner order 26/28 Nov): the corp trades at its home system's main station.
    const homeID = require("../factionMarkets/mainStation").mainStationIDOf(toPositiveInt(homeStationID, 0));
    const home = homeID ? getStationByID(homeID) : null;
    const regionID = toPositiveInt(home && home.regionID, 0);
    const local = [];
    const remote = [];
    let homeIsEconomy = false;
    for (const station of catalog.STATIONS || []) {
      const stationID = toPositiveInt(station && station.stationID, 0);
      if (!stationID) continue;
      if (stationID === homeID) {
        homeIsEconomy = true;
        continue;
      }
      (regionID && toPositiveInt(station.regionID, 0) === regionID ? local : remote).push(stationID);
    }
    local.sort((left, right) => left - right);
    remote.sort((left, right) => left - right);
    // `economy`: the market daemon knows the station, so it can open a row there.
    return [
      ...(homeID ? [{ stationID: homeID, local: true, economy: homeIsEconomy }] : []),
      ...local.map((stationID) => ({ stationID, local: true, economy: true })),
      ...remote.slice(0, MAX_REMOTE_STATIONS).map((stationID) => ({ stationID, local: false, economy: true })),
    ];
  }

  // ore: [{ typeID, quantity }]. Resolves the sales to make: for each ore its
  // station, unit price and value, and whether the price is regional. A market
  // that does not answer prices everything at catalog value; the delivery then
  // waits for it (see deliver).
  async function price(request = {}) {
    const ore = (Array.isArray(request.ore) ? request.ore : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), quantity: toPositiveInt(entry && entry.quantity, 0) }))
      .filter((entry) => entry.typeID && entry.quantity);
    if (ore.length === 0) return { success: true, data: { sales: [], marketAnswered: true } };
    const stations = saleStations(request.homeStationID);
    let rows = null;
    if (stations.length > 0) {
      try {
        rows = await marketDaemon.call("GetSeedStocks", {
          keys: stations.flatMap((station) => ore.map((entry) => ({ station_id: station.stationID, type_id: entry.typeID }))),
        });
      } catch (_error) {
        rows = null;
      }
    }
    const byKey = new Map((Array.isArray(rows) ? rows : [])
      .map((row) => [`${toPositiveInt(row && row.station_id, 0)}:${toPositiveInt(row && row.type_id, 0)}`, row]));
    const sales = ore.map((entry) => {
      const fallback = catalogPrice(entry.typeID);
      const stocked = stations.find((station) => byKey.has(`${station.stationID}:${entry.typeID}`));
      const row = stocked ? byKey.get(`${stocked.stationID}:${entry.typeID}`) : null;
      const rowPrice = Number(row && row.price);
      const regional = Boolean(stocked && stocked.local && Number.isFinite(rowPrice) && rowPrice > 0);
      const unitPrice = regional ? rowPrice : fallback;
      // A station that already lists the ore takes it; otherwise the nearest
      // economy station in the region opens a row for it.
      const target = stocked || stations.find((station) => station.economy) || null;
      return {
        typeID: entry.typeID,
        quantity: entry.quantity,
        stationID: target ? target.stationID : 0,
        unitPrice: roundIsk(unitPrice),
        value: roundIsk(unitPrice * entry.quantity),
        regional,
        createRow: !stocked,
      };
    });
    return { success: true, data: { sales, marketAnswered: rows !== null } };
  }

  // Adds one sale's ore to its station's seed stock. Resolves success, or
  // MARKET_UNAVAILABLE (retry later with the same key) or SALE_REFUSED (the
  // station will not take it; the ore is still paid for, the supply is lost).
  async function deliver(sale, key) {
    const stationID = toPositiveInt(sale && sale.stationID, 0);
    const typeID = toPositiveInt(sale && sale.typeID, 0);
    const quantity = toPositiveInt(sale && sale.quantity, 0);
    if (!stationID || !typeID || !quantity || !key) return { success: false, errorMsg: SALE_REFUSED };
    const request = {
      station_id: stationID,
      type_id: typeID,
      delta_quantity: quantity,
      new_quantity: null,
      new_price: null,
      reason: "player-corp-member-ore-sale",
      adjustment_id: String(key),
      allow_create: true,
    };
    const openPrice = Number(sale.unitPrice);
    let response;
    try {
      // A new row would otherwise open at the SDE base price, which for ore
      // can be a hundred times what the member was paid. create_only leaves
      // an existing row alone and answers applied: false without spending the
      // key (a replayed key answers the same), so the plain delta follows.
      if (sale.createRow && Number.isFinite(openPrice) && openPrice > 0) {
        response = await marketDaemon.call("AdjustSeedStock", { ...request, new_price: openPrice, create_only: true });
      }
      if (!response || response.applied === false) {
        response = await marketDaemon.call("AdjustSeedStock", request);
      }
    } catch (error) {
      const message = String(error && error.message || error || "");
      if (/not found|already used for a different station/i.test(message)) {
        return { success: false, errorMsg: SALE_REFUSED, data: { message } };
      }
      return { success: false, errorMsg: MARKET_UNAVAILABLE, data: { message } };
    }
    if (notifyStockMutation && response) {
      try {
        notifyStockMutation(response);
      } catch (_) {
        // The economy re-reads the row on its next pulse anyway.
      }
    }
    return { success: true, data: { stationID } };
  }

  return Object.freeze({ catalogPrice, deliver, price, saleStations });
}

module.exports = {
  MARKET_UNAVAILABLE,
  SALE_REFUSED,
  createOreMarket,
};
