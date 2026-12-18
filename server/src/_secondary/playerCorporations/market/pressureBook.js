"use strict";

// The corp's own price pressure (corp selling v2, V-6, plan 3.1): every unit
// the corps of this mod sell is recorded per station and region with the
// anchor it sold against (lib/market/pressureModel recordSale), decayed as the
// market manager decays it, and stored at /marketPressure (pruned of entries
// that no longer move any bid). One book for every corp: they sell into one
// market.
//
// Anchors: the market does not serve them, so a bid seen is turned into one as
// bid / impact(own pressure at the time the bid was seen). The daemon reprices
// only every 15 minutes, so a book read again with the same top bid has not
// moved since it was first seen: its anchor is the one estimated then, not
// one from the pressure now (which would count a sale the bid does not show
// yet and so overrate the anchor). Observations are kept for a day, stored
// with the ledger whenever a sale is recorded. Only those where the ledger
// holds pressure are stored (LU): elsewhere the anchor is the bid itself, so
// a restart loses nothing, and the row grows with the corps' sales, not with
// every bid the price board reads (up to SEEN_MAX in memory).
//
// Cautious first reads: a bid not seen before (or seen with another price)
// while the corp has its own pressure there is taken as the anchor itself,
// not divided up, when the bid may not show the corp's sales yet: the corp
// sold there within REPRICE_MS (the daemon reprices every 15 minutes), or
// it is the first read of that bid at all (a restart, a day-old memory). A
// lower anchor only makes the corp sell less.
// Pressure the corp did not cause (the player's own sales) makes an anchor low:
// the corp errs cautious.
//
//   record({ typeID, stationID, regionID, quantity, anchor, atMs?, corporationID? }) -> boolean
//       (or value: ISK at the anchor) one corp sale, in memory at once and
//       stored by the next flush (LU: one write per FLUSH_MS, not one per
//       sold line; deps.schedule(fn, ms) arms it, a timer by default; a write
//       that fails is tried again twice as late each time, up to FLUSH_MAX_MS,
//       and logged once per run of failures)
//   flush() -> boolean   writes the book now when a sale changed it (pruned)
//   ownLedger(corpID) -> { stations, regions } a copy of the corp's own
//       share (LU: the Market page shows a corp its own figures)
//   pressureAt({ typeID, stationID, regionID }, atMs?) -> own pressure there
//   observe(where, bid) -> anchor | null   a bid read at `where` now
//   curve(where, bid) -> { anchor, pressure } | null   pressure as of now
//   current(where, bid) -> the bid now by the model (a cached read moved by
//       the corp's own sales since it was seen); bid when it cannot tell
//   maxUnits(where, bid, stopPrice) -> units sellable while each unit still
//       bids at or above stopPrice (gross); Infinity: no limit
//   lossOn(where, bid, isk?) -> ISK the next `isk` (10M) of sales there lose
//       to pressure against selling it all at today's price
//   ledger() -> the ledger as stored

const model = require("./pressureModel");

const BOOK_PATH = "/marketPressure";
const SEEN_KEEP_MS = 24 * 60 * 60 * 1000;
const SEEN_MAX = 5000;
const LOSS_ISK = 10_000_000;
const REPRICE_MS = 15 * 60 * 1000;
// LU: sales recorded within this long are stored in one write.
const FLUSH_MS = 2000;
// A write that keeps failing is tried again at most this late.
const FLUSH_MAX_MS = 60_000;

const toId = (value) => Math.trunc(Number(value)) || 0;
// A plain-data copy (the book is JSON).
const copyOf = (value) => JSON.parse(JSON.stringify(value));

function whereOf(where) {
  return { typeID: toId(where && where.typeID), stationID: toId(where && where.stationID), regionID: toId(where && where.regionID) };
}

