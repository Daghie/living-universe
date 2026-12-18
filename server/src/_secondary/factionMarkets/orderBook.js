"use strict";

// b23 C1 + C3: the order book the LU Monitor's Market tab shows. Pure and read-only.
//
// Faction orders come from the economy's in-memory trade rows (station sells and open station
// buys in `stationTrades`, standing bids in `procurement.orders`); phantom bids come one daemon
// page at a time (`ListSeedBuyOrders`) and are mapped with `phantomRow`. Nothing here reads a
// store, calls the market or keeps a cache: the Monitor bridge owns the one-minute copy.
//
// Every row has a public half (where, what, side, price, volume, age) and a `debug` half (owner
// kind, faction, order and trade IDs, corporation, state, phantom cycle). Who posted an order is
// debug data: the EVE market browser does not show it and the player Monitor (O6) must not either
// (Market reviewer ruling, 14 Nov). `queryOrders` drops the debug half unless asked, and the
// owner filters only work when it is asked.

const OPEN = new Set(["open", "cancelling"]);
const DEFAULT_MAX_ROWS = 20_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
const SPOT_CHECK_MAX_KEYS = 25;

const id = value => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};
const amount = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
};
const values = collection => collection instanceof Map ? collection.values()
  : collection && typeof collection === "object" ? Object.values(collection) : [];

// Daemon order IDs are decimal strings; compare them as numbers (the procurement module's rule).
function orderIDCompare(left, right) {
  const a = Number(left), b = Number(right);
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b;
  return String(left) < String(right) ? -1 : String(left) > String(right) ? 1 : 0;
}

function idRange() {
  return { first: null, last: null, count: 0 };
}
function noteID(range, orderID) {
  if (orderID === undefined || orderID === null || orderID === "") return;
  const key = String(orderID);
  range.count += 1;
  if (range.first === null || orderIDCompare(key, range.first) < 0) range.first = key;
  if (range.last === null || orderIDCompare(key, range.last) > 0) range.last = key;
}

// The pass yields after this many rows so the async build never holds the game thread for one
// long stretch: measured ~8-15 ms (GC spikes ~40 ms) for 22,000 rows in one go, over the
// reviewer's ~20 ms bar, so the live build runs in slices of SLICE_ROWS.
const SLICE_ROWS = 2_000;

/**
 * One pass over the faction trade rows and standing bids, as a generator that yields after every
 * `sliceRows` rows. `buildFactionOrderBook` drains it at once (tests, small worlds);
 * `buildFactionOrderBookSliced` awaits `pause()` between slices. Rows changed between slices are
 * read as they are when reached: a display read, not a consistent snapshot.
 * @param {{stationTrades?: object, procurementOrders?: object, employerOf?: Function,
 *   describeStation?: Function, maxRows?: number, sliceRows?: number}} input
 */
