"use strict";

// b25 L1 (market later phase A): imports by real haulers after a lasting shortage.
// Design: internal-docs/reviewers/market/DESIGN-b25-L1-hauler-imports-20261115.md (#255 D09, D10, D15).
//
// Station trading already buys sell orders away from a short station and carries them home with an idle
// faction hauler (livingStationCollection + the exchange's purchase saga: escrow, refund once, loss once,
// arrival credit once). This module adds only the rules for buying in ANOTHER region:
//   - WHEN: the faction:station:type shortage has lasted 24 hours of world ONLINE time (D09);
//   - FROM WHERE: the faction's own high-sec territory within 12 jumps (the collection route rule), nearest
//     region first, at most 2 remote regions per target;
//   - HOW MUCH HAULING: open import collections per faction <= 20% of its cargo haulers, and <= 4 world-wide (D15).
// It moves no money and no goods itself. Behind livingEconomyMarketImportsEnabled (default off): with the switch
// off the stage never creates this object, so nothing here runs and no state is written.

const { readTestOnlyEnv, integerIn } = require("../testOnlyEnv");
const engine = require("../../modApi");

const HOUR_MS = 3_600_000;
const SHORTAGE_ONLINE_MS = 24 * HOUR_MS;
// The collection route rule: public high-sec route of at most 12 jumps (livingStationCollection.publicRouteAllowed).
const MAX_JUMPS = 12;
const REMOTE_REGIONS_PER_TARGET = 2;
// Delivered price = ask x (1 + 1% per jump): a far import must beat the price limit by more than a near one.
const FREIGHT_PER_JUMP = 0.01;
const HAULER_SHARE = 0.2;
// Half of the 8 collection slots (livingStationCollection.reserve), so in-region collections keep room.
const WORLD_IMPORT_JOBS = 4;
// Shortage clocks kept; entries not seen for this much online time are dropped (at most PRUNE_BATCH a run).
// #536: the table is shared fairly between regions. A big world has far more short targets than rows
// (a 37-region world with 40 stations and 40 goods a region: 59,200 targets), and the first 512 to be seen
// used to keep their rows for good, so most regions never got a clock and nothing there could become
// lasting. Each region may hold MAX_SHORTAGES / regions rows (4-64; no quota when the caller does not say how many);
// a row that has been lasting for a further lasting period without being imported is recycled for a new
// shortage of its own region, oldest first, so rows turn over instead of being held by shortages that no
// import can serve.
const MAX_SHORTAGES = 768;
const REGION_QUOTA_MIN = 4;
const REGION_QUOTA_MAX = 64;
const SHORTAGE_FORGET_ONLINE_MS = 72 * HOUR_MS;
const PRUNE_BATCH = 32;
// b29 (servable clocks, stage option `servableClocks`): a lasting row whose import area offered nothing usable on this
// many visits is recycled at once (not only after 2x lasting); saved rows without the reach mark are checked
// REACH_CHECK_BATCH per run (a b28 table, whose first rows were kept for good, is cleaned in a few runs).
const NO_OFFER_RECYCLE = 3;
const REACH_CHECK_BATCH = 64;
// R8 must 2: the servable answer per faction:system(:lowsec), its own cache, never cleared (static map data; bounded:
// past the cap a new answer is computed and not kept, so a big world never churns the reach cache with BFS).
const SERVABLE_CACHE_MAX = 4096;
// R8 code must 2: one answer map per injected reach function, so a port's reach and a test's never share answers.
const servableCaches = new WeakMap();
// Territory reach is static map data: cached per faction:system, cleared when full.
const REACH_CACHE_MAX = 256;
const OPEN_IMPORT = new Set(["purchasing", "awaiting_collection"]);
const TEST_ENV = "EVEJS_LIVING_ECONOMY_IMPORT_SHORTAGE_TEST_MINUTES";

