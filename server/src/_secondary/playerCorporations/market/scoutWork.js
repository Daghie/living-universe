"use strict";

// Scout trips (regional sales, S-3). The corp reads a region's buy orders
// only while it has seen the region (lib/market/marketSight: 24 hours after a
// member was there). When surplus does not sell in any region it sees, a
// member flies to the closest station of the nearest region it does not see,
// and the price board (lib/market/priceBoard) reads that region's bids for the
// unsold types on arrival.
//
// Producer "scout" (one open order per corp at most, `scout:<regionID>`,
// type "scout", priority low): published when
//   - the corp has goods it cannot sell at a profit in any region it sees
//     (deps.unsold(corpID) -> [{ typeID, quantity, minPrice, unitCost? }]:
//     trade-division goods no seen region bids for, or only under the line a
//     buyer must reach (minPrice), pressured out by the corp's own selling
//     (marginal net under unit cost in every seen region), and buildable
//     products squeezed the same way, quantity being the next batch), and
//   - selling that next batch into a fresh, unpressured curve in the
//     region to be scouted is worth at least SCOUT_MIN_VALUE (corp selling
//     v2, V-10): per line, the curve's revenue at the type's anchor estimate
//     (deps.anchorOf(corpID, typeID) -> ISK | null: the seen regions'
//     anchors, never the catalog price) at no pressure, less tax
//     (deps.taxRate(corpID)), less the haul there and back
//     (deps.haulFor(corpID, typeID, jumps) -> ISK per unit | null) and less
//     what the units cost (unitCost). A type with no anchor, or no known
//     haul, is worth nothing: a type nobody trades would send scouts out
//     for ever.
//   - a region is neither seen nor cooling down (below), and its closest
//     station is at most SCOUT_MAX_JUMPS stargate jumps from the HQ (shortest
//     path, whatever the security).
// The region whose closest station is fewest jumps from the HQ wins (ties: the
// lower regionID); the order's stop is that station. The HQ's own region is
// never scouted: members based there see it. While a scout trip is under way
// nothing new is published (no swarm).
//
// The regions near the HQ come from one breadth-first walk of the stargates
// (deps.systemsWithin, limited to SCOUT_MAX_JUMPS), cached per HQ system: the
// map never changes.
//
// Consumer "scout" (every member's own work, any career, kind "travel"):
// explorers first (others pay SCOUT_NOT_EXPLORER_COST, more than any trip's
// jumps), then the member whose base is fewest jumps from the stop. A work
// trip (lib/members/workTrips) there and home. Landing marks the region seen
// (workTrips' onArrive, and the action again); the action saves the region as
// scouted and starts a price board refresh for the order's unsold types at
// once, not awaited (the pass does not wait on up to BOARD_MAX_CALLS daemon
// calls), so the surplus card and the next pass see the new region.
//
// Cooldown: each pass judges the scouted regions whose bids the board has
// read for every one of their types (refreshed again each pass until then):
// a region whose bids reaching the types' minPrice would not make one sale
// run (what they take of the unsold units, each at its net as a run would
// see it: the bid less the pilot's sales tax and the haul there and back,
// deps.unitNet, is under SALE_RUN_MIN_GAIN; the unsold lines sell nothing at
// home, so a run's gain over home is all of it) is not scouted again for SCOUT_COOLDOWN_MS
// (7 days); one that would is let go. A thin bid that buys a handful of
// units no run would carry is not worth a scout every day. A region the board
// could not read within the sight window (the daemon down) is let go, never
// cooled. /scoutCooldown/<corpID> = { [regionID]: { atMs } (cooling) |
// { scoutedAtMs, wants: { [typeID]: minPrice }, units: { [typeID]: quantity },
// jumps, costs: { [typeID]: unitCost } } (to judge) }; restart-safe. A record
// saved without units counts each bid's whole volume; one without jumps takes
// the region's from the HQ now. A unit's worth is its net less what it cost
// (costs, LU), never under 0, so a region bidding over minPrice but under the
// goods' cost is no reason to let it go; a record without costs counts none.
//
// The op scout slot (kept for wormholes) is not used.

const SCOUT_PRODUCER = "scout";
const SCOUT_TYPE = "scout";
const SCOUT_MIN_VALUE = 20_000_000;
const SCOUT_MAX_JUMPS = 20;
// The sales tax of a pilot without Accounting, when the corp's trader's is not known.
const SCOUT_DEFAULT_TAX = 0.08;
const SCOUT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
// More than any number of jumps a trip can take: an explorer always goes first.
const SCOUT_NOT_EXPLORER_COST = 1000;
const PLANNING_TABLE = "playerCorpPlanning";