function* walkFactionOrders(input = {}) {
  const sliceRows = Math.max(1, Math.trunc(Number(input.sliceRows)) || SLICE_ROWS);
  let sinceYield = 0;
  const employerOf = typeof input.employerOf === "function" ? input.employerOf : () => null;
  const describe = typeof input.describeStation === "function" ? input.describeStation : () => null;
  const maxRows = Math.max(0, Math.trunc(Number(input.maxRows ?? DEFAULT_MAX_ROWS)) || 0);
  const work = { tradesVisited: 0, ordersVisited: 0, stationLookups: 0, slices: 1 };
  const places = new Map();
  const placeOf = stationID => {
    if (!places.has(stationID)) {
      work.stationLookups += 1;
      let place = null;
      try { place = describe(stationID); } catch (_error) { place = null; }
      places.set(stationID, { systemID: id(place && place.systemID), regionID: id(place && place.regionID) });
    }
    return places.get(stationID);
  };
  const factionOf = row => id(row.factionID) || id(employerOf(row.corporationID)?.factionID);
  const rows = [];
  const orderIDs = { open: idRange(), retained: idRange() };
  let totalOpen = 0;
  function add(row, side, source, state, entered) {
    const factionID = factionOf(row);
    if (!factionID) return;
    noteID(orderIDs.retained, row.orderID);
    const stationID = id(row.stationID), typeID = id(row.typeID);
    const volumeLeft = Math.trunc(amount(row.remainingQuantity)), price = amount(row.price);
    if (!OPEN.has(state) || !stationID || !typeID || !volumeLeft || !price) return;
    noteID(orderIDs.open, row.orderID);
    totalOpen += 1;
    if (rows.length >= maxRows) return;
    const place = placeOf(stationID);
    rows.push({ side, stationID, systemID: place.systemID, regionID: place.regionID,
      typeID, price, volumeLeft, volumeEntered: Math.trunc(amount(entered)) || volumeLeft,
      createdAtMs: Number.isFinite(Number(row.createdAtMs)) ? Number(row.createdAtMs) : null,
      debug: { ownerKind: "faction", factionID, orderID: row.orderID === undefined || row.orderID === null ? null : String(row.orderID),
        tradeID: source === "stationTrade" ? String(row.tradeID || "") || null : null,
        corporationID: id(row.corporationID) || null, status: String(state || ""), source } });
  }
  for (const trade of values(input.stationTrades)) {
    work.tradesVisited += 1;
    if (++sinceYield >= sliceRows) { sinceYield = 0; work.slices += 1; yield; }
    if (!trade) continue;
    if (trade.kind === "sell" || trade.kind === "buy") {
      add(trade, trade.kind, "stationTrade", trade.status, trade.quantity);
    } else if (trade.orderID && factionOf(trade)) {
      noteID(orderIDs.retained, trade.orderID); // a fill of someone else's order, kept for the ID range
    }
  }
  for (const order of values(input.procurementOrders)) {
    work.ordersVisited += 1;
    if (++sinceYield >= sliceRows) { sinceYield = 0; work.slices += 1; yield; }
    if (order) add(order, "buy", "procurement", order.state, order.enteredQuantity);
  }
  return { rows, truncated: totalOpen > rows.length, totalOpen, orderIDs, work };
}

function buildFactionOrderBook(input = {}) {
  const walk = walkFactionOrders(input);
  for (;;) {
    const step = walk.next();
    if (step.done) return step.value;
  }
}

async function buildFactionOrderBookSliced(input = {}, pause = () => new Promise(resolve => setImmediate(resolve))) {
  const walk = walkFactionOrders(input);
  for (;;) {
    const step = walk.next();
    if (step.done) return step.value;
    await pause();
  }
}

/** One `ListSeedBuyOrders` row as a Market tab row. Phantom bids are system-funded buy orders. */
function phantomRow(row) {
  return { side: "buy", stationID: id(row.station_id), systemID: id(row.solar_system_id),
    regionID: id(row.region_id), typeID: id(row.type_id), price: amount(row.price),
    volumeLeft: Math.trunc(amount(row.quantity)), volumeEntered: Math.trunc(amount(row.initial_quantity)),
    createdAtMs: null,
    debug: { ownerKind: "phantom", factionID: null, cycleId: row.cycle_id || null, heldQuantity: Math.trunc(amount(row.held_quantity)),
      priceVersion: Number(row.price_version) || 0, updatedAt: row.updated_at || null } };
}

const SORTS = {
  price: row => row.price,
  volume: row => row.volumeLeft,
  age: row => row.createdAtMs ?? -1,
};
function locationCompare(a, b) {
  return a.regionID - b.regionID || a.systemID - b.systemID || a.stationID - b.stationID ||
    a.typeID - b.typeID || (a.side < b.side ? -1 : a.side > b.side ? 1 : 0) || a.price - b.price;
}

/**
 * Filter, sort and page rows. Filters: side, regionID, systemID, stationID, typeIDs (array), and
 * with `debug` only, ownerKind and factionID. Sort: location (default), price, volume, age; dir asc|desc.
 */