// TEST ONLY: a staged world run cannot wait 24 online hours. N minutes (1-1440) replace the 24 h, honoured only in a
// source checkout (shared gate _secondary/testOnlyEnv.js); read once per process.
let decided = null;
function shortageMs({ env = process.env, root, exists, warn } = {}) {
  if (decided === null) {
    decided = readTestOnlyEnv(TEST_ENV, { parse: integerIn(1, 1440), describe: "a whole number of minutes 1-1440",
      env, root, exists, warn }) || 0;
  }
  return decided ? decided * 60_000 : SHORTAGE_ONLINE_MS;
}

// Reach answers per injected reach function (R8: a port's or a test's reach never shares answers with another's).
const reachCaches = new WeakMap();
// systems: Map<systemID, jumps> of the faction's own high-sec territory within MAX_JUMPS of `systemID`.
// b26 Card 1 (escorted routes on): own high-sec PLUS low-sec, never null-sec (the escorted collection route rule).
function defaultReach(factionID, systemID, lowsec = false) {
  const world = engine.worldData;
  const authority = engine.livingEmpireTerritory.forWorld(world);
  if (!authority.permits(factionID, systemID)) return new Map();
  const escorted = lowsec ? require("../marketEscortedRoutes") : null;
  const found = engine.territoryReach.reach(authority.graph, [Number(systemID)],
    id => authority.permits(factionID, id) || Boolean(escorted?.lowsecSystem(world, id)), MAX_JUMPS);
  return new Map([...found].map(([id, row]) => [Number(id), row.jumps]));
}
function defaultRegionOf(systemID) {
  return Number(engine.worldData.getSolarSystemByID(Number(systemID))?.regionID) || 0;
}
function defaultStationSystem(stationID) {
  return Number(engine.worldData.getStationByID(Number(stationID))?.solarSystemID) || 0;
}

function isCargoHauler(flight, actors) {
  return flight?.family === "hauler" && Array.isArray(flight.actorIDs) && actors?.[flight.actorIDs[0]]?.role === "hauler";
}

