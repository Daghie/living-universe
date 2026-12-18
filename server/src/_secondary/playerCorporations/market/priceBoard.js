"use strict";

// The price board (regional sales, S-2): the best buy order of a type in each
// region the corp has seen (lib/market/marketSight). Only seen regions are
// ever read. A read is kept for the sight window (SIGHT_MS), so one region and
// type cost one daemon call a day, not one a pass.
//
//   best(corpID, typeID) -> [{ regionID, stationID, solarSystemID, price, quantity, atMs }]
//       the best bid of each seen region that has one and was read, best first
//       (atMs: when it was read); with the corp's pressure book (deps.pressure,
//       V-6) the price is the read moved down by the corp's own sales since,
//       and seenPrice the bid as read
//   checked(corpID, typeID) -> boolean
//       every seen region (at least one) has been read for the type
//   readIn(corpID, typeID) -> [regionID]
//       the seen regions read for the type
//   refresh(corpID, typeIDs) -> Promise<number>
//       reads the seen regions not read yet for those types, in the order
//       given, at most BOARD_MAX_CALLS daemon calls, stopping at the first
//       call with no answer (daemon down); resolves the calls made. One
//       refresh runs at a time per corp: a second call's types are read
//       after the running one's, within the same BOARD_MAX_CALLS, and the
//       second call gets that whole refresh.
//   forget(regionID, typeID)
//       drops the read of a type in a region (a sale run found its bid
//       gone): best() leaves it out and the next refresh reads it again.
//
// deps: { realMarket: { regionBids(typeID, regionID) -> Promise<[bid] | null> },
// sight: marketSight, now, log, maxCalls, pressure (lib/market/pressureBook,
// optional), isActive(corpID, typeID) -> whether the corp holds the type for
// sale or is building it (optional): such a type's reads are refreshed after
// ACTIVE_READ_MS (an hour) instead of the sight window }.

const { SIGHT_MS } = require("./marketSight");

const BOARD_MAX_CALLS = 100;
// A type the corp holds for sale or is building is read again after an hour (V-6).
const ACTIVE_READ_MS = 60 * 60 * 1000;

const toId = (value) => Math.trunc(Number(value)) || 0;