const { SIGHT_MS } = require("./marketSight");
const { SALE_RUN_MIN_GAIN } = require("./saleRuns");
const { SALE_TAX_RATE } = require("./saleRoute");
const model = require("./pressureModel");

const toId = (value) => Math.trunc(Number(value)) || 0;
const toPositive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

// 45,000,000 -> "45M ISK"; 1,250,000,000 -> "1.3B ISK".
function iskWords(value) {
  const isk = Math.max(0, Number(value) || 0);
  // Thresholds on the rounded value: 999,600,000 is "1B ISK", not "1,000M ISK".
  if (Math.round(isk / 1e8) >= 10) return `${(Math.round(isk / 1e8) / 10).toLocaleString("en-US")}B ISK`;
  if (Math.round(isk / 1e6) >= 1) return `${Math.round(isk / 1e6).toLocaleString("en-US")}M ISK`;
  return `${Math.round(isk).toLocaleString("en-US")} ISK`;
}

const isExplorer = (member) => Boolean(member) && (member.career === "explorer" ||
  (Array.isArray(member.roles) && member.roles.includes("explorer")));

function createScoutWork(deps = {}) {
  const { sight, unsold, hqStationOf, regionOf, systemOf, systemsWithin, stationsInSystem } = deps;
  if (!sight || typeof sight.isSeen !== "function" || typeof sight.see !== "function") throw new TypeError("createScoutWork requires sight");
  for (const [name, value] of Object.entries({ unsold, hqStationOf, regionOf, systemOf, systemsWithin, stationsInSystem })) {
    if (typeof value !== "function") throw new TypeError(`createScoutWork requires ${name}`);
  }
  // The anchor of a type: by default the best bid the board has seen (without a
  // pressure book a bid is the anchor); null: none.
  const anchorOf = typeof deps.anchorOf === "function" ? deps.anchorOf : (corpID, typeID) => {
    try {
      const top = board && typeof board.best === "function" ? (board.best(corpID, typeID) || [])[0] : null;
      return top && Number(top.price) > 0 ? Number(top.price) : null;
    } catch (_) {
      return null;
    }
  };
  const taxRateOf = typeof deps.taxRate === "function" ? deps.taxRate : () => SCOUT_DEFAULT_TAX;
  const haulFor = typeof deps.haulFor === "function" ? deps.haulFor : () => 0;
  const board = deps.board && typeof deps.board.refresh === "function" ? deps.board : null;
  const workTrips = deps.workTrips && typeof deps.workTrips.start === "function" ? deps.workTrips : null;
  const jumpsBetween = typeof deps.jumpsBetween === "function" ? deps.jumpsBetween : () => null;
  const baseStationOf = typeof deps.baseStationOf === "function" ? deps.baseStationOf : null;
  const repo = deps.repo || null;
  const table = deps.table || PLANNING_TABLE;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const minValue = toPositive(deps.minValue, SCOUT_MIN_VALUE);
  const maxJumps = Math.trunc(toPositive(deps.maxJumps, SCOUT_MAX_JUMPS));
  const cooldownMs = toPositive(deps.cooldownMs, SCOUT_COOLDOWN_MS);
  // What a scouted region's bids must be worth to be let go: one sale run.
  const runMinimum = toPositive(deps.runMinimum, SALE_RUN_MIN_GAIN);
  // unitNet(corpID, typeID, price, jumps) -> ISK a unit nets on a run there:
  // the bid less the pilot's sales tax and the haul (lib/market/saleRoute
  // unitNet); null or no dep: the bid less the default tax, no haul.
  const unitNetOf = (corpID, typeID, price, jumps) => {
    if (typeof deps.unitNet === "function") {
      try {
        const net = deps.unitNet(corpID, typeID, price, jumps);
        if (net !== null && net !== undefined && Number.isFinite(Number(net))) return Number(net);
      } catch (_) {
        // the default below
      }
    }
    return Number(price) * (1 - SALE_TAX_RATE);
  };
  // The jumps from the HQ to a region's closest station (0 when unknown).
  const jumpsTo = (corpID, regionID) => {
    const hq = safeId(hqStationOf, corpID);
    const entry = hq ? regionsNear(hq).find((near) => near.regionID === regionID) : null;
    return entry ? Number(entry.jumps) || 0 : 0;
  };
  const regionName = typeof deps.regionName === "function" ? (regionID, stationID) => {
    try {
      return String(deps.regionName(regionID, stationID) || `region ${regionID}`);
    } catch (_) {
      return `region ${regionID}`;
    }
  } : (regionID) => `region ${regionID}`;
  const memory = new Map(); // without a repo (tests)

  const warn = (message) => {
    if (log) log.warn(`[scout] ${message}`);
  };
  const info = (message) => {
    if (log && typeof log.info === "function") log.info(`[scout] ${message}`);
  };
  const safeId = (fn, value) => {
    try {
      return toId(fn(value));
    } catch (_) {
      return 0;
    }
  };

  // ---- the regions near the HQ ----

  // hqSystemID -> [{ regionID, stationID, jumps }], nearest first.
  const nearCache = new Map();
  function regionsNear(hqStationID) {
    const hqSystem = safeId(systemOf, hqStationID);
    if (!hqSystem) return [];
    if (nearCache.has(hqSystem)) return nearCache.get(hqSystem);
    let ring = [];
    try {
      ring = (systemsWithin(hqSystem, maxJumps) || [])
        .map((entry) => ({ systemID: toId(entry && entry.systemID), jumps: Number(entry && entry.jumps) }))
        .filter((entry) => entry.systemID && entry.systemID !== hqSystem && Number.isFinite(entry.jumps) && entry.jumps <= maxJumps);
    } catch (error) {
      warn(`systems near ${hqSystem} unreadable: ${error.message}`);
      return [];
    }
    ring.sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID);
    const hqRegion = safeId(regionOf, hqStationID);
    const found = new Map(); // regionID -> { regionID, stationID, jumps }
    for (const entry of ring) {
      let stations = [];
      try {
        stations = (stationsInSystem(entry.systemID) || [])
          .map((station) => toId(station && typeof station === "object" ? station.stationID : station)).filter((id) => id > 0)
          .sort((a, b) => a - b);
      } catch (_) {
        stations = [];
      }
      for (const stationID of stations) {
        const regionID = safeId(regionOf, stationID);
        if (!regionID || regionID === hqRegion || found.has(regionID)) continue;
        found.set(regionID, { regionID, stationID, jumps: entry.jumps });
      }
    }
    const list = [...found.values()].sort((a, b) => a.jumps - b.jumps || a.regionID - b.regionID);
    // Nothing found (the map not loaded yet): asked again next time, not cached for good.
    if (!list.length) return list;
    // Kept for good: the map never changes, and there is one entry per HQ
    // system (at most the number of solar systems, each a short list).
    nearCache.set(hqSystem, list);
    return list;
  }

  // ---- cooldown ----

  const cooldownPath = (corpID) => `/scoutCooldown/${corpID}`;
  // The saved cooldowns, or null when the row cannot be read (never written
  // back then: a read error must not wipe the other regions' cooldowns).
  function cooldownsOf(corpID) {
    if (!repo) return { ...(memory.get(corpID) || {}) };
    try {
      const result = repo.read(table, cooldownPath(corpID));
      return result && result.success && result.data && typeof result.data === "object" ? { ...result.data } : {};
    } catch (error) {
      warn(`corp=${corpID} cooldowns unreadable: ${error.message}`);
      return null;
    }
  }

  function cooling(corpID, regionID, stored = cooldownsOf(corpID)) {
    const entry = stored ? stored[regionID] : null;
    return Boolean(entry) && Number(entry.atMs) > 0 && now() - Number(entry.atMs) < cooldownMs;
  }

  // Saves the record, cooldowns run out dropped.
  function save(corpID, stored) {
    for (const key of Object.keys(stored)) {
      const entry = stored[key];
      if (entry && entry.wants) continue;
      if (!cooling(corpID, key, stored)) delete stored[key];
    }
    const value = Object.keys(stored).length ? stored : null;
    if (!repo) {
      if (value) memory.set(corpID, value);
      else memory.delete(corpID);
      return;
    }
    try {
      if (value) repo.write(table, cooldownPath(corpID), value);
      else repo.remove(table, cooldownPath(corpID));
    } catch (error) {
      warn(`corp=${corpID} scout record not saved: ${error.message}`);
    }
  }

  // ---- the producer ----

  const travelRef = (orderID) => `travel:${orderID}`;
  const isScoutRef = (ref) => String(ref || "").startsWith(travelRef(`${SCOUT_TYPE}:`));

  function underWay(corpID) {
    if (!workTrips || typeof workTrips.active !== "function") return false;
    try {
      return (workTrips.active(corpID) || []).some((trip) => isScoutRef(trip.ref));
    } catch (_) {
      return false;
    }
  }

  // The lines and their worth if the next batch sold into a fresh region
  // `jumps` from the HQ: { lines, value }.
  function unsoldOf(corpID, jumps) {
    let lines = [];
    try {
      lines = (unsold(corpID) || []).filter((line) => toId(line && line.typeID) > 0 && Number(line.quantity) > 0);
    } catch (error) {
      warn(`corp=${corpID} unsold surplus unreadable: ${error.message}`);
      return { lines: [], value: 0 };
    }
    let value = 0;
    for (const line of lines) value += freshProfit(corpID, line, jumps);
    return { lines, value };
  }

  // What the line's batch would earn in a fresh, unpressured region: the
  // curve's net revenue at the anchor estimate, less the haul and the cost
  // (never under 0).
  function freshProfit(corpID, line, jumps) {
    const typeID = toId(line.typeID);
    const quantity = Number(line.quantity);
    try {
      const anchor = Number(anchorOf(corpID, typeID));
      if (!(anchor > 0)) return 0;
      const haul = haulFor(corpID, typeID, jumps);
      if (haul === null || haul === undefined || !Number.isFinite(Number(haul))) return 0;
      const rate = taxRateOf(corpID);
      const tax = rate === null || rate === undefined ? NaN : Number(rate);
      const net = model.revenue({ anchor, pressure: 0, quantity, tax: Number.isFinite(tax) ? tax : SCOUT_DEFAULT_TAX }).net;
      return Math.max(0, net - Math.max(0, Number(haul)) * quantity - Math.max(0, Number(line.unitCost) || 0) * quantity);
    } catch (_) {
      return 0;
    }
  }

  // The scouted regions judged once the board has read them (see the header).
  function judge(corpID) {
    const stored = cooldownsOf(corpID);
    if (!stored) return;
    let changed = false;
    const reading = new Set();
    for (const [key, entry] of Object.entries(stored)) {
      if (!entry || !entry.wants || typeof entry.wants !== "object") continue;
      const regionID = toId(key);
      const wants = Object.entries(entry.wants).map(([typeID, minPrice]) => [toId(typeID), Number(minPrice) || 0]).filter(([typeID]) => typeID > 0);
      const units = entry.units && typeof entry.units === "object" ? entry.units : {};
      const costs = entry.costs && typeof entry.costs === "object" ? entry.costs : {};
      const jumps = Number.isFinite(Number(entry.jumps)) && entry.jumps !== null && entry.jumps !== undefined ? Number(entry.jumps) : null;
      if (!board || !wants.length || !(now() - (Number(entry.scoutedAtMs) || 0) < SIGHT_MS)) {
        delete stored[key];
        changed = true;
        if (board && wants.length) info(`corp=${corpID} region ${regionID} scouted, but its bids were never read; let go`);
        continue;
      }
      let read = false;
      let buys = false;
      try {
        read = wants.every(([typeID]) => board.checked(corpID, typeID));
        // What the region's bids would take of the unsold units, at their
        // price net of tax: worth a sale run, or the region cools down.
        let worth = 0;
        if (read) {
          const haulJumps = jumps === null ? jumpsTo(corpID, regionID) : jumps;
          for (const [typeID, minPrice] of wants) {
            const bid = board.best(corpID, typeID).find((entry) => toId(entry.regionID) === regionID && Number(entry.price) >= minPrice);
            if (!bid) continue;
            const volume = toId(bid.quantity);
            const unsoldUnits = toId(units[typeID]);
            const net = Math.max(0, unitNetOf(corpID, typeID, Number(bid.price), haulJumps) - Math.max(0, Number(costs[typeID]) || 0));
            worth += (unsoldUnits ? Math.min(unsoldUnits, volume) : volume) * net;
          }
        }
        buys = read && worth >= runMinimum;
      } catch (error) {
        warn(`corp=${corpID} price board: ${error.message}`);
        read = false;
      }
      if (!read) {
        for (const [typeID] of wants) reading.add(typeID);
        continue;
      }
      changed = true;
      if (buys) {
        delete stored[key];
        info(`corp=${corpID} region ${regionID} scouted: it buys some of the unsold surplus`);
      } else {
        stored[key] = { atMs: now() };
        info(`corp=${corpID} region ${regionID} scouted: no bid for the unsold surplus worth a sale run; not scouted again for ${Math.round(cooldownMs / 86_400_000)} days`);
      }
    }
    if (changed) save(corpID, stored);
    if (reading.size) readBoard(corpID, [...reading]);
  }

  // The orders the producer wants open: [] or [one scout order].
  function orders(corporationID) {
    const corpID = toId(corporationID);
    if (!corpID) return [];
    judge(corpID);
    if (underWay(corpID)) return [];
    const hq = safeId(hqStationOf, corpID);
    if (!hq) return [];
    // The region first (cached): the goods are valued only when one is left to scout, by its haul.
    const stored = cooldownsOf(corpID);
    const target = regionsNear(hq).find((entry) => !sight.isSeen(corpID, entry.regionID) && !cooling(corpID, entry.regionID, stored));
    if (!target) return [];
    const { lines, value } = unsoldOf(corpID, target.jumps);
    if (!lines.length || value < minValue) return [];
    const name = regionName(target.regionID, target.stationID);
    return [{
      orderID: `${SCOUT_TYPE}:${target.regionID}`,
      type: SCOUT_TYPE,
      label: `Scout ${name}`,
      priority: "low",
      reason: `scout ${name} for buyers (${lines.length} unsold line${lines.length === 1 ? "" : "s"}, ${iskWords(value)})`,
      payload: {
        regionID: target.regionID, stationID: target.stationID, jumps: target.jumps,
        wants: Object.fromEntries(lines.map((line) => [toId(line.typeID), Math.max(0, Number(line.minPrice) || 0)])),
        units: Object.fromEntries(lines.map((line) => [toId(line.typeID), toId(line.quantity)])),
        ...(lines.some((line) => Number(line.unitCost) > 0)
          ? { costs: Object.fromEntries(lines.filter((line) => Number(line.unitCost) > 0).map((line) => [toId(line.typeID), Number(line.unitCost)])) } : {}),
      },
    }];
  }

  // ---- the consumer ----

  function baseOf(corpID, member) {
    let base = 0;
    if (baseStationOf) {
      try {
        base = toId(baseStationOf(corpID, member));
      } catch (_) {
        base = 0;
      }
    }
    return base || toId(member && member.homeStationID) || safeId(hqStationOf, corpID);
  }

  function fit(corporationID, order, member) {
    const corpID = toId(corporationID);
    const payload = (order && order.payload) || {};
    const stationID = toId(payload.stationID);
    if (!corpID || !stationID || !toId(member && member.memberID)) return null;
    if (!workTrips) return { blocked: "no work trips", closeness: 0 };
    const base = baseOf(corpID, member);
    if (base === stationID) return null; // based there: the region is seen already
    let jumps = null;
    try {
      jumps = base ? jumpsBetween(base, stationID) : null;
    } catch (_) {
      jumps = null;
    }
    if (jumps === null || !Number.isFinite(Number(jumps))) return { blocked: "no route to the region", closeness: 0 };
    return { cost: Number(jumps) + (isExplorer(member) ? 0 : SCOUT_NOT_EXPLORER_COST), data: { travel: stationID } };
  }

  const hold = (corporationID, order) => ({
    kind: "travel", ref: travelRef(order.orderID), label: `Work trip: ${order.label || order.orderID}`.slice(0, 120),
  });

  function start(corporationID, order, member) {
    const corpID = toId(corporationID);
    const payload = (order && order.payload) || {};
    const stationID = toId(payload.stationID);
    if (!corpID || !stationID || !toId(member && member.memberID)) return { success: false, errorMsg: "SCOUT_ORDER_INVALID" };
    if (!workTrips) return { success: false, errorMsg: "NO_WORK_TRIPS" };
    const started = workTrips.start(corpID, member, {
      toStationID: stationID,
      ref: travelRef(order.orderID),
      label: String(order.label || order.orderID),
      then: {
        action: SCOUT_TYPE,
        payload: {
          regionID: toId(payload.regionID),
          wants: payload.wants && typeof payload.wants === "object" ? payload.wants : {},
          ...(payload.units && typeof payload.units === "object" ? { units: payload.units } : {}),
          ...(payload.costs && typeof payload.costs === "object" ? { costs: payload.costs } : {}),
          ...(Number.isFinite(Number(payload.jumps)) && payload.jumps !== null && payload.jumps !== undefined ? { jumps: Number(payload.jumps) } : {}),
        },
      },
    });
    if (!started || !started.success) return { success: false, errorMsg: (started && started.errorMsg) || "WORK_TRIP_NOT_STARTED" };
    return { success: true, ref: started.ref };
  }

  function finished(corporationID, order) {
    if (!workTrips || typeof workTrips.has !== "function") return true;
    return !workTrips.has(toId(corporationID), toId(order && order.memberID), order && order.hold ? order.hold.ref : travelRef(order && order.orderID));
  }

  // A board refresh for the types, not awaited; every failure ends in a warning.
  function readBoard(corpID, typeIDs) {
    if (!board || !typeIDs.length) return;
    try {
      Promise.resolve(board.refresh(corpID, typeIDs)).catch((error) => warn(`corp=${corpID} price board: ${error.message}`));
    } catch (error) {
      warn(`corp=${corpID} price board: ${error.message}`);
    }
  }

  // On arrival (the work trip's action): the region is seen, saved as
  // scouted for the next passes to judge, and its bids for the unsold types
  // are asked for at once. Keyed by the region: a resumed action saves the
  // same record again.
  function arrive(corporationID, member, payload, { stationID } = {}) {
    const corpID = toId(corporationID);
    const regionID = toId(payload && payload.regionID) || safeId(regionOf, stationID);
    if (!corpID || !regionID) return { success: false, errorMsg: "SCOUT_REGION_UNKNOWN" };
    sight.see(corpID, regionID);
    const wants = {};
    for (const [typeID, minPrice] of Object.entries((payload && payload.wants) || {})) {
      if (toId(typeID) > 0) wants[toId(typeID)] = Math.max(0, Number(minPrice) || 0);
    }
    if (!board || !Object.keys(wants).length) return { success: true };
    const units = {};
    for (const [typeID, quantity] of Object.entries((payload && payload.units) || {})) {
      if (toId(typeID) > 0 && toId(quantity) > 0 && wants[toId(typeID)] !== undefined) units[toId(typeID)] = toId(quantity);
    }
    const costs = {};
    for (const [typeID, cost] of Object.entries((payload && payload.costs) || {})) {
      if (toId(typeID) > 0 && Number(cost) > 0 && wants[toId(typeID)] !== undefined) costs[toId(typeID)] = Number(cost);
    }
    const stored = cooldownsOf(corpID);
    if (stored) {
      const hasJumps = payload && payload.jumps !== null && payload.jumps !== undefined && Number.isFinite(Number(payload.jumps));
      stored[regionID] = {
        scoutedAtMs: now(), wants, ...(Object.keys(units).length ? { units } : {}), ...(hasJumps ? { jumps: Number(payload.jumps) } : {}),
        ...(Object.keys(costs).length ? { costs } : {}),
      };
      save(corpID, stored);
    }
    readBoard(corpID, Object.keys(wants).map(Number));
    info(`corp=${corpID} region ${regionID} scouted; reading its bids for ${Object.keys(wants).length} unsold type(s)`);
    return { success: true };
  }

  if (workTrips && typeof workTrips.handle === "function") workTrips.handle(SCOUT_TYPE, arrive);

  return Object.freeze({ arrive, cooling: (corpID, regionID) => cooling(toId(corpID), toId(regionID)), finished, fit, hold, orders, regionsNear, start });
}

// Registers the `scout` consumer (every member's own work, kind travel) and
// returns the producer for the corp pass ({ tick(corpID) } publishing scouts.orders).
function registerScoutWork(queue, scouts) {
  queue.consumer({
    type: SCOUT_TYPE,
    roles: [],
    kind: "travel",
    ownForAll: true,
    fit: (corporationID, order, member) => scouts.fit(corporationID, order, member),
    hold: (corporationID, order, member, data) => scouts.hold(corporationID, order, member, data),
    start: (corporationID, order, member, data) => scouts.start(corporationID, order, member, data),
    finished: (corporationID, order) => scouts.finished(corporationID, order),
  });
  return Object.freeze({
    tick: async (corporationID) => queue.publish(corporationID, SCOUT_PRODUCER, scouts.orders(corporationID)),
  });
}

module.exports = {
  SCOUT_COOLDOWN_MS, SCOUT_MAX_JUMPS, SCOUT_MIN_VALUE, SCOUT_NOT_EXPLORER_COST, SCOUT_PRODUCER, SCOUT_TYPE,
  createScoutWork, iskWords, registerScoutWork,
};
