"use strict";

// One station per solar system, part 3 (B2, owner order 29 Nov 2026): faction stock that sits at a non-main station
// and that the sale review could list (surplus) is carried to the system's main station by a REAL faction hauler job
// (the existing outpost_freight path: custody debit at pickup, delivered credit at the main station, loss recovery).
// No instant move. This module only PRODUCES the offers (like miningDropoffFreight); the dispatcher in
// livingFactionLogistics picks them, last in its order (deliveryClass "reserve", stockOnly), so existing freight is
// never displaced. Bounds: at most OFFERS_PER_PASS offers per pass (rotating cursor), at most MAX_ACTIVE_JOBS of these
// jobs in flight, a minimum cargo value. Never moved: ore, datacores (sale pile is per station),
// anything a factory batch, a target (reserve, fits, requests), the mineral reserve policy or the moon quota keeps,
// minerals refined for a factory request (earmarks) and the units an option-A marker has fenced off (row.oneStation).
const { BOOT_DEFER_MS, createBootDefer } = require("./bootDefer");

const OFFERS_PER_PASS = 8;
const MAX_ACTIVE_JOBS = 8;
const MIN_VALUE_ISK = 1_000_000;
const SPARE_FIT_KEEP_MULTIPLIER = 2;
const ACTIVE = new Set(["reserving", "in_transit", "delivery_pending"]);
const lastSignature = new WeakMap();
// R39 round 1 (F1): the first side-surplus pass created up to 8 hauler jobs inside the post-boot save
// burst (their custody credit/move-stock fences queued behind the boot backlog). The first pass only
// arms BOOT_DEFER_MS (bootDefer.js); the offers themselves are unchanged.
const bootDeferByState = new WeakMap();

// What may leave a side station: the sale review's own rule at that station, made stricter where it has no target row.
// The floor also carries the policy's PLACEMENT target for the base and type, exactly as the sale review's localFloor
// does (21-stationTrading.js -> mineralReservePolicy stationView base.quantities), so a strategic mineral above its
// working figure but below 5/3 x placement is never hauled away. The lane-A kinds (gas, salvage, planetary) also keep
// their own-factory need here (laneNeed; twice it for gas), the same keep the sale review applies at the station.
function sellable({ kind, available, own, placement = 0, batch = 0, mineral = null, ready = 0, ringFenced = 0, earmarked = 0, moon = null, laneNeed = 0 }) {
  const localFloor = Math.max(Number(own?.quantity) || 0, Number(placement) || 0);
  const spareKeep = SPARE_FIT_KEEP_MULTIPLIER * (Number(own?.spareFitQuantity) || 0);
  // AD integration (coord ruling 9 Dec): the lane-A surplus kinds keep the same own need the sale review keeps -
  // the factory-input need itself for salvage and planetary, twice it for gas (gasHarvestingDemand's own band) -
  // so a haul never carries away what the faction's factories are about to use.
  const laneKeep = kind === "gas" ? 2 * Math.max(0, Math.ceil(Number(laneNeed) || 0))
    : kind === "salvage" || kind === "planetary" ? Math.max(0, Math.ceil(Number(laneNeed) || 0)) : 0;
  const protectedQuantity = Math.max(Math.ceil(localFloor * 5 / 3), spareKeep) + Math.max(0, Number(batch) || 0) + laneKeep;
  const base = Math.max(0, Number(available) - protectedQuantity - Math.max(0, Number(ringFenced) || 0) - Math.max(0, Number(earmarked) || 0));
  if (kind === "mineral" || kind === "ice") {
    return mineral ? Math.min(base, Math.max(0, Number(ready) - Math.ceil(Number(mineral.sellFloor) * 5 / 3))) : 0;
  }
  // The review's moon rule: only what the faction holds above its tier quota (faction-wide stock of authorized bases).
  if (kind === "moon") return moon && moon.quota != null ? Math.min(base, Math.max(0, Number(moon.total) - Number(moon.quota))) : 0;
  // Lane A's kinds travel like finished goods once their own keep is held (gas/salvage/planetary; AD integration).
  return kind === "finished" || kind === "gas" || kind === "salvage" || kind === "planetary" ? base : 0;
}

// The B2 switch: its own gate AND surplus selling (it only moves what the sale review could list).
function enabled(gates, config) {
  return gates.isEnabled("livingEconomy.marketSideSurplusHaul", config) && gates.isEnabled("livingEconomy.factionSurplusSales", config);
}

// Units an option-A marker has taken out of play at a station (returned by a cancelled ask, move not yet done).
function ringFencedUnits(state, employerOf) {
  const fenced = new Map();
  for (const row of Object.values(state.stationTrades || {})) {
    const marker = row?.oneStation;
    if (row?.kind !== "sell" || !marker) continue;
    const quantity = marker.phase === "moving" ? Number(marker.quantity)
      : marker.phase === "cancel" && ["cancelled", "expired"].includes(row.status) ? Number(row.remainingQuantity) : 0;
    const factionID = employerOf(row.corporationID)?.factionID;
    if (!factionID || !(quantity > 0)) continue;
    const key = `${factionID}:${row.stationID}:${row.typeID}`;
    fenced.set(key, (fenced.get(key) || 0) + quantity);
  }
  return fenced;
}