function createPressureBook(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const params = deps.params || model.PARAMS;
  let ledger = null;
  const seen = new Map(); // `${typeID}:${stationID}:${regionID}` -> { bid, anchor, atMs }
  // LU: each corp's own share of the book. The book is shared (one market),
  // but a corp is shown only its own figures (ownLedger). { [corpID]: {
  // stations: { "typeID:stationID": { p, atMs } }, regions: { "typeID:regionID":
  // { p, atMs } } } } (recordSale on a ledger of its own), decayed and pruned
  // by the same rule as the book, so another corp's later sales there never
  // keep it alive. Stored with the ledger; a row saved with regions only
  // reads as no station shares.
  let byCorp = {};
  let dirty = false;
  let armed = false;
  let failures = 0; // writes failed in a row
  const schedule = typeof deps.schedule === "function" ? deps.schedule : (fn, ms) => {
    const timer = setTimeout(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.pressureBook", fn), ms);
    if (timer && typeof timer.unref === "function") timer.unref();
  };

  function load() {
    if (ledger) return ledger;
    ledger = model.emptyLedger();
    if (!repo) return ledger;
    try {
      const result = repo.read(table, BOOK_PATH);
      // A copy: read() hands out the store's cached row, which must change only by a write.
      const data = result && result.success && result.data && typeof result.data === "object" ? copyOf(result.data) : null;
      if (data && (data.stations || data.regions)) ledger = { stations: { ...(data.stations || {}) }, regions: { ...(data.regions || {}) } };
      for (const [corpID, own] of Object.entries((data && data.byCorp) || {})) {
        const regions = own && own.regions && typeof own.regions === "object" ? own.regions : {};
        const stations = own && own.stations && typeof own.stations === "object" ? own.stations : {};
        if (Object.keys(regions).length || Object.keys(stations).length) byCorp[corpID] = { stations: { ...stations }, regions: { ...regions } };
      }
      for (const [key, entry] of Object.entries((data && data.seen) || {})) {
        if (entry && Number(entry.bid) > 0 && Number(entry.anchor) > 0 && now() - Number(entry.atMs) < SEEN_KEEP_MS && !seen.has(key)) {
          seen.set(key, { bid: Number(entry.bid), anchor: Number(entry.anchor), atMs: Number(entry.atMs) });
        }
      }
    } catch (error) {
      if (log) log.warn(`[pressure] ${BOOK_PATH} unreadable: ${error.message}`);
    }
    return ledger;
  }

  function record(sale = {}) {
    const atMs = Number(sale.atMs) > 0 ? Number(sale.atMs) : now();
    const before = load();
    const added = model.recordSale(before, { ...sale, atMs }, params);
    if (added === before) return false; // nothing to record (no type, no units)
    ledger = added;
    const corpID = toId(sale.corporationID);
    if (corpID) byCorp[corpID] = model.recordSale(ownLedger(corpID), { ...sale, atMs }, params);
    dirty = true;
    arm();
    return true;
  }

  // One flush armed at a time; a write that fails arms the next, each one
  // twice as late (FLUSH_MS up to FLUSH_MAX_MS) until a write lands (LU).
  function arm() {
    if (!repo || armed) return;
    armed = true;
    try {
      schedule(() => {
        armed = false;
        flush();
      }, delayOf(failures));
    } catch (_) {
      armed = false;
    }
  }

  // The book pruned, then written once (LU: per FLUSH_MS, see record).
  function flush() {
    if (!dirty) return true;
    const next = model.pruneLedger(load(), now(), params);
    ledger = next;
    const corps = {};
    for (const [corpID, own] of Object.entries(byCorp)) {
      const kept = model.pruneLedger({ stations: own.stations || {}, regions: own.regions || {} }, now(), params);
      if (Object.keys(kept.stations).length || Object.keys(kept.regions).length) corps[corpID] = kept;
    }
    byCorp = corps;
    dirty = false;
    if (!repo) return true;
    try {
      const empty = !Object.keys(next.stations).length && !Object.keys(next.regions).length;
      const kept = {};
      for (const [key, entry] of seen) if (now() - entry.atMs < SEEN_KEEP_MS && pressed(next, key)) kept[key] = entry;
      const stored = Object.keys(corps).length ? { byCorp: corps } : {};
      const result = empty && !Object.keys(kept).length ? repo.remove(table, BOOK_PATH) : repo.write(table, BOOK_PATH, copyOf({ ...next, seen: kept, ...stored }));
      if (result && result.success === false) return unsaved(result.errorMsg || "refused");
      failures = 0;
      return true;
    } catch (error) {
      return unsaved(error.message);
    }
  }

  // A failed write: logged once per run of failures, tried again later each time.
  function unsaved(reason) {
    dirty = true;
    failures += 1;
    if (failures === 1 && log) log.warn(`[pressure] ${BOOK_PATH} not saved: ${reason}; tried again, logged once until a write lands`);
    arm();
    return false;
  }

  // The corp's own share of the book: { stations, regions } (empty when none).
  // A copy: a caller changing it never changes the book.
  function ownLedger(corporationID) {
    load();
    const own = byCorp[toId(corporationID)];
    return copyOf({ stations: (own && own.stations) || {}, regions: (own && own.regions) || {} });
  }

  // Whether the ledger holds pressure for an observation's type:station:region key.
  function pressed(book, key) {
    const [typeID, stationID, regionID] = String(key).split(":");
    return Boolean(book.stations[`${typeID}:${stationID}`] || book.regions[`${typeID}:${regionID}`]);
  }

  function pressureAt(where, atMs = now()) {
    return model.pressureAt(load(), whereOf(where), atMs, params);
  }

  const seenKey = (where) => `${where.typeID}:${where.stationID}:${where.regionID}`;

  function observe(rawWhere, bid) {
    const price = Number(bid);
    const where = whereOf(rawWhere);
    if (!(price > 0) || !where.typeID) return null;
    load(); // the stored observations come with the ledger
    const key = seenKey(where);
    const stored = seen.get(key);
    const fresh = stored && now() - stored.atMs < SEEN_KEEP_MS;
    if (fresh && Math.abs(stored.bid - price) <= price * 1e-9) return stored.anchor;
    const own = pressureAt(where);
    const cautious = own > 0 && (!fresh || now() - lastSaleAt(where) < REPRICE_MS);
    const anchor = cautious ? price : model.estimateAnchor(price, own, params);
    if (seen.size >= SEEN_MAX) {
      for (const [entryKey, entry] of seen) if (now() - entry.atMs >= SEEN_KEEP_MS) seen.delete(entryKey);
      if (seen.size >= SEEN_MAX) seen.clear();
    }
    seen.set(key, { bid: price, anchor, atMs: now() });
    return anchor;
  }

  // When the corp last sold this type at the station or in its region (0: never, as far as the ledger keeps).
  function lastSaleAt(where) {
    const book = load();
    const station = book.stations[`${where.typeID}:${where.stationID}`];
    const region = book.regions[`${where.typeID}:${where.regionID}`];
    return Math.max(Number(station && station.atMs) || 0, Number(region && region.atMs) || 0);
  }

  function curve(where, bid) {
    const anchor = observe(where, bid);
    return anchor ? { anchor, pressure: pressureAt(where) } : null;
  }

  function current(where, bid) {
    const known = curve(where, bid);
    return known ? model.marginalPrice({ anchor: known.anchor, pressure: known.pressure, params }) : Number(bid) || 0;
  }

  function maxUnits(where, bid, stopPrice) {
    const known = curve(where, bid);
    if (!known) return 0;
    return model.maxQuantityToPrice({ anchor: known.anchor, pressure: known.pressure, stopPrice, params });
  }

  function lossOn(where, bid, isk = LOSS_ISK) {
    const known = curve(where, bid);
    if (!known) return Infinity;
    const price = model.marginalPrice({ anchor: known.anchor, pressure: known.pressure, params });
    if (!(price > 0)) return Infinity;
    const quantity = Number(isk) / price;
    return quantity * price - model.revenue({ anchor: known.anchor, pressure: known.pressure, quantity, params }).gross;
  }

  return Object.freeze({ current, curve, flush, lossOn, maxUnits, observe, ownLedger, pressureAt, record, ledger: () => load() });
}

// The flush's delay after `failures` writes failed in a row: FLUSH_MS, then
// twice as late each time, at most FLUSH_MAX_MS.
function delayOf(failures) {
  return Math.min(FLUSH_MAX_MS, FLUSH_MS * 2 ** Math.min(failures, 16));
}

module.exports = { BOOK_PATH, FLUSH_MAX_MS, FLUSH_MS, LOSS_ISK, REPRICE_MS, SEEN_KEEP_MS, createPressureBook };
