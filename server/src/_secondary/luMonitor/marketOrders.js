"use strict";

// b23 C1 + C3: the Market tab's two reads, GET /market/orders and GET /market/stock-check.
//
// Cost (docs/LU-DEVELOPMENT.md): the owner of every copy here is the Monitor bridge, inside the
// game process, so a poll must never walk the market on the game thread.
// - Faction book: one pass over the economy's in-memory trade rows and bids, asked only by this
//   route, kept MARKET_ORDERS_CACHE_MS (one array of open orders, capped by the economy read).
//   Each poll filters, sorts and pages that array and names only the rows it returns.
// - Phantom bids: one daemon page (<= 100 rows) for ONE region or station, never the world; each
//   page kept the same minute in a ring of PHANTOM_PAGES_MAX.
// - Stock spot check: on request only, one station, at most 25 goods, kept a minute per station.
// Nothing here writes: no market call but the two existing read RPCs behind the economy's reads.
//
// Debug data (who posted an order, order and trade IDs, the C3 ID range) is gated HERE by
// `allowDebug`, set by whoever mounts the reader: the operator Monitor allows it, a later player
// Monitor (O6) will not, and then `debug=1` in a URL changes nothing. Without debug the two halves
// come back as one neutral `orders` list, so not even the answer's shape says who posted a row.

const { queryOrders } = require("../factionMarkets/orderBook");

const MARKET_ORDERS_CACHE_MS = 60_000;
const PHANTOM_PAGES_MAX = 16;
const STOCK_CHECKS_MAX = 8;
const PHANTOM_PAGE_SIZE = 100;

const id = value => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const reasonOf = error => String(error && error.message || error || "unknown error");

function remember(ring, key, entry, max) {
  ring.delete(key);
  ring.set(key, entry);
  while (ring.size > max) ring.delete(ring.keys().next().value);
}

