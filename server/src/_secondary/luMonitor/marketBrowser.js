"use strict";

// b26 L5: the Market tab's "load this station" read, and the shared reader the EVE-like market
// browser (#531, b27) will add its per-type reads to (byType, byTypeAllRegions).
//
// What it reads: the market daemon's read-only ListStationOrders, which answers one station's
// open rows in the shape GetOrders gives the client's market window: NPC shop stock (seed sells),
// placed sell and buy orders (players and factions) and system-funded buy orders (seed bids,
// phantom ones tagged). Nothing here writes, and no other daemon method is called.
//
// Cost (docs/LU-DEVELOPMENT.md): one daemon call per station per STATION_CACHE_MS, made only when
// somebody presses Load; the daemon runs it off its event loop as four index range scans capped
// per side. Answers are kept in a ring of STATIONS_MAX stations; polls inside the minute are cache
// hits, and polls that arrive while a read is running wait for that same read. A failed read is
// not kept: the next Load asks again. Naming is per row
// returned (type names) plus one station lookup.
//
// Debug data (who posted a row, order IDs, when it was issued, its source) is gated here by
// `allowDebug`, as in marketOrders.js; `options.allowDebug === false` narrows one call and can
// never widen it. The player route also whitelists its fields in server.js.

const STATION_CACHE_MS = 60_000;
const STATIONS_MAX = 8;
// #531 M2: item books kept (region x item); one press reads one.
const BOOKS_MAX = 32;
// The Market's "New Eden" scope: one item's orders from every region, merged. One daemon read per region
// (BOOK_CACHE_MS keeps the whole merge), EVERYWHERE_PARALLEL at a time, and at most EVERYWHERE_ROWS_MAX rows
// per side go to the page: the best-priced ones, with the true totals in `counts`.
const EVERYWHERE_PARALLEL = 8;
const EVERYWHERE_ROWS_MAX = 1_000;
// #531: how long an item book or an item's all-regions answer is kept (same minute as a station).
const BOOK_CACHE_MS = 60_000;
// #531 M3: items whose all-regions answer is kept.
const ALL_REGIONS_MAX = 16;
// #531 polish item 5: regions whose pulse is kept.
const PULSES_MAX = 16;
// Monitor UI v1: regions whose full item list is kept (about 2 MB each at 19,000 items).
const ITEM_REGIONS_MAX = 4;
// #531 M4: items whose history is kept, and how far back it is shown.
const HISTORIES_MAX = 16;
const HISTORY_DAYS_MAX = 365;
const STATION_ROW_LIMIT = 2_000;
// b27: items one station search may name (the daemon's MAXIMUM_STATION_TYPE_IDS).
const STATION_TYPE_IDS_MAX = 100;

const id = value => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const finite = value => (Number.isFinite(Number(value)) ? Number(value) : 0);
const reasonOf = error => String(error && error.message || error || "unknown error");

// An old market program answers an unknown method with JSON-RPC -32601.
function isUnsupported(error) {
  return Boolean(error) && (error.code === -32601 || /unsupported market RPC method|method not found/i.test(reasonOf(error)));
}

// What the client's market window shows in its Range column.
function rangeLabel(rangeValue) {
  const value = Math.trunc(Number(rangeValue));
  if (value === -1) return "Station";
  if (value === 0) return "Solar system";
  if (value >= 32_767) return "Region";
  if (value > 0) return `${value} jump${value === 1 ? "" : "s"}`;
  return "";
}

function issuedAtMs(text) {
  const ms = Date.parse(String(text || ""));
  return Number.isFinite(ms) ? ms : null;
}

/** One daemon OrderRow as a station-view row. `debug` carries everything a player must not see. */
function stationRow(row) {
  const bid = row.bid === true;
  const seed = String(row.source || "") === "seed";
  const issued = issuedAtMs(row.issued_at);
  const durationDays = Math.trunc(finite(row.duration_days));
  return {
    side: bid ? "buy" : "sell",
    typeID: id(row.type_id),
    price: finite(row.price),
    volumeLeft: Math.trunc(finite(row.vol_remaining)),
    volumeEntered: Math.trunc(finite(row.vol_entered)),
    minVolume: Math.max(1, Math.trunc(finite(row.min_volume))),
    range: rangeLabel(row.range_value),
    // The NPC shop's own stock is what L5 promises a player can see; every other row is an
    // order, worded without saying who posted it.
    npcShop: seed && !bid,
    // The player Market shows these two (owner, 15 Dec): an NPC SEEDED tag and an "Expires in" countdown.
    // Neither says who posted the order.
    seeded: seed,
    expiresAtMs: issued !== null && durationDays > 0 ? issued + durationDays * 86_400_000 : null,
    // #531 polish item 4 (owner 17 Nov, Q2): a system-funded, quantity-capped buy order is marked
    // ONLY here, in the debug part: the player routes keep it a plain buy order. The daemon already
    // tags it (seed_source "phantom" on GetOrders and ListStationOrders rows).
    debug: {
      source: seed ? (row.seed_source === "phantom" ? "phantom" : "seed") : String(row.source || ""),
      capped: seed && bid && row.seed_source === "phantom",
      ownerID: id(row.owner_id) || null,
      orderID: row.order_id === undefined || row.order_id === null ? null : String(row.order_id),
      issuedAtMs: issued,
      durationDays,
    },
  };
}

