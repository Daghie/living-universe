"use strict";

// b29 #593-B (owner Q-G2 = B, 20 Nov 2026): an empire faction short of a good for a long time may buy another
// empire's SURPLUS ask at that empire's base ("hub") and fetch it with its own hauler, flying through the seller's
// high-sec. Design: internal-docs/reviewers/market/DESIGN-b29-593-cross-faction-surplus-20261120.md (option E).
// Behind livingEconomyCrossFactionTradeEnabled (default off; needs station trading and the imports shortage clock).
//
// The mark is the collection job ID prefix, copied from the b26 escorted mark (marketEscortedRoutes.js): it rides on
// every route spec, dynamic route spec and detour (`collectionJobID`), so it survives restarts with no new plumbing.
// Only livingStationCollection.reserve() creates such an ID, and only while the switch is on:
//   station-collection:trade:<sellerFactionID>:<uuid>
// This module moves no money and no goods: escrow, refund once, loss once and arrival credit stay with the exchange
// and collection sagas; the seller side is the exchange's settleSale (a real market fill).
//
// State: runtimeState.factionMarkets.crossFactionTrade =
//   { days: { [buyerFactionID]: { day, baseISK, spentISK, byAsk: { [orderID]: units } } },
//     bought: { ["buyer:station:type"]: atMs } }   (bought: the ping-pong guard, at most MAX_BOUGHT rows)

const { randomUUID } = require("node:crypto");

const PREFIX = "station-collection:trade:";
const MAX_SYSTEMS = 13;               // 12 jumps, the collection limit
const HUBS_PER_TARGET = 2;            // nearest seller hubs per target [A]
const MAX_OPEN_PER_FACTION = 2;       // open cross-faction pick-ups per buyer faction [A]
const DAY_BUDGET_SHARE = 0.10;        // of the buyer's spendable cash at its first trade of the world day [A]
const ASK_SHARE = 0.5;                // at most half of one ask per buyer faction per world day [A]
const GUARD_MS = 7 * 86_400_000;      // a type bought cross-faction at a station is not listed as surplus there [A]
const MAX_BOUGHT = 256;
const MAX_DAY_ASKS = 64;              // byAsk rows per faction day
const DAY_MS = 86_400_000;
const EMPIRE_FACTIONS = new Set([500001, 500002, 500003, 500004]);
const OPEN = new Set(["reserving", "in_transit", "delivery_pending"]);

const isTradeJobID = id => typeof id === "string" && id.startsWith(PREFIX);
const isTradeRoute = route => isTradeJobID(route?.collectionJobID);
// The seller faction named in the mark, or 0.
const sellerOf = id => (isTradeJobID(id) ? Number(id.slice(PREFIX.length).split(":")[0]) || 0 : 0);
const newJobID = sellerFactionID => `${PREFIX}${Number(sellerFactionID)}:${randomUUID()}`;
const isEmpire = factionID => EMPIRE_FACTIONS.has(Number(factionID));
// Coordinator ruling fd653cb6 (20 Nov, on R6 MUST 1): the core trades between FRIENDLY empire pairs only
// (governance/factionFriendship: Amarr-Caldari, Gallente-Minmatar). HOSTILE pairs come in one separate, droppable
// commit that also exempts trade-marked haulers from the seller empire's police while the job is active.
// Pirate factions never trade here.
const HOSTILE_PAIRS = false;
const partners = (buyerFactionID, sellerFactionID) => isEmpire(buyerFactionID) && isEmpire(sellerFactionID) &&
  Number(buyerFactionID) !== Number(sellerFactionID) && (HOSTILE_PAIRS || engine().factionFriendship.areFriendly(buyerFactionID, sellerFactionID));

// The route rule: 1-13 systems, each the buyer's OR the named seller's own high-sec (`permits(factionID, systemID)`,
// livingTerritories.permits). Never a third empire, never low-sec, null-sec or wormhole space.
function routeAllowed({ systemIDs, buyerFactionID, sellerFactionID, permits }) {
  if (!Array.isArray(systemIDs) || systemIDs.length < 1 || systemIDs.length > MAX_SYSTEMS) return false;
  if (!partners(buyerFactionID, sellerFactionID)) return false;
  return systemIDs.every(id => permits(Number(buyerFactionID), Number(id)) || permits(Number(sellerFactionID), Number(id)));
}