function createMarketImports({ state, onlineMs, rows = [], livingState = {}, getFactionID, lowsec = false,
  reach = defaultReach, regionOf = defaultRegionOf, stationSystemOf = defaultStationSystem, lastingMs = shortageMs(),
  regionCount = 0, servableClocks = false }) {
  const markets = state.factionMarkets ||= {};
  const clocks = markets.importShortages ||= {};
  const online = Math.max(0, Number(onlineMs) || 0);

  // #536: rows per region. Counted once per run, on the first new shortage (one pass over at most MAX_SHORTAGES
  // keys, two map reads each); the region of a row is read from its key (faction:station:type), so a row written
  // before this change counts too and the row's shape is unchanged.
  const quota = regionCount > 1
    ? Math.max(REGION_QUOTA_MIN, Math.min(REGION_QUOTA_MAX, Math.floor(MAX_SHORTAGES / regionCount))) : Infinity;
  const regionOfKey = key => regionOf(stationSystemOf(Number(String(key).split(":")[1]))) || 0;
  let index = null;
  function ensureIndex() {
    if (index) return index;
    index = { total: 0, regions: new Map(), noRecycle: new Set() };
    for (const key in clocks) {
      index.total++;
      const region = regionOfKey(key);
      index.regions.set(region, (index.regions.get(region) || 0) + 1);
    }
    return index;
  }
  // The oldest row of this region that has been lasting for a further lasting period (so it has had its chance
  // at an import). One scan of the table per recycled row (at most the 16 reviewed targets of a run); a region
  // with nothing to recycle is scanned once per run, then skipped.
  function recyclable(region) {
    const counts = ensureIndex();
    if (counts.noRecycle.has(region)) return null;
    let found = null, foundSince = Infinity, served = null, servedSince = Infinity;
    for (const key in clocks) {
      const since = Number(clocks[key]?.since);
      if (!(since <= online)) continue;
      // b29: a row no import offer served on NO_OFFER_RECYCLE lasting visits goes first, whatever its age.
      const unserved = servableClocks && Number(clocks[key]?.noOffer) >= NO_OFFER_RECYCLE;
      if (!unserved && (online - since < 2 * lastingMs || since >= foundSince)) continue;
      if (unserved && since >= servedSince) continue;
      if (regionOfKey(key) !== region) continue;
      if (unserved) { served = key; servedSince = since; } else { found = key; foundSince = since; }
    }
    if (served !== null) return served;
    if (found === null) counts.noRecycle.add(region);
    return found;
  }
  // b29: can any import ever serve this key? Its station's import area (own territory reach, the import rule) must
  // touch another region. Static map data, cached in candidates().
  function reachable(key) {
    const [factionID, stationID] = String(key).split(":").map(Number);
    const systemID = stationSystemOf(stationID);
    if (!systemID) return true;   // cannot be judged (no station system): never refuse or drop on it
    const id = `${factionID}:${systemID}${lowsec ? ":lowsec" : ""}`;
    let servableCache = servableCaches.get(reach);
    if (!servableCache) servableCaches.set(reach, servableCache = new Map());
    if (servableCache.has(id)) return servableCache.get(id);
    // The same reach the import uses (lowsec option included), so a row low-sec reach could serve is never dropped.
    const answer = candidates(factionID, systemID, regionOf(systemID)).regions.length > 0;
    if (servableCache.size < SERVABLE_CACHE_MAX) servableCache.set(id, answer);
    return answer;
  }
  // Removes a row and keeps the #536 region index right when it is built (the same bookkeeping noteTarget uses).
  function dropRow(key) {
    if (!Object.hasOwn(clocks, key)) return;
    if (index) {
      const region = regionOfKey(key);
      index.total--; index.regions.set(region, (index.regions.get(region) || 1) - 1);
    }
    delete clocks[key];
  }
  // Would admit() give this key a row? Same rules, no change (recyclable only notes an empty region for this run).
  function canAdmit(key) {
    const counts = ensureIndex(), region = regionOfKey(key);
    return ((counts.regions.get(region) || 0) < quota && counts.total < MAX_SHORTAGES) || recyclable(region) !== null;
  }
  // b29 migration: rows saved before the reach mark (b28 tables) are checked a batch per run; an unreachable row goes.
  // The rows saved before the first servable run are listed once (<= MAX_SHORTAGES keys) and checked a batch per
  // run; rows made since were checked at admission. Row shape unchanged.
  if (servableClocks && !markets.importShortagesReachChecked &&
      (markets.importShortagesReachPending || Object.keys(clocks).length)) {   // an empty table writes nothing
    const pending = markets.importShortagesReachPending ||= Object.keys(clocks);
    for (const key of pending.splice(0, REACH_CHECK_BATCH)) if (Object.hasOwn(clocks, key) && !reachable(key)) dropRow(key);
    if (!pending.length) { delete markets.importShortagesReachPending; markets.importShortagesReachChecked = 1; }
  }
  // May a new shortage of this key's region take a row? A free row if the region is under its quota and the table
  // is not full; otherwise it takes over the row of a long-lasting shortage of its own region.
  function admit(key) {
    const counts = ensureIndex(), region = regionOfKey(key);
    const held = counts.regions.get(region) || 0;
    if (held < quota && counts.total < MAX_SHORTAGES) {
      counts.regions.set(region, held + 1); counts.total++;
      return true;
    }
    const victim = recyclable(region);
    if (victim === null) return false;
    delete clocks[victim];
    return true;
  }

  // The shortage clock. Called for every reviewed empire target; `short` = still needed after open bids.
  function noteTarget(key, short) {
    if (!short) {
      if (index && Object.hasOwn(clocks, key)) {
        const region = regionOfKey(key);
        index.total--; index.regions.set(region, (index.regions.get(region) || 1) - 1);
      }
      delete clocks[key];
      return { lasting: false, ageMs: 0 };
    }
    let row = clocks[key];
    if (!row || !(Number(row.since) <= online)) {
      // b29: no row for a shortage no import can reach (counted by the stage as importNoReach).
      // R8 must 2: only when a row would really be created (a full region answers full without any reach lookup).
      if (!row && servableClocks) {
        if (!canAdmit(key)) return { lasting: false, ageMs: 0, full: true };
        if (!reachable(key)) return { lasting: false, ageMs: 0, noReach: true };
      }
      if (!row && !admit(key)) return { lasting: false, ageMs: 0, full: true };
      row = clocks[key] = { since: online, seen: online };
    }
    row.seen = online;
    const ageMs = online - row.since;
    return { lasting: ageMs >= lastingMs, ageMs };
  }

  // Remote regions nearest first, from the faction's own territory around the short station.
  function candidates(factionID, systemID, homeRegionID) {
    const id = `${factionID}:${systemID}${lowsec ? ":lowsec" : ""}`;
    let reachCache = reachCaches.get(reach);
    if (!reachCache) reachCaches.set(reach, reachCache = new Map());
    let entry = reachCache.get(id);
    if (!entry) {
      const systems = lowsec ? reach(factionID, systemID, true) : reach(factionID, systemID);
      const regions = new Map();
      for (const [system, jumps] of systems) {
        const regionID = regionOf(system);
        if (!regionID || regionID === Number(homeRegionID)) continue;
        if (!regions.has(regionID) || jumps < regions.get(regionID)) regions.set(regionID, jumps);
      }
      entry = { systems, regions: [...regions].sort((a, b) => a[1] - b[1] || a[0] - b[0])
        .slice(0, REMOTE_REGIONS_PER_TARGET).map(([regionID, jumps]) => ({ regionID, jumps })) };
      if (reachCache.size >= REACH_CACHE_MAX) reachCache.clear();
      reachCache.set(id, entry);
    }
    return entry;
  }
  // Jumps to an offer's station, or null when it is outside the reachable territory.
  function jumpsTo(entry, offer) {
    const system = Number(offer.solar_system_id) || stationSystemOf(offer.station_id);
    const jumps = entry.systems.get(system);
    return Number.isInteger(jumps) ? jumps : null;
  }
  const deliveredPrice = (price, jumps) => Number(price) * (1 + FREIGHT_PER_JUMP * jumps);

  // Open import collections, from the rows the review already holds; haulers from one flights pass, both lazily.
  let open = null, haulers = null;
  function shareAllows(factionID) {
    if (!open) {
      open = { world: 0, byFaction: new Map() };
      for (const row of rows) {
        if (row?.kind !== "buy" || !row.marketImport || !OPEN_IMPORT.has(row.status)) continue;
        const faction = getFactionID(row.corporationID);
        open.world++;
        open.byFaction.set(faction, (open.byFaction.get(faction) || 0) + 1);
      }
    }
    if (open.world >= WORLD_IMPORT_JOBS) return false;
    if (!haulers) {
      haulers = new Map();
      for (const flight of Object.values(livingState.flights || {})) {
        if (!isCargoHauler(flight, livingState.actors)) continue;
        const faction = getFactionID(flight.homeCorporationID);
        if (faction) haulers.set(faction, (haulers.get(faction) || 0) + 1);
      }
    }
    return (open.byFaction.get(factionID) || 0) + 1 <= Math.floor(HAULER_SHARE * (haulers.get(factionID) || 0));
  }
  function noteImport(factionID) {
    if (!open) return;
    open.world++;
    open.byFaction.set(factionID, (open.byFaction.get(factionID) || 0) + 1);
  }

  // Bounded: drop clocks not seen for 72 online hours (or from a clock that went backwards), at most 32 a run.
  function prune() {
    let removed = 0;
    for (const key in clocks) {
      if (removed >= PRUNE_BATCH) break;
      const seen = Number(clocks[key]?.seen);
      if (!(seen <= online) || online - seen > SHORTAGE_FORGET_ONLINE_MS) { delete clocks[key]; removed++; }
    }
    if (removed) index = null;
    return removed;
  }

  // b27 phase A priority: read-only - is this key's shortage lasting now? (no clock is created or changed)
  function lasting(key) {
    const row = clocks[key];
    return Boolean(row) && Number(row.since) <= online && online - Number(row.since) >= lastingMs;
  }

  // b29: a lasting row's visit found a usable import offer (or not): consecutive misses count toward fast recycling.
  // R8 code must 1: `allRead` = every import region of this visit was really read (the stage's 16-book cap can leave
  // one unread); a visit that saw no offer but did not read them all is no evidence and counts nothing.
  function noteRemoteOffer(key, found, allRead = true) {
    const row = clocks[key];
    if (!row || !servableClocks || (!found && !allRead)) return;
    if (found) delete row.noOffer; else row.noOffer = Math.min(1000, (Number(row.noOffer) || 0) + 1);
  }
  return { noteTarget, noteRemoteOffer, candidates, jumpsTo, deliveredPrice, shareAllows, noteImport, prune, lastingMs, lasting };
}