/**
 * @param {object} deps
 * @param {{call: (method: string, params: object) => Promise<any>}|null} deps.daemon  the market daemon client
 * @param {(stationID: number) => object|null} [deps.describeStation]  station, system and region names
 * @param {(typeID: number) => string|null} [deps.typeName]
 * @param {(ownerID: number) => string|null} [deps.ownerName]  debug rows only
 * @param {() => number} [deps.now]
 * @param {boolean} [deps.allowDebug]
 * @param {() => number[]} [deps.listRegions]  the regions "All regions" asks about (#531 M3)
 * @param {(typeID: number) => {basePrice: number, volume: number}|null} [deps.typeFacts]  header card (#531 polish)
 * @param {() => boolean} [deps.historyEnabled]  the luMonitorMarketHistoryEnabled switch, read per call (#531 M4)
 */
function createMarketBrowser({ daemon = null, describeStation = () => null, typeName = () => null,
  ownerName = () => null, now = Date.now, allowDebug = true, listRegions = () => [],
  historyEnabled = () => false, typeFacts = () => null } = {}) {
  const stations = new Map();   // stationID -> { atMs, built } | { building: Promise }
  const work = { daemonCalls: 0, cacheHits: 0, joined: 0 };
  const fresh = (entry, nowMs, ttl = STATION_CACHE_MS) => entry && entry.built && nowMs >= entry.atMs && nowMs - entry.atMs < ttl;

  function keep(stationID, entry) {
    stations.delete(stationID);
    stations.set(stationID, entry);
    while (stations.size > STATIONS_MAX) stations.delete(stations.keys().next().value);
  }

  // b27: a page (types above afterTypeID) or an item search (typeIDs) of one station; key = all three.
  async function readStation(stationID, nowMs, page = { afterTypeID: 0, typeIDs: [] }) {
    if (!daemon || typeof daemon.call !== "function") {
      return { running: false, reason: "this server has no market daemon client" };
    }
    work.daemonCalls += 1;
    let answer;
    try {
      const request = { station_id: stationID, limit: STATION_ROW_LIMIT };
      if (page.typeIDs.length) request.type_ids = page.typeIDs;
      else if (page.afterTypeID) request.after_type_id = page.afterTypeID;
      answer = await daemon.call("ListStationOrders", request);
    } catch (error) {
      return { running: false, unsupported: isUnsupported(error),
        reason: isUnsupported(error)
          ? "the market program on this server is older than the Monitor: rebuild and restart the market to load a station"
          : `the market daemon did not answer: ${reasonOf(error)}` };
    }
    if (!answer || !Array.isArray(answer.sells) || !Array.isArray(answer.buys)) {
      return { running: false, reason: "the market daemon gave no station answer" };
    }
    return { running: true, readAtMs: nowMs, truncated: answer.truncated === true,
      nextAfterTypeID: id(answer.next_after_type_id) || null,
      sells: answer.sells.map(stationRow), buys: answer.buys.map(stationRow) };
  }

  async function stationEntry(stationID, nowMs, page = { afterTypeID: 0, typeIDs: [] }) {
    const key = `${stationID}:${page.afterTypeID}:${page.typeIDs.join(",")}`;
    const entry = stations.get(key);
    if (fresh(entry, nowMs)) { work.cacheHits += 1; return entry; }
    if (entry && entry.building) { work.joined += 1; return entry.building; }
    const building = readStation(stationID, nowMs, page).then((built) => {
      const done = { atMs: nowMs, built };
      // Only a good answer is kept the minute; "unavailable" is asked again on the next Load, so a
      // market that comes back shows at once (L5 review note 1).
      if (built.running === true) keep(key, done);
      else stations.delete(key);
      return done;
    }, (error) => {
      stations.delete(key);
      throw error;
    });
    keep(key, { building });
    return building;
  }

  /**
   * One station's market. `{ running: false, reason }` when it cannot be read: a daemon that is
   * down is "unavailable", never an empty station.
   */
  async function byStation(query = {}, options = {}) {
    const nowMs = now();
    const debug = allowDebug === true && options.allowDebug !== false && query.debug === true;
    const stationID = id(query.stationID);
    if (!stationID) {
      return { ok: true, running: false, needsStation: true, debug, serverTime: nowMs,
        reason: "pick a station and press Load" };
    }
    let place = null;
    try { place = describeStation(stationID); } catch (_error) { place = null; }
    if (!place) {
      return { ok: true, running: false, debug, serverTime: nowMs, stationID,
        reason: "no such station" };
    }
    // b27: a big hub holds more rows than one answer: page on (afterTypeID) or search items (typeIDs).
    const typeIDs = [...new Set((Array.isArray(query.typeIDs) ? query.typeIDs : String(query.typeIDs || "").split(","))
      .map(id).filter(Boolean))].sort((left, right) => left - right).slice(0, STATION_TYPE_IDS_MAX);
    const afterTypeID = typeIDs.length ? 0 : id(query.afterTypeID);
    const entry = await stationEntry(stationID, nowMs, { afterTypeID, typeIDs });
    const built = entry.built;
    const head = { ok: true, debug, serverTime: nowMs, stationID, stationName: place.stationName || null,
      systemID: id(place.systemID), systemName: place.systemName || null,
      security: place.security ?? null, regionID: id(place.regionID), regionName: place.regionName || null,
      ageMs: Math.max(0, nowMs - entry.atMs), cacheMs: STATION_CACHE_MS };
    if (built.running !== true) return { ...head, running: false, reason: built.reason || "unavailable" };
    const names = new Map();
    const owners = new Map();
    const name = (typeID) => {
      if (!names.has(typeID)) {
        let value = null;
        try { value = typeName(typeID) || null; } catch (_error) { value = null; }
        names.set(typeID, value);
      }
      return names.get(typeID);
    };
    const owner = (ownerID) => {
      if (!ownerID) return null;
      if (!owners.has(ownerID)) {
        let value = null;
        try { value = ownerName(ownerID) || null; } catch (_error) { value = null; }
        owners.set(ownerID, value);
      }
      return owners.get(ownerID);
    };
    const shape = (row) => {
      const shaped = { ...row, typeName: name(row.typeID) };
      if (debug) shaped.debug = { ...row.debug, ownerName: owner(row.debug.ownerID) };
      else delete shaped.debug;
      return shaped;
    };
    const sells = built.sells.map(shape);
    const buys = built.buys.map(shape);
    return { ...head, running: true, truncated: built.truncated, rowLimit: STATION_ROW_LIMIT,
      nextAfterTypeID: built.nextAfterTypeID || null, afterTypeID: afterTypeID || null, searched: typeIDs.length > 0,
      counts: { sells: sells.length, buys: buys.length, npcShop: sells.filter((row) => row.npcShop).length },
      sells, buys, ...(debug ? { work: { ...work } } : {}) };
  }

  // ---- #531 M2: one item's order book in one region (the game's market window) ----
  // The daemon's read-only GetOrders, which it already caches per (region, item). Kept here the
  // same minute in a ring of BOOKS_MAX; a failed read is not kept. Rows are the book's own order:
  // sells cheapest first, buys dearest first. Station names are joined per distinct station.
  const books = new Map();   // "regionID:typeID" -> { atMs, built } | { building }

  function keepBook(key, entry) {
    books.delete(key);
    books.set(key, entry);
    while (books.size > BOOKS_MAX) books.delete(books.keys().next().value);
  }

  async function readBook(regionID, typeID, nowMs) {
    if (!daemon || typeof daemon.call !== "function") return { running: false, reason: "this server has no market daemon client" };
    work.daemonCalls += 1;
    let answer;
    try {
      answer = await daemon.call("GetOrders", { region_id: regionID, type_id: typeID });
    } catch (error) {
      return { running: false, reason: `the market daemon did not answer: ${reasonOf(error)}` };
    }
    if (!answer || !Array.isArray(answer.sells) || !Array.isArray(answer.buys)) {
      return { running: false, reason: "the market daemon gave no order book" };
    }
    const placed = (row) => ({ ...stationRow(row), stationID: id(row.station_id), systemID: id(row.solar_system_id) });
    return { running: true, readAtMs: nowMs, sells: answer.sells.map(placed), buys: answer.buys.map(placed) };
  }

  /** One item's orders from every K-space region, merged: the best EVERYWHERE_ROWS_MAX of each side. */
  async function readEverywhere(typeID, nowMs) {
    let regionIDs = [];
    try { regionIDs = (listRegions() || []).map(id).filter(Boolean); } catch (_error) { regionIDs = []; }
    if (!regionIDs.length) return { running: false, reason: "this server cannot list its regions" };
    const sells = [];
    const buys = [];
    let answered = 0;
    let reason = "";
    for (let at = 0; at < regionIDs.length; at += EVERYWHERE_PARALLEL) {
      const parts = await Promise.all(regionIDs.slice(at, at + EVERYWHERE_PARALLEL).map((regionID) => readBook(regionID, typeID, nowMs)));
      for (const part of parts) {
        if (part.running !== true) { reason = reason || part.reason || "a region did not answer"; continue; }
        answered += 1;
        for (const row of part.sells) sells.push(row);
        for (const row of part.buys) buys.push(row);
      }
    }
    if (!answered) return { running: false, reason: reason || "the market daemon did not answer" };
    sells.sort((left, right) => left.price - right.price);
    buys.sort((left, right) => right.price - left.price);
    return { running: true, readAtMs: nowMs, partial: answered < regionIDs.length,
      totals: { sells: sells.length, buys: buys.length },
      truncated: sells.length > EVERYWHERE_ROWS_MAX || buys.length > EVERYWHERE_ROWS_MAX,
      sells: sells.slice(0, EVERYWHERE_ROWS_MAX), buys: buys.slice(0, EVERYWHERE_ROWS_MAX) };
  }

  /**
   * One item's book in one region, or in every region at once when `query.everywhere` is true (the
   * Market's "New Eden"). `{ running: false, reason }` when it cannot be read; never an empty book for a
   * daemon that is down.
   */
  async function byType(query = {}, options = {}) {
    const nowMs = now();
    const debug = allowDebug === true && options.allowDebug !== false && query.debug === true;
    const everywhere = query.everywhere === true;
    const typeID = id(query.typeID), regionID = everywhere ? 0 : id(query.regionID);
    const head = { ok: true, debug, serverTime: nowMs, typeID, regionID };
    if (!typeID || (!regionID && !everywhere)) {
      return { ...head, running: false, needsPick: true, reason: "pick an item and a region" };
    }
    const key = everywhere ? `all:${typeID}` : `${regionID}:${typeID}`;
    let entry = books.get(key);
    if (fresh(entry, nowMs, BOOK_CACHE_MS)) work.cacheHits += 1;
    else if (entry && entry.building) { work.joined += 1; entry = await entry.building; }
    else {
      const building = (everywhere ? readEverywhere(typeID, nowMs) : readBook(regionID, typeID, nowMs)).then((built) => {
        const done = { atMs: nowMs, built };
        if (built.running === true) keepBook(key, done);
        else books.delete(key);
        return done;
      }, (error) => { books.delete(key); throw error; });
      keepBook(key, { building });
      entry = await building;
    }
    const built = entry.built;
    if (built.running !== true) return { ...head, running: false, reason: built.reason || "unavailable" };
    let itemName = null;
    try { itemName = typeName(typeID) || null; } catch (_error) { itemName = null; }
    // #531 polish: the item's base price and volume for the header card (item registry, no daemon).
    let facts = null;
    try { facts = typeFacts(typeID) || null; } catch (_error) { facts = null; }
    const places = new Map();
    const placeOf = (stationID) => {
      if (!places.has(stationID)) {
        let place = null;
        try { place = describeStation(stationID); } catch (_error) { place = null; }
        places.set(stationID, place || {});
      }
      return places.get(stationID);
    };
    const owners = new Map();
    const shape = (row) => {
      const place = placeOf(row.stationID);
      const shaped = { ...row, typeName: itemName, stationName: place.stationName || null,
        systemName: place.systemName || null, security: place.security ?? null };
      if (debug) {
        const ownerID = row.debug.ownerID;
        if (ownerID && !owners.has(ownerID)) {
          let value = null;
          try { value = ownerName(ownerID) || null; } catch (_error) { value = null; }
          owners.set(ownerID, value);
        }
        shaped.debug = { ...row.debug, ownerName: ownerID ? owners.get(ownerID) : null };
      } else delete shaped.debug;
      return shaped;
    };
    return { ...head, running: true, typeName: itemName, ageMs: Math.max(0, nowMs - entry.atMs), cacheMs: BOOK_CACHE_MS,
      basePrice: facts && Number.isFinite(Number(facts.basePrice)) ? Number(facts.basePrice) : null,
      volume: facts && Number.isFinite(Number(facts.volume)) ? Number(facts.volume) : null,
      sells: built.sells.map(shape), buys: built.buys.map(shape),
      counts: built.totals || { sells: built.sells.length, buys: built.buys.length },
      ...(everywhere ? { truncated: built.truncated, rowLimit: EVERYWHERE_ROWS_MAX, partial: built.partial } : {}) };
  }

  // ---- #531 M3: one item in every region ("All regions", evemarketbrowser's region 0) ----
  // One read-only GetTypeRegionSummaries per item a minute, over the regions `listRegions` names
  // (K-space). The daemon answers from its own region summaries -- the rows GetRegionBest gives the
  // client -- so this is one call, not one per region. Kept per item in a ring of ALL_REGIONS_MAX;
  // a failed read is not kept.
  const allRegions = new Map();   // typeID -> { atMs, built } | { building }

  function keepAll(key, entry) {
    allRegions.delete(key);
    allRegions.set(key, entry);
    while (allRegions.size > ALL_REGIONS_MAX) allRegions.delete(allRegions.keys().next().value);
  }

  async function readAllRegions(typeID, nowMs) {
    if (!daemon || typeof daemon.call !== "function") return { running: false, reason: "this server has no market daemon client" };
    let regionIDs = [];
    try { regionIDs = (listRegions() || []).map(id).filter(Boolean); } catch (_error) { regionIDs = []; }
    if (!regionIDs.length) return { running: false, reason: "this server cannot list its regions" };
    work.daemonCalls += 1;
    let answer;
    try {
      answer = await daemon.call("GetTypeRegionSummaries", { type_id: typeID, region_ids: regionIDs });
    } catch (error) {
      return { running: false, unsupported: isUnsupported(error),
        reason: isUnsupported(error)
          ? "the market program on this server is older than the Monitor: rebuild and restart the market to see all regions"
          : `the market daemon did not answer: ${reasonOf(error)}` };
    }
    if (!answer || !Array.isArray(answer.regions)) return { running: false, reason: "the market daemon gave no region answer" };
    const price = (value) => (value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value));
    const rows = answer.regions.map((row) => ({ regionID: id(row.region_id),
      bestSell: price(row.best_ask_price), sellQuantity: Math.trunc(finite(row.total_ask_quantity)),
      bestSellStationID: id(row.best_ask_station_id) || null,
      bestBuy: price(row.best_bid_price), buyQuantity: Math.trunc(finite(row.total_bid_quantity)),
      bestBuyStationID: id(row.best_bid_station_id) || null }));
    return { running: true, rows, regionsAsked: regionIDs.length, truncated: answer.truncated === true };
  }

  /** One item's best sell and buy per region, plus the best in the universe. */
  async function byTypeAllRegions(query = {}) {
    const nowMs = now();
    const typeID = id(query.typeID);
    const head = { ok: true, serverTime: nowMs, typeID };
    if (!typeID) return { ...head, running: false, needsPick: true, reason: "pick an item" };
    let entry = allRegions.get(typeID);
    if (fresh(entry, nowMs, BOOK_CACHE_MS)) work.cacheHits += 1;
    else if (entry && entry.building) { work.joined += 1; entry = await entry.building; }
    else {
      const building = readAllRegions(typeID, nowMs).then((built) => {
        const done = { atMs: nowMs, built };
        if (built.running === true) keepAll(typeID, done);
        else allRegions.delete(typeID);
        return done;
      }, (error) => { allRegions.delete(typeID); throw error; });
      keepAll(typeID, { building });
      entry = await building;
    }
    const built = entry.built;
    if (built.running !== true) return { ...head, running: false, reason: built.reason || "unavailable" };
    let itemName = null;
    try { itemName = typeName(typeID) || null; } catch (_error) { itemName = null; }
    const names = new Map();
    const stationNamed = (stationID) => {
      if (!stationID) return null;
      if (!names.has(stationID)) {
        let place = null;
        try { place = describeStation(stationID); } catch (_error) { place = null; }
        names.set(stationID, place ? { stationName: place.stationName || null, systemName: place.systemName || null,
          security: place.security ?? null } : null);
      }
      return names.get(stationID);
    };
    const rows = built.rows.map((row) => ({ ...row, bestSellAt: stationNamed(row.bestSellStationID),
      bestBuyAt: stationNamed(row.bestBuyStationID) }));
    const sells = rows.filter((row) => row.bestSell !== null);
    const buys = rows.filter((row) => row.bestBuy !== null);
    const best = {
      sell: sells.length ? sells.reduce((low, row) => (row.bestSell < low.bestSell ? row : low)) : null,
      buy: buys.length ? buys.reduce((high, row) => (row.bestBuy > high.bestBuy ? row : high)) : null,
    };
    return { ...head, running: true, typeName: itemName, ageMs: Math.max(0, nowMs - entry.atMs), cacheMs: BOOK_CACHE_MS,
      regionsAsked: built.regionsAsked, truncated: built.truncated,
      best: { sellRegionID: best.sell ? best.sell.regionID : null, sell: best.sell ? best.sell.bestSell : null,
        buyRegionID: best.buy ? best.buy.regionID : null, buy: best.buy ? best.buy.bestBuy : null },
      rows: rows.sort((left, right) => (left.bestSell ?? Infinity) - (right.bestSell ?? Infinity) || left.regionID - right.regionID) };
  }

  // ---- #531 M4: one item's price history (switch luMonitorMarketHistoryEnabled, default ON) ----
  // The daemon's read-only GetHistory, which keeps ONE daily history per item for all regions
  // together, so the answer is labelled "all regions". Off (switched off), nothing is asked. On (the default), one read per item
  // a minute in a ring of HISTORIES_MAX, trimmed to the last HISTORY_DAYS_MAX days.
  const histories = new Map();   // typeID -> { atMs, built } | { building }

  function keepHistory(key, entry) {
    histories.delete(key);
    histories.set(key, entry);
    while (histories.size > HISTORIES_MAX) histories.delete(histories.keys().next().value);
  }

  async function readHistory(typeID, nowMs) {
    if (!daemon || typeof daemon.call !== "function") return { running: false, reason: "this server has no market daemon client" };
    work.daemonCalls += 1;
    let answer;
    try {
      answer = await daemon.call("GetHistory", { type_id: typeID });
    } catch (error) {
      return { running: false, reason: `the market daemon did not answer: ${reasonOf(error)}` };
    }
    if (!answer || !Array.isArray(answer.rows)) return { running: false, reason: "the market daemon gave no history" };
    const floorDay = new Date(nowMs - HISTORY_DAYS_MAX * 86_400_000).toISOString().slice(0, 10);
    const rows = answer.rows
      .map((row) => ({ day: String(row.day || "").slice(0, 10), low: finite(row.low_price), high: finite(row.high_price),
        average: finite(row.avg_price), volume: Math.trunc(finite(row.volume)), orders: Math.trunc(finite(row.order_count)) }))
      .filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.day) && row.day >= floorDay)
      .sort((left, right) => (left.day < right.day ? -1 : left.day > right.day ? 1 : 0));
    return { running: true, rows };
  }

  /** One item's daily history, all regions together; `{ running: false, off: true }` while switched off. */
  async function history(query = {}) {
    const nowMs = now();
    const typeID = id(query.typeID);
    const head = { ok: true, serverTime: nowMs, typeID, scope: "all regions" };
    let enabled = false;
    try { enabled = historyEnabled() === true; } catch (_error) { enabled = false; }
    if (!enabled) {
      return { ...head, running: false, off: true, reason: "price history is off on this server (luMonitorMarketHistoryEnabled)" };
    }
    if (!typeID) return { ...head, running: false, needsPick: true, reason: "pick an item" };
    let entry = histories.get(typeID);
    if (fresh(entry, nowMs, BOOK_CACHE_MS)) work.cacheHits += 1;
    else if (entry && entry.building) { work.joined += 1; entry = await entry.building; }
    else {
      const building = readHistory(typeID, nowMs).then((built) => {
        const done = { atMs: nowMs, built };
        if (built.running === true) keepHistory(typeID, done);
        else histories.delete(typeID);
        return done;
      }, (error) => { histories.delete(typeID); throw error; });
      keepHistory(typeID, { building });
      entry = await building;
    }
    const built = entry.built;
    if (built.running !== true) return { ...head, running: false, reason: built.reason || "unavailable" };
    let itemName = null;
    try { itemName = typeName(typeID) || null; } catch (_error) { itemName = null; }
    return { ...head, running: true, typeName: itemName, ageMs: Math.max(0, nowMs - entry.atMs), cacheMs: BOOK_CACHE_MS,
      daysMax: HISTORY_DAYS_MAX, rows: built.rows };
  }

  // ---- #531 polish item 5 (owner 17 Nov): one region's market pulse ----
  // The read-only GetRegionPulse: the widest spreads and the most stock by value, from the daemon's
  // region summary. One call per region a minute (ring of PULSES_MAX), only when asked; a failed
  // read is not kept. No owner data in it.
  const pulses = new Map();   // regionID -> { atMs, built } | { building }

  function keepPulse(key, entry) {
    pulses.delete(key);
    pulses.set(key, entry);
    while (pulses.size > PULSES_MAX) pulses.delete(pulses.keys().next().value);
  }

  async function readPulse(regionID, nowMs) {
    if (!daemon || typeof daemon.call !== "function") return { running: false, reason: "this server has no market daemon client" };
    work.daemonCalls += 1;
    let answer;
    try {
      answer = await daemon.call("GetRegionPulse", { region_id: regionID, limit: 10 });
    } catch (error) {
      return { running: false, reason: isUnsupported(error)
        ? "the market program on this server is older than the Monitor: rebuild and restart the market to see the pulse"
        : `the market daemon did not answer: ${reasonOf(error)}` };
    }
    if (!answer || !Array.isArray(answer.top_spreads) || !Array.isArray(answer.most_stocked)) {
      return { running: false, reason: "the market daemon gave no pulse" };
    }
    return { running: true, readAtMs: nowMs, itemsTraded: Math.trunc(finite(answer.items_traded)),
      spreads: answer.top_spreads.map((row) => ({ typeID: id(row.type_id), bestSell: finite(row.best_ask_price),
        bestBuy: finite(row.best_bid_price), spreadPercent: finite(row.spread_percent),
        sellQuantity: Math.trunc(finite(row.total_ask_quantity)), buyQuantity: Math.trunc(finite(row.total_bid_quantity)) })),
      stocked: answer.most_stocked.map((row) => ({ typeID: id(row.type_id), bestSell: finite(row.best_ask_price),
        sellQuantity: Math.trunc(finite(row.total_ask_quantity)), value: finite(row.ask_value) })) };
  }

  /** One region's pulse: widest spreads and most stock by value. */
  async function pulse(query = {}) {
    const nowMs = now();
    const regionID = id(query.regionID);
    const head = { ok: true, serverTime: nowMs, regionID };
    if (!regionID) return { ...head, running: false, needsPick: true, reason: "pick a region" };
    let entry = pulses.get(regionID);
    if (fresh(entry, nowMs, BOOK_CACHE_MS)) work.cacheHits += 1;
    else if (entry && entry.building) { work.joined += 1; entry = await entry.building; }
    else {
      const building = readPulse(regionID, nowMs).then((built) => {
        const done = { atMs: nowMs, built };
        if (built.running === true) keepPulse(regionID, done);
        else pulses.delete(regionID);
        return done;
      }, (error) => { pulses.delete(regionID); throw error; });
      keepPulse(regionID, { building });
      entry = await building;
    }
    const built = entry.built;
    if (built.running !== true) return { ...head, running: false, reason: built.reason || "unavailable" };
    const names = new Map();
    const named = (row) => {
      if (!names.has(row.typeID)) {
        let value = null;
        try { value = typeName(row.typeID) || null; } catch (_error) { value = null; }
        names.set(row.typeID, value);
      }
      return { ...row, typeName: names.get(row.typeID) };
    };
    return { ...head, running: true, ageMs: Math.max(0, nowMs - entry.atMs), cacheMs: BOOK_CACHE_MS,
      itemsTraded: built.itemsTraded, spreads: built.spreads.map(named), stocked: built.stocked.map(named) };
  }

  // ---- Monitor UI v1: every item with an order in one region (the Market tab's list and tree) ----
  // The read-only GetRegionBest the game client's market window already uses: the daemon keeps one
  // summary row per item per region in memory (refreshed on writes), so this is one call per region
  // per BOOK_CACHE_MS, made only when a page asks, and never a scan of the order tables. Rows are
  // kept compact (arrays) in a ring of ITEM_REGIONS_MAX regions; a region of ~19,000 items is about
  // 2 MB. A failed read is not kept. Filtering, sorting and paging happen in the Monitor process.
  // Row: [typeID, name, bestSell, bestBuy, forSale (units on sell orders), wanted (units on buy orders)].
  const regionItems = new Map();   // regionID -> { atMs, built } | { building }

  function keepRegionItems(key, entry) {
    regionItems.delete(key);
    regionItems.set(key, entry);
    while (regionItems.size > ITEM_REGIONS_MAX) regionItems.delete(regionItems.keys().next().value);
  }

  let regionFailureLoggedAtMs = -Infinity;
  function noteRegionReadFailure(regionID, nowMs, error) {
    if (nowMs - regionFailureLoggedAtMs < 60_000) return;
    regionFailureLoggedAtMs = nowMs;
    try {
      require("../../utils/logger").warn(`[LuMonitor] market items read failed region=${regionID}: ${reasonOf(error)}`);
    } catch (_error) { /* no logger in a bare Monitor test: the answer is already plain */ }
  }

  async function readRegionItems(regionID, nowMs) {
    if (!daemon || typeof daemon.call !== "function") return { running: false, reason: "this server has no market daemon client" };
    work.daemonCalls += 1;
    let answer;
    try {
      answer = await daemon.call("GetRegionBest", { region_id: regionID });
    } catch (error) {
      // Players read the answer, so it is plain; the operator reads the real reason here (one line a minute at most).
      noteRegionReadFailure(regionID, nowMs, error);
      return { running: false, reason: "the market daemon did not answer" };
    }
    if (!Array.isArray(answer)) return { running: false, reason: "the market daemon gave no region summary" };
    const price = (value) => (value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) <= 0
      ? null : Number(value));
    const rows = [];
    for (const row of answer) {
      const typeID = id(row && row.type_id);
      if (!typeID) continue;
      const sell = price(row.best_ask_price), buy = price(row.best_bid_price);
      if (sell === null && buy === null) continue;
      let name = null;
      try { name = typeName(typeID) || null; } catch (_error) { name = null; }
      rows.push([typeID, name, sell, buy, sell === null ? 0 : Math.trunc(finite(row.total_ask_quantity)),
        buy === null ? 0 : Math.trunc(finite(row.total_bid_quantity))]);
    }
    return { running: true, readAtMs: nowMs, rows };
  }

  /** Every item with an order in one region: compact rows, named, in type ID order. */
  async function itemsInRegion(query = {}) {
    const nowMs = now();
    const regionID = id(query.regionID);
    const head = { ok: true, serverTime: nowMs, regionID };
    if (!regionID) return { ...head, running: false, needsPick: true, reason: "pick a region" };
    // Only a real K-space region is read: an invented ID would cache an empty answer in the ring and push a real
    // region out (and cost a daemon call each time). If the region list cannot be read, the check is skipped.
    let known = [];
    try { known = (listRegions() || []).map(id).filter(Boolean); } catch (_error) { known = []; }
    if (known.length && !known.includes(regionID)) return { ...head, running: false, reason: "unknown region" };
    let entry = regionItems.get(regionID);
    if (fresh(entry, nowMs, BOOK_CACHE_MS)) work.cacheHits += 1;
    else if (entry && entry.building) { work.joined += 1; entry = await entry.building; }
    else {
      const building = readRegionItems(regionID, nowMs).then((built) => {
        const done = { atMs: nowMs, built };
        if (built.running === true) keepRegionItems(regionID, done);
        else regionItems.delete(regionID);
        return done;
      }, (error) => { regionItems.delete(regionID); throw error; });
      keepRegionItems(regionID, { building });
      entry = await building;
    }
    const built = entry.built;
    if (built.running !== true) return { ...head, running: false, reason: built.reason || "unavailable" };
    return { ...head, running: true, ageMs: Math.max(0, nowMs - entry.atMs), cacheMs: BOOK_CACHE_MS, rows: built.rows };
  }

  function invalidate() {
    stations.clear();
    books.clear();
    allRegions.clear();
    histories.clear();
    pulses.clear();
    regionItems.clear();
  }

  return { byStation, byType, byTypeAllRegions, history, pulse, itemsInRegion, invalidate, work };
}

module.exports = { createMarketBrowser, rangeLabel, stationRow, STATION_CACHE_MS, STATIONS_MAX, STATION_ROW_LIMIT, BOOKS_MAX, BOOK_CACHE_MS,
  ALL_REGIONS_MAX, HISTORIES_MAX, HISTORY_DAYS_MAX, PULSES_MAX, ITEM_REGIONS_MAX };
