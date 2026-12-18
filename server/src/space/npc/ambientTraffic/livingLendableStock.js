"use strict";

// What a faction's industry pool can actually LEND to a station that is short of an
// input, shared by every planner that sizes an input request against the pool.
//
// Ordinary freight protects a station's working supply; real factory mineral bills
// can draw below that buffer. Counting protected job inputs calls a request
// "awaiting freight" that freight can never serve, and the request never escalates
// to refining or mining. Both ordinary stock
// production (livingStockProductionInputs) and replacement production
// (livingEconomyDemandCoverage) size their inputs through this one module, so the
// reserve rule and the counting shape cannot drift apart.
//
// The producer's OWN stock is never touched here: local stock stays usable locally,
// and only the OTHER stations' surplus is routable to it.

const path = require("path");

const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// Who is asking. A FACTORY request is a `production_input` row (ordinary stock
// production or replacement production): a Manufacturer station that needs
// inputs to build. Everything else freight carries is ordinary freight.
//
// Factories spend strategic minerals freely, including below working buffers
// (owner, 3 October; preserved by the 15 October correction). Ordinary freight
// keeps the full working need. Other catalog inputs retain their legacy factory
// quarter share. The source's own job bills and pilots' spare fits are protected
// separately by the caller and are never lent.
const REQUEST_CLASS = Object.freeze({ FREIGHT: "freight", FACTORY: "factory" });
const FACTORY_RESERVE_SHARE = 0.25;

/** The part of a reserve a source keeps back from this class of request. */
function reserveFloor(reserve, requestClass = REQUEST_CLASS.FREIGHT) {
  const quantity = toPositiveInt(reserve, 0);
  return requestClass === REQUEST_CLASS.FACTORY
    ? Math.ceil(quantity * FACTORY_RESERVE_SHARE)
    : quantity;
}

/**
 * The reserve a faction industry base keeps of an input good before it lends any:
 * the working figure for ordinary freight, zero for factory mineral requests.
 * Other catalog floors retain their factory quarter share. Zero for finished
 * goods and stations outside faction resource access.
 */
function keepTarget(station, typeID, goodsCatalog = catalog, requestClass = REQUEST_CLASS.FREIGHT) {
  if (!station || station.factionResourceAccess !== true) return 0;
  const good = goodsCatalog.getGood(typeID);
  if (!good) return 0;
  // Factories retain the mineral exception both before and after policy capture.
  // This does not release source job inputs or complete spare fits: callers
  // protect those separately. Raw ore has no standing shelf after #254.
  if (requestClass === REQUEST_CLASS.FACTORY && require("../../../_secondary/mineralReserveConfig").MINERALS.some(mineral => mineral.typeID === good.typeID)) return 0;
  // Strategic placement remains a long-term goal. Only ordinary freight keeps
  // the full working supply; requests and selected batches are added by callers.
  if (requestClass !== REQUEST_CLASS.FACTORY && keepsWorkingSupply(station, good.typeID)) return goodsCatalog.getTargetQuantity(station, good);
  if (station.mineralReserveRevision && good.category === goodsCatalog.CATEGORY?.ORE) return 0;
  const isInput = goodsCatalog.PROCUREMENT_INPUT_GOODS.some((entry) => entry.typeID === good.typeID) ||
    good.category === goodsCatalog.CATEGORY.ORE;
  if (!isInput) return 0;
  const target = goodsCatalog.getTargetQuantity(station, good);
  return reserveFloor(goodsCatalog.getReserveTargetQuantity
    ? goodsCatalog.getReserveTargetQuantity(station, good, target)
    : Math.max(target, good.targetQuantity || 0), requestClass);
}

function keepsWorkingSupply(station, typeID) {
  return Boolean(station?.mineralReserveRevision && Object.hasOwn(station.mineralReserveTargets || {}, typeID));
}

/**
 * The units each station's OWN open requests protect, as "stationID:typeID" -> units.
 * Faction freight adds every open request row to its destination's target and
 * lends only what is held above that target (livingFactionLogistics
 * `protectedRequests`), so a source holding stock for its own factory request is
 * not a source. A planner that counts only keepTarget calls that stock "awaiting
 * freight" and never escalates the request to refining or mining. Rows are the
 * ones freight reads; a row no employer owns is never a target there, and the pirate
 * base-reserve rows are the reserve itself, not a request.
 */
function createOpenRequestIndex(rows, getEmployer = require("./factionProductionOwners").getEmployer) {
  const index = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !getEmployer(row.corporationID)) continue;
    if (row.demandClass === "reserve" && row.demandKind === "production_input") continue;
    const quantity = toPositiveInt(row.remainingQuantity, 0);
    if (!quantity) continue;
    const key = `${Number(row.stationID)}:${Number(row.typeID)}`;
    index.set(key, (index.get(key) || 0) + quantity);
  }
  return index;
}

/** Units a station's own open requests hold back for this type (0 when none). */
function protectedByRequests(index, stationID, typeID) {
  return index instanceof Map ? index.get(`${Number(stationID)}:${Number(typeID)}`) || 0 : 0;
}

/** One good's pool across a set of stations, built incrementally by addStation. */
function createPool() {
  return { heldTotal: 0, surplusTotal: 0, byStation: new Map() };
}

/**
 * Records one station's holding. The caller counts each inventory address once and
 * reads the stock; `keep` is the station's reserve for the good (0 = all lendable) and
 * `requests` the units its own open requests protect. Factory earmarks may draw
 * reserve stock, but never the source's own job inputs.
 */
function addStation(pool, stationID, held, keep = 0, requests = 0) {
  const quantity = toPositiveInt(held, 0);
  // `requests` is what the station's own open requests hold back (protectedByRequests),
  // on top of its reserve; refining earmarks cannot take it either.
  const own = toPositiveInt(requests, 0);
  const surplus = Math.max(0, quantity - toPositiveInt(keep, 0) - own);
  pool.byStation.set(Number(stationID), { held: quantity, surplus, requests: own });
  pool.heldTotal += quantity;
  pool.surplusTotal += surplus;
  return pool;
}

/**
 * What the pool can route TO this station: every other station's surplus, plus the
 * units a refining run earmarked for this station's request that sit on a dock
 * whose own surplus does not already count them (livingRefineEarmarks).
 */
function routableTo(pool, stationID, earmarks = []) {
  if (!pool) return 0;
  const own = pool.byStation.get(Number(stationID));
  let total = Math.max(0, pool.surplusTotal - (own ? own.surplus : 0));
  for (const mark of earmarks) {
    const dock = pool.byStation.get(Number(mark.dockStationID));
    if (!dock || Number(mark.dockStationID) === Number(stationID)) continue;
    total += Math.max(0, Math.min(toPositiveInt(mark.quantity, 0), Math.max(0, dock.held - (dock.requests || 0))) - dock.surplus);
  }
  return total;
}

module.exports = {
  addStation,
  createOpenRequestIndex,
  createPool,
  FACTORY_RESERVE_SHARE,
  REQUEST_CLASS,
  keepTarget,
  keepsWorkingSupply,
  protectedByRequests,
  reserveFloor,
  routableTo,
};