function createPriceBoard(deps = {}) {
  const { realMarket, sight } = deps;
  if (!realMarket || typeof realMarket.regionBids !== "function") throw new TypeError("createPriceBoard requires realMarket.regionBids");
  if (!sight || typeof sight.seenRegions !== "function") throw new TypeError("createPriceBoard requires sight");
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const maxCalls = toId(deps.maxCalls) > 0 ? toId(deps.maxCalls) : BOARD_MAX_CALLS;
  const pressure = deps.pressure && typeof deps.pressure.current === "function" ? deps.pressure : null;
  // `${regionID}:${typeID}` -> { atMs, best: { price, quantity, stationID } | null }
  const reads = new Map();
  const running = new Map(); // corpID -> Promise

  const key = (regionID, typeID) => `${regionID}:${typeID}`;
  function fresh(regionID, typeID) {
    const read = reads.get(key(regionID, typeID));
    return read && now() - read.atMs < SIGHT_MS ? read : null;
  }

  // V-6: a read's best bid as the corp's own sales since have moved it.
  function moved(regionID, type, read) {
    if (!pressure) return read.best.price;
    try {
      const price = Number(pressure.current({ typeID: type, stationID: read.best.stationID, regionID }, read.best.price));
      return price > 0 && price < read.best.price ? price : read.best.price;
    } catch (_) {
      return read.best.price;
    }
  }

  function best(corporationID, typeID) {
    const type = toId(typeID);
    const out = [];
    for (const regionID of sight.seenRegions(corporationID)) {
      const read = fresh(regionID, type);
      if (read && read.best) {
        // seenPrice: the bid as read (its anchor is the one observed then).
        out.push({ regionID, ...read.best, price: moved(regionID, type, read), atMs: read.atMs, ...(pressure ? { seenPrice: read.best.price } : {}) });
      }
    }
    return out.sort((a, b) => b.price - a.price || a.regionID - b.regionID);
  }

  // V-6: a type the corp deals in is read again after ACTIVE_READ_MS.
  function dealing(corpID, type) {
    if (typeof deps.isActive !== "function") return false;
    try {
      return Boolean(deps.isActive(corpID, type));
    } catch (_) {
      return false;
    }
  }

  // The seen regions read for the type (within the sight window).
  function readIn(corporationID, typeID) {
    const type = toId(typeID);
    return sight.seenRegions(corporationID).filter((regionID) => Boolean(fresh(regionID, type)));
  }

  function checked(corporationID, typeID) {
    const regions = sight.seenRegions(corporationID);
    const type = toId(typeID);
    return regions.length > 0 && regions.every((regionID) => Boolean(fresh(regionID, type)));
  }

  // { calls, down }: down when a call got no answer (the daemon is down).
  async function run(corpID, typeIDs, budget) {
    let calls = 0;
    // Reads past the sight window are never used again.
    for (const [readKey, read] of reads) if (now() - read.atMs >= SIGHT_MS) reads.delete(readKey);
    for (const raw of new Set(typeIDs || [])) {
      const type = toId(raw);
      if (type <= 0) continue;
      const hourly = dealing(corpID, type);
      // Read at the time of the call: the seen set may have moved.
      for (const regionID of sight.seenRegions(corpID)) {
        const read = fresh(regionID, type);
        if (read && !(hourly && now() - read.atMs >= ACTIVE_READ_MS)) continue;
        if (calls >= budget) return { calls, down: false };
        calls += 1;
        let bids = null;
        try {
          bids = await realMarket.regionBids(type, regionID);
        } catch (error) {
          if (log) log.warn(`[board] region ${regionID} type ${type} unreadable: ${error.message}`);
        }
        // No answer: the daemon is down or failing; stop here rather than
        // spend the rest of the calls on it. Tried again next pass.
        if (!Array.isArray(bids)) return { calls, down: true };
        const top = bids[0];
        reads.set(key(regionID, type), {
          atMs: now(),
          best: top ? { price: Number(top.price), quantity: toId(top.quantity), stationID: toId(top.stationID), solarSystemID: toId(top.solarSystemID) } : null,
        });
        // The anchor behind it, from the corp's own pressure at the time it is seen.
        if (top && pressure) {
          try {
            pressure.observe({ typeID: type, stationID: toId(top.stationID), regionID }, Number(top.price));
          } catch (_) {
            // the board works without it
          }
        }
      }
    }
    return { calls, down: false };
  }

  // corpID -> Set of typeIDs asked for while a refresh ran: read after it.
  const queued = new Map();
  // The refresh is marked done in the same step that finds nothing more
  // queued, so a type queued after that check is never lost: the next call
  // starts a new refresh for it.
  async function drain(corpID, typeIDs, self) {
    await null; // running holds this refresh before anything is read
    let calls = 0;
    try {
      let types = typeIDs;
      while (types && calls < maxCalls) {
        const made = await run(corpID, types, maxCalls - calls);
        calls += made.calls;
        if (made.down) break;
        const next = queued.get(corpID);
        queued.delete(corpID);
        types = next && next.size ? [...next] : null;
      }
    } finally {
      if (running.get(corpID) === self.promise) running.delete(corpID);
      queued.delete(corpID);
    }
    return calls;
  }

  function refresh(corporationID, typeIDs) {
    const corpID = toId(corporationID);
    if (!corpID) return Promise.resolve(0);
    if (running.has(corpID)) {
      const more = queued.get(corpID) || new Set();
      for (const typeID of typeIDs || []) if (toId(typeID) > 0) more.add(toId(typeID));
      if (more.size) queued.set(corpID, more);
      return running.get(corpID);
    }
    const self = {};
    self.promise = drain(corpID, typeIDs, self);
    running.set(corpID, self.promise);
    return self.promise;
  }

  function forget(regionID, typeID) {
    reads.delete(key(toId(regionID), toId(typeID)));
  }

  return Object.freeze({ best, checked, forget, readIn, refresh });
}

module.exports = { ACTIVE_READ_MS, BOARD_MAX_CALLS, createPriceBoard };