// b27 phase A priority (coordinator d35ec710, after the b26 4 h run): station trading reviews 16 targets of one region
// per pass in a round-robin, so a lasting shortage came up only every ceil(targets/16) visits. This picks the window:
// up to PRIORITY_PER_PASS lasting targets first (their own rotating cursor), then the normal round-robin window,
// without repeating a target. One pass over the already-built target list with one map read each; no new index.
// With no lasting target it returns exactly the old window and cursor.
const PRIORITY_PER_PASS = 4;
// Books (GetOrders reads) per pass kept for remote import regions: home reads stop at REVIEW_BOOKS - this.
const REMOTE_BOOKS = 2;
function reviewWindow({ targets, start = 0, size = 16, isLasting = () => false, priorityStart = 0,
  priorityMax = PRIORITY_PER_PASS }) {
  const n = targets.length;
  const lastingIndexes = [];
  for (let i = 0; i < n; i++) if (isLasting(targets[i])) lastingIndexes.push(i);
  const picked = new Set(), first = [];
  const firstMax = Math.min(priorityMax, size);
  for (let k = 0; k < lastingIndexes.length && first.length < firstMax; k++) {
    const i = lastingIndexes[(priorityStart + k) % lastingIndexes.length];
    picked.add(i);
    first.push(targets[i]);
  }
  const rest = [];
  let taken = 0;
  for (let k = 0; k < n && first.length + rest.length < size; k++) {
    const i = (start + k) % n;
    taken = k + 1;
    if (!picked.has(i)) rest.push(targets[i]);
  }
  return { review: first.concat(rest), nextStart: n ? (start + taken) % n : 0,
    nextPriority: lastingIndexes.length ? (priorityStart + first.length) % lastingIndexes.length : 0,
    lastingCount: lastingIndexes.length };
}

module.exports = { createMarketImports, reviewWindow, PRIORITY_PER_PASS, REMOTE_BOOKS, shortageMs, isCargoHauler, OPEN_IMPORT, SHORTAGE_ONLINE_MS, MAX_JUMPS, REMOTE_REGIONS_PER_TARGET,
  FREIGHT_PER_JUMP, HAULER_SHARE, WORLD_IMPORT_JOBS, MAX_SHORTAGES, REGION_QUOTA_MIN, REGION_QUOTA_MAX, SHORTAGE_FORGET_ONLINE_MS, PRUNE_BATCH, TEST_ENV,
  // Tests only.
  resetForTests: () => { decided = null; reachCaches.delete(defaultReach); } };