function opportunities({ state, pool, access, catalog, routePlanner, balances, targets, requirements = [], factoryBatches = [], earmarks = [],
  categories, canHaulRoute = null, employers, mainStation, sellPoints = null, isStationTransferSpec, classify, readyMineralStock, createBatchProtection,
  reportFailure, log, nowMs, deferMs = BOOT_DEFER_MS, offersPerPass = OFFERS_PER_PASS, maxActive = MAX_ACTIVE_JOBS, minValueISK = MIN_VALUE_ISK }) {
  // R39 round 1 (F1): arm on the first pass, offer nothing before the world has settled (bootDefer.js).
  const deferBoot = bootDeferByState.get(state) || createBootDefer({ delayMs: deferMs });
  bootDeferByState.set(state, deferBoot);
  if (deferBoot(nowMs)) return [];
  // MARKETS LANE D: while the sell-points switch is on, a pirate faction's sellable surplus rides to its pinned
  // low-sec sell point instead of the system's main station (sellPoints.js; sell-only station allowance). The switch
  // off (or an empire faction) answers the main station, so the old behaviour is unchanged.
  const points = typeof sellPoints === "function" ? sellPoints(nowMs) : sellPoints;
  const allowed = new Set(categories || []);
  if (!["mineral", "ice", "moon", "finished", "gas", "salvage", "planetary"].some(kind => allowed.has(kind))) return [];
  const active = Object.values(state.jobs || {}).filter(job => job.sideSurplus && ACTIVE.has(job.status)).length;
  const room = Math.min(offersPerPass, maxActive - active);
  if (room <= 0) return [];
  const batchProtection = createBatchProtection({ employerOf: employers.getEmployer }).index(factoryBatches, requirements, null);
  // AD integration: the lane-A own-factory need per station and type (the sale review's ownUseNeed rule: the
  // production_input rows' remaining quantity SUMMED per key - a key can appear on several plan rows). Passed to
  // sellable so the haul keeps what the factories are about to use.
  const laneNeedAt = new Map();
  for (const request of requirements) {
    const owner = employers.getEmployer(request?.corporationID);
    if (!owner || request?.demandKind !== "production_input" || request?.demandClass === "reserve") continue;
    const key = `${owner.factionID}:${Number(request.stationID || request.destinationStationID)}:${Number(request.typeID)}`;
    laneNeedAt.set(key, (laneNeedAt.get(key) || 0) + Math.max(0, Number(request.remainingQuantity) || 0));
  }
  const fenced = ringFencedUnits(state, employers.getEmployer);
  const policy = state.mineralReservePolicy;
  // F2 (RV5): the sale review's local floor also carries the policy's PLACEMENT target for the base and type
  // (mineralReservePolicy stationView base.quantities); B2 keeps the same floor, so a strategic mineral above its
  // working figure but below 5/3 x placement is never hauled away.
  const placementAt = new Map();
  for (const faction of policy?.factions || []) for (const base of faction.bases || [])
    placementAt.set(`${faction.factionID}:${base.stationID}`, base.quantities || {});
  const moonMaterials = require("./moonMaterials");
  const earmarkedAt = new Map();
  for (const mark of earmarks) {
    const key = `${mark.dockStationID}:${mark.typeID}`;
    earmarkedAt.set(key, (earmarkedAt.get(key) || 0) + (Number(mark.quantity) || 0));
  }
  let moonRows = null;
  // Faction-wide stock of one moon material at stations the faction may use (the review's moonTotal).
  const moonTotal = (factionID, typeID) => {
    if (!moonRows) {
      moonRows = new Map();
      for (const balance of balances) {
        if (catalog.getGood(balance.typeID)?.category !== "moon_material") continue;
        const id = `${balance.factionID}:${balance.typeID}`;
        if (!moonRows.has(id)) moonRows.set(id, []);
        moonRows.get(id).push(balance);
      }
    }
    return (moonRows.get(`${factionID}:${typeID}`) || []).reduce((total, balance) => total +
      (access.authorizeTransport({ factionID }, Number(balance.stationID)) ? pool.available(factionID, typeID, Number(balance.stationID)) : 0), 0);
  };
  const found = [];
  for (const row of balances) {
    try {
      if (!(row.available > 0)) continue;
      const good = catalog.getGood(row.typeID), kind = classify(good, catalog);
      if (!kind || !allowed.has(kind) || !(good.priceAnchor > 0)) continue;
      const mainStationID = mainStation.mainStationIDOf(row.stationID);
      // Lane D: the listing station is the faction's sell point while the switch is on (a source already at a sell
      // point keeps it), else the system's main station as before.
      const toStationID = points?.enabled
        ? points.sellStationFor(row.factionID, good, { stationID: mainStationID,
          regionID: Number(catalog.getStation(row.stationID)?.regionID) || 0 })
        : mainStationID;
      if (!(toStationID > 0) || Number(toStationID) === Number(row.stationID)) continue;
      const own = targets.get(`${row.factionID}:${row.stationID}:${row.typeID}`);
      const faction = policy?.factions?.find(entry => entry.factionID === row.factionID);
      const placement = Number(placementAt.get(`${row.factionID}:${row.stationID}`)?.[row.typeID]) || 0;
      const mineral = kind === "ice" ? faction?.materials?.find(entry => entry.typeID === row.typeID)
        : kind === "mineral" ? faction?.minerals?.find(entry => entry.typeID === row.typeID) : null;
      const ready = mineral ? readyMineralStock({ pool, access, faction, typeID: row.typeID }) : 0;
      const quantity = sellable({ kind, available: row.available, own, placement,
        batch: batchProtection.get(`${row.factionID}:${row.stationID}:${row.typeID}`) || 0, mineral, ready,
        laneNeed: laneNeedAt.get(`${row.factionID}:${row.stationID}:${row.typeID}`) || 0,
        ringFenced: fenced.get(`${row.factionID}:${row.stationID}:${row.typeID}`) || 0,
        earmarked: earmarkedAt.get(`${row.stationID}:${row.typeID}`) || 0,
        moon: kind === "moon" ? { total: moonTotal(row.factionID, row.typeID), quota: moonMaterials.quotaFor(good.name) } : null });
      if (!(quantity > 0) || quantity * good.priceAnchor < minValueISK) continue;
      found.push({ row, good, toStationID, quantity });
    } catch (error) { reportFailure?.("factionFreightPlanning", row, error); }
  }
  // A rotating window, so the same first rows never hold the offer slots while others wait.
  found.sort((a, b) => a.row.stationID - b.row.stationID || a.row.typeID - b.row.typeID || a.row.factionID - b.row.factionID);
  const start = found.length ? Number(state.sideSurplusCursor || 0) % found.length : 0;
  const window = found.slice(start).concat(found.slice(0, start));
  const result = [];
  let tried = 0;
  for (const { row, good, toStationID, quantity } of window) {
    if (result.length >= room || ++tried > room * 4) break;
    try {
      const employer = employers.EMPLOYERS.find(entry => entry.factionID === row.factionID);
      if (!employer) continue;
      // Lane D: a sell point is a listing address only, so it is reachable for this trip even though the faction does
      // not own it (sell-only allowance; buys and custody rules are unchanged).
      const destinationAllowed = access.authorizeTransport(employer, toStationID) ||
        Boolean(points?.enabled && points.isSellPoint(row.factionID, toStationID));
      if (!access.authorizeTransport(employer, row.stationID) || !destinationAllowed) continue;
      const sourceStation = catalog.getStation(row.stationID), destinationStation = catalog.getStation(toStationID);
      const routeSpec = sourceStation && destinationStation && routePlanner.buildRouteSpec(sourceStation, destinationStation, row.factionID);
      if (!routeSpec || (canHaulRoute && !canHaulRoute(routeSpec, row.factionID))) continue;
      const jumps = isStationTransferSpec(routeSpec) ? 0 : Math.max(0, routeSpec.systemIDs.length - 1);
      result.push({ factionLogistics: true, sideSurplus: true, factionID: row.factionID, corporationID: employer.corporationID,
        sourceStation, destinationStation, good, routeSpec, jumps, sourceAvailable: quantity, destinationNeeded: quantity,
        sourceUnitPrice: Math.max(0.01, good.priceAnchor), travelMinutes: routePlanner.getEstimatedTravelMinutes(jumps),
        score: 0, lossRate: 0, priorityDemandUnits: 0, priorityDemandKinds: ["outpost_supply"], priorityDemandClasses: ["stock"],
        priorityDemandUnitsByClass: {}, replacementPriorityUnits: 0, stockOnly: true, factoryInputNeeded: 0,
        deliveryClass: "reserve", remainderClass: "reserve", reserveTopup: true, workingMineralResupply: false });
    } catch (error) { reportFailure?.("factionFreightPlanning", row, error); }
  }
  state.sideSurplusCursor = found.length ? (start + Math.max(1, tried)) % found.length : 0;
  if (log && result.length) {
    const signature = result.map(offer => `${offer.factionID}:${offer.sourceStation.stationID}:${offer.good.typeID}:${offer.sourceAvailable}`).join("|");
    if (lastSignature.get(state) !== signature) {
      lastSignature.set(state, signature);
      log.info(`[MarketSideSurplus] offers=${result.length} units=${result.reduce((sum, offer) => sum + offer.sourceAvailable, 0)} ` +
        `candidates=${found.length} activeJobs=${active}`);
    }
  }
  return result;
}

module.exports = { opportunities, sellable, enabled, ringFencedUnits, OFFERS_PER_PASS, MAX_ACTIVE_JOBS, MIN_VALUE_ISK };