function queryOrders(rows, filter = {}) {
  const debug = filter.debug === true;
  const side = filter.side === "buy" || filter.side === "sell" ? filter.side : null;
  const ownerKind = debug && (filter.ownerKind === "faction" || filter.ownerKind === "phantom") ? filter.ownerKind : null;
  const factionID = debug ? id(filter.factionID) : 0, regionID = id(filter.regionID);
  const systemID = id(filter.systemID), stationID = id(filter.stationID);
  const typeIDs = Array.isArray(filter.typeIDs) && filter.typeIDs.length ? new Set(filter.typeIDs.map(id)) : null;
  const matched = (rows || []).filter(row => (!side || row.side === side) &&
    (!ownerKind || row.debug?.ownerKind === ownerKind) && (!factionID || row.debug?.factionID === factionID) &&
    (!regionID || row.regionID === regionID) && (!systemID || row.systemID === systemID) &&
    (!stationID || row.stationID === stationID) && (!typeIDs || typeIDs.has(row.typeID)));
  // Age is debug data too: phantom bids carry none, so an age column or an age sort would tell a
  // player which rows are phantom (#476 review). Without debug neither is offered.
  const key = debug || filter.sort !== "age" ? SORTS[filter.sort] : null;
  const sign = filter.dir === "desc" ? -1 : 1;
  matched.sort(key ? (a, b) => sign * (key(a) - key(b)) || locationCompare(a, b) : (a, b) => sign * locationCompare(a, b));
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(filter.pageSize)) || DEFAULT_PAGE_SIZE));
  const pages = Math.max(1, Math.ceil(matched.length / pageSize));
  const page = Math.min(pages - 1, Math.max(0, Math.trunc(Number(filter.page)) || 0));
  const slice = matched.slice(page * pageSize, (page + 1) * pageSize);
  return { total: matched.length, page, pages, pageSize,
    rows: debug ? slice : slice.map(({ debug: _debug, createdAtMs: _age, ...open }) => open) };
}

/** The keys a shop spot check asks the daemon about: goods the cache holds for that station. */
function spotCheckKeys({ stationID, typeIDs, cached, limit = SPOT_CHECK_MAX_KEYS }) {
  const station = id(stationID);
  const cap = Math.min(SPOT_CHECK_MAX_KEYS, Math.max(1, Math.trunc(Number(limit)) || SPOT_CHECK_MAX_KEYS));
  const keys = [];
  if (!station || typeof cached !== "function") return keys;
  for (const typeID of typeIDs || []) {
    const type = id(typeID);
    if (!type || !cached(station, type)) continue;
    keys.push({ station_id: station, type_id: type });
    if (keys.length >= cap) break;
  }
  return keys;
}

/** Cached shop stock against the daemon's own answer for the same keys. */
function compareSpotCheck({ keys, cached, live }) {
  const liveByKey = new Map();
  for (const row of live || []) liveByKey.set(`${id(row.station_id)}:${id(row.type_id)}`, row);
  const summary = { checked: 0, matching: 0, differing: 0, missingLive: 0 };
  const rows = (keys || []).map(key => {
    summary.checked += 1;
    const mine = cached(key.station_id, key.type_id) || {};
    const theirs = liveByKey.get(`${key.station_id}:${key.type_id}`) || null;
    const row = { typeID: key.type_id, cachedQuantity: Math.trunc(amount(mine.quantity)),
      liveQuantity: theirs ? Math.trunc(amount(theirs.quantity)) : null, cachedPrice: amount(mine.price) || null,
      livePrice: theirs ? amount(theirs.price) || null : null, verdict: "match" };
    if (!theirs) { row.verdict = "missing_live"; summary.missingLive += 1; }
    else if (row.cachedQuantity !== row.liveQuantity || Math.abs((row.cachedPrice || 0) - (row.livePrice || 0)) >= 0.005) {
      row.verdict = "differs"; summary.differing += 1;
    } else summary.matching += 1;
    return row;
  });
  return { summary, rows };
}

module.exports = { buildFactionOrderBook, buildFactionOrderBookSliced, SLICE_ROWS, phantomRow, queryOrders, spotCheckKeys, compareSpotCheck,
  orderIDCompare, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, SPOT_CHECK_MAX_KEYS };