// Seller hubs for one target: other-empire bases (`bases` rows { stationID, systemID, regionID, factionID }) that
// `reach(sellerFactionID)` (Map systemID -> jumps from the target over buyer + seller high-sec) reaches within 12
// jumps; nearest first, then the lower stationID; at most HUBS_PER_TARGET.
function hubsFor({ buyerFactionID, bases = [], reach }) {
  const rows = [];
  const reached = new Map();
  for (const base of bases) {
    const seller = Number(base?.factionID);
    if (!partners(buyerFactionID, seller)) continue;
    if (!reached.has(seller)) reached.set(seller, reach(seller) || new Map());
    const jumps = reached.get(seller).get(Number(base.systemID));
    if (jumps === undefined || jumps > MAX_SYSTEMS - 1) continue;
    rows.push({ stationID: Number(base.stationID), systemID: Number(base.systemID), regionID: Number(base.regionID),
      sellerFactionID: seller, jumps });
  }
  return rows.sort((a, b) => a.jumps - b.jumps || a.stationID - b.stationID).slice(0, HUBS_PER_TARGET);
}

// The live territory: `permits(factionID, systemID)` = that empire's own high-sec (livingEmpireTerritory, the same
// authority the imports reach uses).
const engine = () => require("../../modApi");
function worldPermits(world = engine().worldData) {
  const authority = engine().livingEmpireTerritory.forWorld(world);
  return (factionID, systemID) => authority.permits(Number(factionID), Number(systemID));
}
// Danger detour at a gate (livingUniverseRuntime detourAtGate): for a trade-marked route, the accepts test of a
// candidate way ahead. `ids` = the route's systems, `at` = the current node, `dir` = 1 outbound / -1 back along the
// same list; the whole route after the detour must pass routeAllowed (buyer's or seller's high-sec, <= 13 systems).
// Not a trade route: null (the caller keeps its own rule). `permits` is a test seam (default: the live territory).
function detourRule({ jobID, ids, at, dir, buyerFactionID, world, permits = null }) {
  const sellerFactionID = sellerOf(jobID);
  if (!sellerFactionID) return null;
  const allowed = permits || worldPermits(world);
  return candidate => routeAllowed({ buyerFactionID, sellerFactionID, permits: allowed,
    systemIDs: dir === 1 ? ids.slice(0, at).concat(candidate) : candidate.slice().reverse().concat(ids.slice(at + 1)) });
}

// Map systemID -> jumps from `systemID` over the buyer's and the seller's high-sec, within 12 jumps.
function defaultReach(buyerFactionID, sellerFactionID, systemID) {
  const world = engine().worldData;
  const authority = engine().livingEmpireTerritory.forWorld(world);
  if (!authority.permits(Number(buyerFactionID), Number(systemID))) return new Map();
  const found = engine().territoryReach.reach(authority.graph, [Number(systemID)],
    id => authority.permits(Number(buyerFactionID), id) || authority.permits(Number(sellerFactionID), id), MAX_SYSTEMS - 1);
  return new Map([...found].map(([id, row]) => [Number(id), row.jumps]));
}
// Static map data: hubs cached per buyer:system, cleared when full (the imports reach cache pattern).
const HUB_CACHE_MAX = 256;
const hubCache = new Map();
// `bases`: the station-trading station rows; only faction resource bases of a partner empire count as hubs.
function hubsForTarget({ buyerFactionID, systemID, bases = [], reach = defaultReach }) {
  const key = `${Number(buyerFactionID)}:${Number(systemID)}`;
  let hubs = hubCache.get(key);
  if (!hubs) {
    hubs = hubsFor({ buyerFactionID, reach: seller => reach(buyerFactionID, seller, systemID),
      bases: bases.filter(base => base?.factionResourceAccess === true && partners(buyerFactionID, base.factionID))
        .map(base => ({ stationID: base.stationID, systemID: Number(base.systemID || base.solarSystemID),
          regionID: base.regionID, factionID: base.factionID })) });
    if (hubCache.size >= HUB_CACHE_MAX) hubCache.clear();
    hubCache.set(key, hubs);
  }
  return hubs;
}