function createMarketOrdersReader({ economy, describeStation = () => null, nameRow = row => row, now = Date.now,
  allowDebug = true } = {}) {
  let factionCache = null;
  let factionBuilding = null;
  const phantomPages = new Map();
  const stockChecks = new Map();
  const fresh = (entry, nowMs) => entry && nowMs >= entry.atMs && nowMs - entry.atMs < MARKET_ORDERS_CACHE_MS;

  // One build at a time: polls that arrive while the sliced build runs wait for that same build.
  async function factionBook(nowMs) {
    if (fresh(factionCache, nowMs)) return factionCache;
    if (!factionBuilding) {
      factionBuilding = (async () => {
        let built;
        if (!economy || typeof economy.listFactionMarketOrders !== "function") {
          built = { running: false, reason: "this server's living economy cannot list faction orders" };
        } else {
          try {
            built = (await economy.listFactionMarketOrders({ describeStation })) ||
              { running: false, reason: "the living economy gave no answer" };
          } catch (error) {
            built = { running: false, reason: `the living economy failed to list its orders: ${reasonOf(error)}` };
          }
        }
        factionCache = { atMs: nowMs, built };
        return factionCache;
      })().finally(() => { factionBuilding = null; });
    }
    return factionBuilding;
  }

  async function phantomPage(request, nowMs) {
    const key = `${request.regionID}:${request.stationID}:${request.afterStationID}:${request.afterTypeID}`;
    let entry = phantomPages.get(key);
    if (!fresh(entry, nowMs)) {
      let built;
      if (!economy || typeof economy.listPhantomMarketOrders !== "function") {
        built = { running: false, reason: "this server's living economy cannot list phantom bids" };
      } else {
        try {
          built = await economy.listPhantomMarketOrders({ ...request, limit: PHANTOM_PAGE_SIZE });
        } catch (error) {
          built = { running: false, reason: `the market daemon did not answer: ${reasonOf(error)}` };
        }
      }
      entry = { atMs: nowMs, built: built || { running: false, reason: "no answer" } };
      remember(phantomPages, key, entry, PHANTOM_PAGES_MAX);
    }
    return entry;
  }

  // `options.allowDebug === false` narrows this mount's gate for one call (the player routes, O6);
  // it can never widen it.
  async function orders(query = {}, options = {}) {
    const nowMs = now();
    const debug = allowDebug === true && options.allowDebug !== false && query.debug === true;
    const ownerKind = debug && (query.ownerKind === "faction" || query.ownerKind === "phantom") ? query.ownerKind : "all";
    const filter = { side: query.side, factionID: query.factionID, regionID: query.regionID,
      systemID: query.systemID, stationID: query.stationID, typeIDs: query.typeIDs, debug };
    let faction = null, phantom = null;
    if (ownerKind !== "phantom") {
      const entry = await factionBook(nowMs), built = entry.built;
      if (built.running !== true) {
        faction = { running: false, reason: built.reason || "unavailable", ageMs: nowMs - entry.atMs };
      } else {
        const page = queryOrders(built.rows, { ...filter, sort: query.sort, dir: query.dir,
          page: query.page, pageSize: query.pageSize });
        faction = { running: true, ...page, rows: page.rows.map(nameRow), truncated: built.truncated === true,
          totalOpen: built.totalOpen, ageMs: nowMs - entry.atMs, cacheMs: MARKET_ORDERS_CACHE_MS,
          ...(debug ? { orderIDs: built.orderIDs, work: built.work } : {}) };
      }
    }
    if (ownerKind !== "faction") {
      const regionID = id(query.regionID), stationID = id(query.stationID);
      if (!regionID && !stationID) {
        phantom = { running: false, needsPlace: true,
          reason: "pick a region or a station first: phantom bids are read one region at a time" };
      } else if (query.side === "sell") {
        phantom = { running: false, sideOnly: true, reason: "phantom bids are buy orders only" };
      } else if (debug && id(query.factionID)) {
        phantom = { running: false, reason: "phantom bids belong to no faction" };
      } else {
        const request = { regionID, stationID, afterStationID: id(query.afterStationID), afterTypeID: id(query.afterTypeID) };
        const entry = await phantomPage(request, nowMs), built = entry.built;
        if (built.running !== true) {
          phantom = { running: false, reason: built.reason || "unavailable", ageMs: nowMs - entry.atMs };
        } else {
          // The daemon pages by station and item, not by the tab's filters, so a filtered page can be short.
          const page = queryOrders(built.rows, { ...filter, pageSize: PHANTOM_PAGE_SIZE * 2 });
          phantom = { running: true, rows: page.rows.map(nameRow), pageRows: built.rows.length, next: built.next || null,
            cursor: request.afterStationID ? { afterStationID: request.afterStationID, afterTypeID: request.afterTypeID } : null,
            ageMs: nowMs - entry.atMs, cacheMs: MARKET_ORDERS_CACHE_MS };
        }
      }
    }
    if (debug) return { ok: true, serverTime: nowMs, ownerKind, debug, faction, phantom };
    return { ok: true, serverTime: nowMs, debug: false, orders: mergeHalves(faction, phantom) };
  }

  // The player view: one list, one pager. The paged half pages by number; the keyset half adds
  // its page to whichever page is open and offers `next` as an opaque cursor.
  function mergeHalves(paged, keyset) {
    const pagedRows = paged && paged.running ? paged.rows : [];
    const keysetRows = keyset && keyset.running ? keyset.rows : [];
    // Notes are worded without saying which kind of owner a missing half belongs to.
    const reasons = [];
    if (paged && paged.running !== true) reasons.push(paged.reason || "some orders could not be read");
    if (keyset && keyset.running !== true) {
      reasons.push(keyset.needsPlace ? "pick a region or a station to load every order there"
        : keyset.sideOnly ? null : "some orders could not be read: the market daemon did not answer");
    }
    return { running: Boolean((paged && paged.running) || (keyset && keyset.running)),
      rows: [...pagedRows, ...keysetRows].sort((a, b) => a.regionID - b.regionID || a.stationID - b.stationID ||
        a.typeID - b.typeID || (a.side < b.side ? -1 : a.side > b.side ? 1 : 0) || a.price - b.price),
      page: paged && paged.running ? paged.page : 0, pages: paged && paged.running ? paged.pages : 1,
      next: keyset && keyset.running ? keyset.next : null, notes: reasons.filter(Boolean),
      ageMs: Math.max(paged && paged.ageMs || 0, keyset && keyset.ageMs || 0), cacheMs: MARKET_ORDERS_CACHE_MS };
  }

  // The spot check names the economy's own stock cache, so it is debug data (#476 review LOW).
  async function stockCheck(query = {}, options = {}) {
    const nowMs = now();
    if (allowDebug !== true || options.allowDebug === false) {
      return { ok: true, running: false, debugOnly: true, reason: "the stock spot check is debug data and this mount does not send it" };
    }
    const stationID = id(query.stationID);
    if (!stationID) return { ok: true, running: false, reason: "pick a station for the spot check" };
    let entry = stockChecks.get(stationID);
    if (!fresh(entry, nowMs)) {
      let built;
      if (!economy || typeof economy.spotCheckShopStock !== "function") {
        built = { running: false, reason: "this server's living economy has no stock spot check" };
      } else {
        try {
          built = await economy.spotCheckShopStock({ stationID });
        } catch (error) {
          built = { running: false, reason: `the market daemon did not answer: ${reasonOf(error)}` };
        }
      }
      entry = { atMs: nowMs, built: built || { running: false, reason: "no answer" } };
      remember(stockChecks, stationID, entry, STOCK_CHECKS_MAX);
    }
    const built = entry.built;
    return { ok: true, ...built, ...(Array.isArray(built.rows) ? { rows: built.rows.map(nameRow) } : {}),
      serverTime: nowMs, ageMs: nowMs - entry.atMs, cacheMs: MARKET_ORDERS_CACHE_MS };
  }

  function invalidate() {
    factionCache = null;
    factionBuilding = null;
    phantomPages.clear();
    stockChecks.clear();
  }

  return { orders, stockCheck, invalidate };
}

module.exports = { createMarketOrdersReader, MARKET_ORDERS_CACHE_MS, PHANTOM_PAGE_SIZE };