function createTradeBook(root, nowMs) {
  const book = (root.factionMarkets ||= {}).crossFactionTrade ||= {};
  book.days ||= {};
  book.bought ||= {};
  const day = Math.floor(Number(nowMs) / DAY_MS);
  const dayRow = (factionID, spendableISK = 0) => {
    const row = book.days[factionID];
    if (row?.day === day) return row;
    return (book.days[factionID] = { day, baseISK: Math.max(0, Number(spendableISK) || 0), spentISK: 0, byAsk: {} });
  };
  return {
    // Open cross-faction pick-ups of the buyer faction (one pass over the jobs, called only for a candidate offer).
    openCount: (jobs, factionID) => Object.values(jobs || {}).filter(job => isTradeJobID(job?.jobID) &&
      Number(job.factionID) === Number(factionID) && OPEN.has(job.status)).length,
    // Units of `ask` the buyer may take now: half the ask per day, and the day budget (fixed at the first trade of
    // the day from the spendable cash then).
    quantityLimit(factionID, { orderID, remainingQuantity, price }, spendableISK) {
      const row = book.days[factionID]?.day === day ? book.days[factionID] : { baseISK: Math.max(0, Number(spendableISK) || 0),
        spentISK: 0, byAsk: {} };
      const askLeft = Math.floor(Number(remainingQuantity) * ASK_SHARE) - (Number(row.byAsk[String(orderID)]) || 0);
      const cashLeft = row.baseISK * DAY_BUDGET_SHARE - row.spentISK;
      return Math.max(0, Math.min(askLeft, Math.floor(cashLeft / Number(price))));
    },
    spend(factionID, orderID, units, price, spendableISK) {
      const row = dayRow(factionID, spendableISK);
      row.spentISK = Math.round((row.spentISK + Number(units) * Number(price)) * 100) / 100;
      const keys = Object.keys(row.byAsk);
      if (!row.byAsk[String(orderID)] && keys.length >= MAX_DAY_ASKS) delete row.byAsk[keys[0]];
      row.byAsk[String(orderID)] = (Number(row.byAsk[String(orderID)]) || 0) + Number(units);
    },
    // Ping-pong guard, buyer side: written when a pick-up is reserved.
    noteBought(factionID, stationID, typeID) {
      const key = `${Number(factionID)}:${Number(stationID)}:${Number(typeID)}`;
      if (!(key in book.bought)) {
        const keys = Object.keys(book.bought);
        if (keys.length >= MAX_BOUGHT) {
          const oldest = keys.reduce((a, b) => (book.bought[a] <= book.bought[b] ? a : b));
          delete book.bought[oldest];
        }
      }
      book.bought[key] = Number(nowMs);
    },
    day,
    state: book,
  };
}

// Ping-pong guard, seller side (the surplus review): true while the faction bought this type cross-faction at this
// station within GUARD_MS. Read-only; a missing book = false.
function recentlyBought(root, factionID, stationID, typeID, nowMs) {
  const at = Number(root?.factionMarkets?.crossFactionTrade?.bought?.[`${Number(factionID)}:${Number(stationID)}:${Number(typeID)}`]);
  return Number.isFinite(at) && Number(nowMs) - at < GUARD_MS;
}

// Switch OFF: drop the day rows (open pick-ups finish under their own mark); the guard rows stay until they age out.
function drop(root) {
  const book = root?.factionMarkets?.crossFactionTrade;
  if (!book?.days || !Object.keys(book.days).length) return false;
  book.days = {};
  return true;
}

const pickupLine = ({ buyerFactionID, sellerFactionID, hubStationID, targetStationID, typeID, quantity, price, jumps, jobID }) =>
  `[MarketTrade] cross-faction pickup buyer=${buyerFactionID} seller=${sellerFactionID} hub_station=${hubStationID} ` +
  `target_station=${targetStationID} type=${typeID} quantity=${quantity} price=${price} jumps=${jumps} job=${jobID}`;

// The arrival, once (the exchange's collect returns early for a settled row).
const deliveredLine = ({ buyerFactionID, sellerFactionID, stationID, typeID, quantity, tradeID, jobID }) =>
  `[MarketTrade] cross-faction delivered buyer=${buyerFactionID} seller=${sellerFactionID} station=${stationID} ` +
  `type=${typeID} quantity=${quantity} trade=${tradeID} job=${jobID || "-"}`;

module.exports = { PREFIX, HOSTILE_PAIRS, MAX_SYSTEMS, HUBS_PER_TARGET, MAX_OPEN_PER_FACTION, DAY_BUDGET_SHARE, ASK_SHARE, GUARD_MS,
  MAX_BOUGHT, EMPIRE_FACTIONS, isTradeJobID, partners, isTradeRoute, sellerOf, newJobID, isEmpire, routeAllowed, hubsFor,
  hubsForTarget, worldPermits, detourRule, createTradeBook, recentlyBought, drop, pickupLine, deliveredLine,
  // Tests only.
  resetForTests: () => hubCache.clear() };
