"use strict";

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));

const config = require(path.join(__dirname, "../../../config"));
const gates = require(path.join(__dirname, "../../../config/subsystemGates"));
const worldData = require(path.join(__dirname, "../../worldData"));
const securityBands = require(path.join(__dirname, "../../securityBands"));
const marketTopology = require(path.join(__dirname, "../../../services/market/marketTopology"));
const catalog = require(path.join(__dirname, "./livingEconomyCatalog"));
const fittedShipProfile = require(path.join(__dirname, "../governance/fittedShipProfile"));
const routeGeometry = require(path.join(__dirname, "./livingEconomyRouteGeometry"));
const { ONE_AU_IN_METERS } = require(path.join(__dirname, "../npcWarpOrigins"));

const MAX_SOURCES_PER_GOOD = 4;
const MAX_DESTINATIONS_PER_GOOD = 4;
const MAX_PRIORITY_SOURCE_POOL = 32;
const MAX_PRIORITY_REGIONAL_SOURCES = 24;
const MAX_PRIORITY_GLOBAL_SOURCES = 8;
const MAX_ROUTE_CACHE_ROWS = 50_000;
const routeSpecCache = new Map();
// Danger map (owner Idea 10): a cached faction route stays valid until a system on it turns red,
// and a detour until the earliest red it avoided ends. Keyed like routeSpecCache; memory only.
const routeDangerDeps = new Map();
const dangerMap = () => require("../../../_secondary/livingDangerMap").shared();

// Freight never fills the last tenth of a hold, and the derate is per hold
// rather than on the summed volume. Same constant as `livingEconomyRuntime`.
const HAUL_FILL_FRACTION = 0.9;
const singleTaskLoad = require("../../../_secondary/singleTaskFreightLoad");
const freightBayPlan = require("../../../_secondary/freightBayPlan").createFreightBayPlan(fittedShipProfile);
const sizeFactionLoad = singleTaskLoad.createSingleTaskFreightLoad({
  cargoCapacityM3: singleTaskLoad.cargoCapacityM3,
  bayPlan: freightBayPlan,
  isPriorityHull: offer => toPositiveInt(offer.priorityDemandUnits, 0) > 0 &&
    (offer.good.category === catalog.CATEGORY.SHIP ||
      toPositiveInt(offer.replacementPriorityUnits, 0) > 0 && !offer.reserveTopup),
});

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// Warp seconds per (hull, route). The legs are the route's, the durations are
// the hull's, and the ranking prices the same handful of routes across every
// flight in the world -- so this is the difference between one warp-model
// evaluation per route per hull and one per candidate per tick.
//
// Keyed on the fitted profile object, which `fittedShipProfile` caches per
// distinct (hull, fit, skills) and freezes, so identity is a safe key and the
// entry falls out with the profile.
const routeWarpSecondsByProfile = new WeakMap();

function isGateGeometryEnabled() {
  return gates.isEnabled("livingUniverse.routeGateGeometry", config);
}

// Null means "no geometry here" -- an unresolvable path, a route spec that
// carries no legs, or the feature switched off. Every one of those falls back to
// the average rather than to a partial answer.
function getRouteWarpSecondsForProfile(routeSpec, movementProfile) {
  if (!isGateGeometryEnabled() || !routeSpec || !movementProfile) {
    return null;
  }
  const legs = Array.isArray(routeSpec.warpLegsAU) ? routeSpec.warpLegsAU : null;
  if (!legs || legs.length <= 0) {
    return null;
  }
  let byRoute = routeWarpSecondsByProfile.get(movementProfile);
  if (!byRoute) {
    byRoute = new Map();
    routeWarpSecondsByProfile.set(movementProfile, byRoute);
  }
  const routeID = String(routeSpec.routeID || "");
  if (byRoute.has(routeID)) {
    return byRoute.get(routeID);
  }
  let seconds = 0;
  for (const legAU of legs) {
    seconds += fittedShipProfile.estimateWarpDurationMs(
      Math.max(0, toFiniteNumber(legAU, 0)) * ONE_AU_IN_METERS,
      movementProfile,
    ) / 1_000;
  }
  if (byRoute.size >= MAX_ROUTE_CACHE_ROWS) byRoute.clear();
  byRoute.set(routeID, seconds);
  return seconds;
}

function getRouteClass(jumps, riskBand) {
  if (riskBand === "lowsec" || riskBand === "nullsec") return "frontier";
  if (jumps <= 2) return "feeder";
  if (jumps <= 6) return "regional";
  if (jumps <= 12) return "bulk";
  return "trunk";
}

function getAllowedLogisticsClasses(routeClass) {
  if (routeClass === "frontier") return ["secure"];
  if (routeClass === "feeder") return ["feeder", "regional", "bulk", "trunk", "secure"];
  if (routeClass === "regional") return ["regional", "bulk", "trunk", "secure"];
  return ["bulk", "trunk", "secure"];
}

function getRiskBand(systemIDs) {
  const securities = systemIDs.map((systemID) => {
    const system = worldData.getSolarSystemByID(systemID);
    return toFiniteNumber(system && system.security, 0);
  });
  if (securities.some((security) => security <= 0)) return "nullsec";
  return securities.some((security) => !securityBands.isHighsecSecurityStatus(security))
    ? "lowsec" : "highsec";
}

// A route's price used to be `jumps * (18 + 25) + 180` seconds, and it took a
// jump count and nothing else. That number divides the gross margin in the
// opportunity ranking below, so a Charon and a shuttle scored identically on the
// same run and a slow hull could never lose a route for being slow.
//
// Given a fitted movement profile it now prices each jump as the hull's own
// align, a typical in-system warp at that hull's warp speed, and the gate
// crossing. Without one it falls back to the flat constants, which is what the
// generic opportunity list uses -- at the point opportunities are built no hull
// has been chosen yet, so the flat number is the honest placeholder and the
// per-flight candidate re-prices it once the hauler is known.
//
// The in-system warp is this route's own gate geometry when it can be resolved
// and the 20 AU average when it cannot. The average was never an oversight --
// it separates a Charon from a Badger for one multiplication, which is the whole
// question the ranking asks -- but real distances run from under 1 AU to well
// over 100, so it over-prices a route through tight systems and under-prices one
// through sprawling systems. `livingUniverseRouteGateGeometryEnabled` puts the
// average back.
function getEstimatedTravelMinutes(jumps, movementProfile = null, routeSpec = null) {
  const stationSeconds = Math.max(1, toFiniteNumber(config.livingUniverseDockedDwellSeconds, 180));
  if (movementProfile) {
    const gateCrossingSeconds = Math.max(
      1,
      toFiniteNumber(config.livingUniverseVirtualTransitSeconds, 18),
    );
    const geometrySeconds = getRouteWarpSecondsForProfile(routeSpec, movementProfile);
    if (geometrySeconds !== null) {
      const alignSeconds = Math.max(
        0.5,
        toFiniteNumber(movementProfile.alignTimeSeconds, 20),
      );
      return Math.max(
        1,
        (
          geometrySeconds +
          (jumps * (alignSeconds + gateCrossingSeconds)) +
          stationSeconds
        ) / 60,
      );
    }
    const jumpSeconds = fittedShipProfile.estimateJumpSeconds(movementProfile, {
      typicalWarpAU: Math.max(
        1,
        toFiniteNumber(config.livingUniverseTypicalInSystemWarpAU, 20),
      ),
      gateCrossingSeconds,
    });
    return Math.max(1, ((jumps * jumpSeconds) + stationSeconds) / 60);
  }
  const gateSeconds = Math.max(1, toFiniteNumber(config.livingUniverseVirtualTransitSeconds, 18));
  const systemSeconds = Math.max(1, toFiniteNumber(config.livingUniverseVirtualSystemDwellSeconds, 25));
  return Math.max(1, ((jumps * (gateSeconds + systemSeconds)) + stationSeconds) / 60);
}

function buildProductionInputPlanRanks(replacementRequirements = []) {
  const plans = new Map();
  for (const requirement of Array.isArray(replacementRequirements)
    ? replacementRequirements
    : []) {
    if (String(requirement && requirement.demandKind || "") !== "production_input") {
      continue;
    }
    const stationID = toPositiveInt(requirement && requirement.stationID, 0);
    const outputTypeID = toPositiveInt(requirement && requirement.outputTypeID, 0);
    if (!stationID || !outputTypeID) continue;
    const key = `${stationID}:${outputTypeID}`;
    const current = plans.get(key) || {
      key,
      stationID,
      outputTypeID,
      hull: false,
      demandCreatedAtMs: Number.MAX_SAFE_INTEGER,
    };
    current.hull = current.hull ||
      String(requirement.outputRequirementKind || "") === "hull";
    current.demandCreatedAtMs = Math.min(
      current.demandCreatedAtMs,
      toPositiveInt(
        requirement.demandCreatedAtMs,
        Number.MAX_SAFE_INTEGER,
      ),
    );
    plans.set(key, current);
  }
  return new Map(
    [...plans.values()]
      .sort((left, right) => (
        Number(right.hull) - Number(left.hull) ||
        left.demandCreatedAtMs - right.demandCreatedAtMs ||
        left.outputTypeID - right.outputTypeID ||
        left.stationID - right.stationID
      ))
      .map((plan, rank) => [plan.key, rank]),
  );
}

function getProductionInputPlanPriorityBonus(rank) {
  const numericRank = Number(rank);
  if (!Number.isInteger(numericRank) || numericRank < 0) return 0;
  return Math.max(0, 500_000_000 - (numericRank * 25_000_000));
}

function buildRouteSpec(sourceStation, destinationStation, factionID = 0) {
  if (!sourceStation || !destinationStation) return null;
  const cacheKey = `${Number(sourceStation.stationID)}:${Number(destinationStation.stationID)}:${factionID}`;
  if (routeSpecCache.has(cacheKey)) {
    const dependency = routeDangerDeps.get(cacheKey);
    if (!dependency || dangerMap().dependencyValid(dependency)) return routeSpecCache.get(cacheKey);
    routeSpecCache.delete(cacheKey);
    routeDangerDeps.delete(cacheKey);
  }
  // Prefer an empire home path when one exists; otherwise freight may use
  // physical gates beyond home. Station stock access remains with factionAccess
  // and the complete outside-home trip requires shipment escort custody.
  const pirate = require("./factionProductionOwners").EMPLOYERS.some(owner => owner.pirate && owner.factionID === Number(factionID));
  // b26 (owner 16 Nov): no new faction trip picks up or delivers inside a live Incursion; it waits
  // and asks again when the blocked set changes or after the re-check time (danger map).
  if (factionID && (dangerMap().isBlocked(sourceStation.systemID) || dangerMap().isBlocked(destinationStation.systemID))) {
    const blocked = dangerMap().planRoute({ factionID, systemIDs: [Number(sourceStation.systemID), Number(destinationStation.systemID)] });
    routeSpecCache.set(cacheKey, null);
    routeDangerDeps.set(cacheKey, blocked.dependency);
    return null;
  }
  if (factionID && Number(sourceStation.systemID) === Number(destinationStation.systemID)) {
    const hop = require("./livingStationTransfer").buildRoute(sourceStation, destinationStation);
    if (!hop) return null;
    const riskBand = getRiskBand(hop.systemIDs);
    const route = Object.freeze({ ...hop, riskBand, lowSecurity: riskBand !== "highsec", routeClass: "feeder",
      allowedLogisticsClasses: getAllowedLogisticsClasses("feeder") });
    routeSpecCache.set(cacheKey, route);
    return route;
  }
  const normalSystemIDs = factionID && !pirate
    ? require("./livingEmpireTerritory").forWorld(worldData)
      .area(factionID, sourceStation.systemID, Infinity).get(Number(destinationStation.systemID)) ||
        marketTopology.getShortestPath(sourceStation.systemID, destinationStation.systemID)
    : marketTopology.getShortestPath(sourceStation.systemID, destinationStation.systemID);
  // A faction's haulers route around its red systems when another way exists (origin and
  // destination are always allowed; no other way = go anyway).
  const danger = factionID ? planAroundDanger(factionID, pirate, normalSystemIDs) : null;
  const systemIDs = danger ? danger.systemIDs : normalSystemIDs;
  // Over the per-pulse search cap (danger.capped) the normal path is used and not cached, so the
  // next call asks again.
  // b26: the only way runs through a live Incursion (danger.blocked): no trip now (owner 3A, wait
  // docked); cached as "no route" until the blocked set changes or the re-check time.
  if (danger && danger.blocked) {
    routeSpecCache.set(cacheKey, null);
    routeDangerDeps.set(cacheKey, danger.dependency);
    return null;
  }
  if (systemIDs.length < 2) {
    routeSpecCache.set(cacheKey, null);
    return null;
  }
  const riskBand = getRiskBand(systemIDs);
  // Distance still describes the trip, but existing pirate feeder crews can
  // serve its full authorized path. Security and territorial gates remain.
  const routeClass = getRouteClass(systemIDs.length - 1, pirate ? "highsec" : riskBand);
  // Resolved once per station pair and cached with the route, because the
  // geometry does not depend on what is flying it. Null on an unresolvable path,
  // which prices as the average.
  const warpLegsAU = isGateGeometryEnabled()
    ? routeGeometry.resolveRouteLegDistancesAU(systemIDs, sourceStation.stationID)
    : null;
  const route = Object.freeze({
    routeID: factionID ? `living_faction_${factionID}_${sourceStation.stationID}_${destinationStation.stationID}${danger && danger.detoured ? detourSuffix(systemIDs) : ""}`
      : `living_dynamic_${sourceStation.stationID}_${destinationStation.stationID}`,
    systemIDs,
    warpLegsAU: warpLegsAU ? Object.freeze([...warpLegsAU]) : null,
    endpointStationIDs: [sourceStation.stationID, destinationStation.stationID],
    riskBand,
    routeClass,
    lowSecurity: riskBand !== "highsec",
    // A faction path has already passed its own route authority. Its distance
    // no longer requires a larger hull; ordinary public freight keeps its classes.
    allowedLogisticsClasses: getAllowedLogisticsClasses(factionID ? "feeder" : routeClass),
    domesticEmpire: Boolean(factionID && !pirate && require("./livingEmpireTerritory").forWorld(worldData).allows(factionID, { systemIDs })),
    dynamic: true,
  });
  if (routeSpecCache.size >= MAX_ROUTE_CACHE_ROWS) {
    routeSpecCache.clear();
    routeDangerDeps.clear();
  }
  if (danger && danger.capped) return route;
  routeSpecCache.set(cacheKey, route);
  if (danger && danger.dependency) routeDangerDeps.set(cacheKey, danger.dependency);
  return route;
}

function detourSuffix(systemIDs) {
  let hash = 17;
  for (const systemID of systemIDs) hash = ((hash * 31) + Number(systemID)) >>> 0;
  return `_via${hash.toString(36)}`;
}

// The danger-aware version of a normal route: { systemIDs, detoured, dependency, capped, ... }.
// An empire faction's detour must still be a route its territory allows, else it goes anyway.
// b26 Card 1: `ownRule` = the caller's accepts replaces the empire territory test (an escorted market pick-up's
// own route rule, which also admits low-sec). Default: unchanged.
function planAroundDanger(factionID, pirate, normalSystemIDs, nowMs, extraAccepts = null, ownRule = false) {
  const map = dangerMap();
  if (pirate === undefined || pirate === null) {
    pirate = require("./factionProductionOwners").EMPLOYERS.some(owner => owner.pirate && owner.factionID === Number(factionID));
  }
  // Two systems: no interior to avoid, but the destination may be blocked (b26 Incursion).
  if (!Array.isArray(normalSystemIDs) || normalSystemIDs.length < 2 ||
      (normalSystemIDs.length < 3 && !map.isBlocked(normalSystemIDs[1]))) return null;
  const territory = factionID && !pirate && !(ownRule && extraAccepts) ? require("./livingEmpireTerritory").forWorld(worldData) : null;
  return map.planRoute({
    factionID,
    systemIDs: normalSystemIDs,
    nowMs,
    neighbors: (systemID) => marketTopology.getNeighborSystemIDs(systemID),
    accepts: territory || extraAccepts
      ? (path) => (!territory || territory.allows(factionID, { systemIDs: path })) && (!extraAccepts || extraAccepts(path))
      : null,
  });
}

async function buildRegionalOpportunities(
  stockMap,
  getStockRow,
  procurementOrders = [],
  replacementRequirements = [],
  options = {},
) {
  const stations = catalog.STATIONS;
  const workBudget = options && options.workBudget;
  const checkpoint = workBudget && typeof workBudget.checkpoint === "function"
    ? workBudget.checkpoint
    : null;
  let scannedRows = 0;
  const activeOrdersByKey = new Map();
  for (const order of Array.isArray(procurementOrders) ? procurementOrders : []) {
    if (String(order && order.state || "open") !== "open") continue;
    const remaining = toPositiveInt(order && order.remainingQuantity, 0);
    if (remaining <= 0) continue;
    activeOrdersByKey.set(
      `${Number(order.stationID)}:${Number(order.typeID)}`,
      order,
    );
    scannedRows += 1;
    if (checkpoint && scannedRows % 16 === 0) await checkpoint();
  }
  const replacementByKey = new Map();
  const priorityKindsByKey = new Map();
  const priorityClassesByKey = new Map();
  const priorityUnitsByClassByKey = new Map();
  const priorityItemKindsByKey = new Map();
  const oldestPriorityDemandByKey = new Map();
  const productionInputUnitsByKey = new Map();
  const productionInputPlanRankByKey = buildProductionInputPlanRanks(
    replacementRequirements,
  );
  const priorityProductionPlanRankByKey = new Map();
  const pendingReplacementTypeIDs = new Set();
  for (const requirement of Array.isArray(replacementRequirements) ? replacementRequirements : []) {
    if (
      String(requirement.demandKind || "") !== "production_input" &&
      toPositiveInt(requirement.remainingQuantity, 0) > 0
    ) {
      pendingReplacementTypeIDs.add(Number(requirement.typeID));
    }
    const key = `${Number(requirement.stationID)}:${Number(requirement.typeID)}`;
    const demandClass = String(
      requirement.demandClass ||
      (String(requirement.demandKind || "") === "campaign_supply"
        ? "campaign"
        : "replacement"),
    );
    const requirementUnits = toPositiveInt(requirement.remainingQuantity, 0);
    replacementByKey.set(
      key,
      toPositiveInt(replacementByKey.get(key), 0) + requirementUnits,
    );
    if (!priorityKindsByKey.has(key)) priorityKindsByKey.set(key, new Set());
    priorityKindsByKey.get(key).add(String(requirement.demandKind || "replacement"));
    if (!priorityClassesByKey.has(key)) priorityClassesByKey.set(key, new Set());
    priorityClassesByKey.get(key).add(demandClass);
    if (!priorityUnitsByClassByKey.has(key)) {
      priorityUnitsByClassByKey.set(key, {});
    }
    const classUnits = priorityUnitsByClassByKey.get(key);
    classUnits[demandClass] =
      toPositiveInt(classUnits[demandClass], 0) + requirementUnits;
    const itemKind = String(
      requirement.requirementKind ||
      requirement.outputRequirementKind ||
      "",
    ).trim();
    if (itemKind) {
      if (!priorityItemKindsByKey.has(key)) {
        priorityItemKindsByKey.set(key, new Set());
      }
      priorityItemKindsByKey.get(key).add(itemKind);
    }
    if (String(requirement.demandKind || "") === "production_input") {
      productionInputUnitsByKey.set(
        key,
        toPositiveInt(productionInputUnitsByKey.get(key), 0) +
          requirementUnits,
      );
      const planKey = `${Number(requirement.stationID)}:` +
        `${Number(requirement.outputTypeID)}`;
      const planRank = productionInputPlanRankByKey.get(planKey);
      if (
        Number.isInteger(planRank) &&
        (
          !priorityProductionPlanRankByKey.has(key) ||
          planRank < priorityProductionPlanRankByKey.get(key)
        )
      ) {
        priorityProductionPlanRankByKey.set(key, planRank);
      }
    }
    const demandCreatedAtMs = toPositiveInt(
      requirement.demandCreatedAtMs,
      0,
    );
    if (
      demandCreatedAtMs > 0 &&
      (
        !oldestPriorityDemandByKey.has(key) ||
        demandCreatedAtMs < oldestPriorityDemandByKey.get(key)
      )
    ) {
      oldestPriorityDemandByKey.set(key, demandCreatedAtMs);
    }
    scannedRows += 1;
    if (checkpoint && scannedRows % 16 === 0) await checkpoint();
  }
  const priorityDemandTypeIDs = new Set();
  for (const [key, quantity] of replacementByKey.entries()) {
    const [stationIDText, typeIDText] = String(key).split(":");
    const stationID = toPositiveInt(stationIDText, 0);
    const typeID = toPositiveInt(typeIDText, 0);
    const localQuantity = stationID && typeID
      ? toPositiveInt(getStockRow(stockMap, stationID, typeID).quantity, 0)
      : 0;
    if (typeID && toPositiveInt(quantity, 0) > localQuantity) {
      priorityDemandTypeIDs.add(typeID);
    }
    scannedRows += 1;
    if (checkpoint && scannedRows % 16 === 0) await checkpoint();
  }
  if (checkpoint) await checkpoint(true);

  const opportunities = [];
  for (const good of catalog.TRADE_GOODS) {
    const sources = [];
    const destinations = [];
    for (const station of stations) {
      const row = getStockRow(stockMap, station.stationID, good.typeID);
      const quantity = toPositiveInt(row.quantity, 0);
      const target = catalog.getTargetQuantity(station, good);
      const producerCeiling = catalog.getProducerCeiling(station, good);
      const normalReserve = producerCeiling > 0
        ? Math.round(Math.max(target, good.shipmentQuantity) * 0.7)
        : Math.round(target * (station.archetype === "regional_hub" ? 0.3 : 0.45));
      const localPriorityDemand = toPositiveInt(
        replacementByKey.get(`${station.stationID}:${good.typeID}`),
        0,
      );
      // A one-at-a-time hull line must be able to dispatch its first hull.
      // Keeping even one "emergency reserve" caused quantity=1/reserve=1:
      // industry saw the regional unit and stopped, while freight could never
      // move it. Explicit package demand may use remote stock down to zero, but
      // stock already staged for a demand at this station remains protected.
      const reserve = priorityDemandTypeIDs.has(good.typeID) ? 0 : normalReserve;
      const productionInputDemand = Math.min(
        localPriorityDemand,
        toPositiveInt(
          productionInputUnitsByKey.get(
            `${station.stationID}:${good.typeID}`,
          ),
          0,
        ),
      );
      const directPriorityDemand = Math.max(
        0,
        localPriorityDemand - productionInputDemand,
      );
      const protectedDirectQuantity = Math.min(
        quantity,
        directPriorityDemand,
      );
      const protectedProductionInputQuantity = Math.min(
        Math.max(0, quantity - protectedDirectQuantity),
        productionInputDemand,
      );
      const available = Math.max(
        0,
        quantity -
          reserve -
          protectedDirectQuantity -
          protectedProductionInputQuantity,
      );
      const price = Math.max(0.01, toFiniteNumber(row.price, good.priceAnchor));
      if (available > 0 || protectedProductionInputQuantity > 0) {
        sources.push({
          station,
          available,
          price,
          quantity,
          target,
          protectedProductionInputQuantity,
          priorityProductionPlanRank:
            priorityProductionPlanRankByKey.has(
              `${station.stationID}:${good.typeID}`,
            )
              ? priorityProductionPlanRankByKey.get(
                  `${station.stationID}:${good.typeID}`,
                )
              : -1,
        });
      }

      const order = activeOrdersByKey.get(`${station.stationID}:${good.typeID}`) || null;
      const reorderPoint = Math.max(1, Math.round(target * 0.72));
      const neededForStock = target > 0 && quantity < reorderPoint
        ? Math.max(0, target - quantity)
        : 0;
      const replacementNeeded = Math.max(
        0,
        toPositiveInt(
          replacementByKey.get(`${station.stationID}:${good.typeID}`),
          0,
        ) - quantity,
      );
      // While a pirate faction hull still has unmet replacement demand
      // anywhere, general hub restock must not siphon shipyard stock: only
      // replacement destinations may pull the type until the demand clears.
      const generalRestockSuppressed =
        replacementNeeded <= 0 &&
        pendingReplacementTypeIDs.has(Number(good.typeID)) &&
        catalog.isPirateFactionHull(good.typeID);
      const needed = generalRestockSuppressed
        ? 0
        : Math.max(
            neededForStock,
            toPositiveInt(order && order.remainingQuantity, 0),
            replacementNeeded,
          );
      if (needed > 0) {
        const grossPriorityUnitsByClass = {
          ...(priorityUnitsByClassByKey.get(
            `${station.stationID}:${good.typeID}`,
          ) || {}),
        };
        const priorityDemandUnitsByClass = {};
        let localUnitsRemaining = quantity;
        const classNames = Object.keys(grossPriorityUnitsByClass).sort(
          (left, right) =>
            Number(right === "replacement") -
              Number(left === "replacement") ||
            left.localeCompare(right),
        );
        for (const className of classNames) {
          const grossUnits = toPositiveInt(
            grossPriorityUnitsByClass[className],
            0,
          );
          const locallyCovered = Math.min(grossUnits, localUnitsRemaining);
          localUnitsRemaining -= locallyCovered;
          priorityDemandUnitsByClass[className] =
            grossUnits - locallyCovered;
        }
        destinations.push({
          station,
          needed,
          price: Math.max(price, toFiniteNumber(order && order.price, 0)),
          quantity,
          target,
          procurementOrder: order,
          replacementNeeded,
          priorityDemandKinds: [...(priorityKindsByKey.get(
            `${station.stationID}:${good.typeID}`,
          ) || [])].sort(),
          priorityDemandClasses: [...(priorityClassesByKey.get(
            `${station.stationID}:${good.typeID}`,
          ) || [])].sort(),
          priorityDemandUnitsByClass,
          priorityItemKinds: [...(priorityItemKindsByKey.get(
            `${station.stationID}:${good.typeID}`,
          ) || [])].sort(),
          oldestPriorityDemandAtMs:
            oldestPriorityDemandByKey.get(
              `${station.stationID}:${good.typeID}`,
            ) || 0,
          priorityProductionPlanRank:
            priorityProductionPlanRankByKey.has(
              `${station.stationID}:${good.typeID}`,
            )
              ? priorityProductionPlanRankByKey.get(
                  `${station.stationID}:${good.typeID}`,
                )
              : -1,
        });
      }
      scannedRows += 1;
      if (checkpoint && scannedRows % 16 === 0) await checkpoint();
    }

    if (checkpoint) await checkpoint(true);
    sources.sort((left, right) => left.price - right.price || right.available - left.available);
    destinations.sort((left, right) => (
      Number(right.replacementNeeded > 0) - Number(left.replacementNeeded > 0) ||
      getProductionInputPlanPriorityBonus(right.priorityProductionPlanRank) -
        getProductionInputPlanPriorityBonus(left.priorityProductionPlanRank) ||
      right.replacementNeeded - left.replacementNeeded ||
      right.price - left.price ||
      right.needed - left.needed
    ));
    for (const destination of destinations.slice(0, MAX_DESTINATIONS_PER_GOOD)) {
      const destinationPlanRank = Number(
        destination.priorityProductionPlanRank,
      );
      const rankedSources = sources
        .map((source) => {
          const sourcePlanRank = Number(source.priorityProductionPlanRank);
          const borrowedPriorityInputUnits =
            Number.isInteger(destinationPlanRank) &&
            destinationPlanRank >= 0 &&
            Number.isInteger(sourcePlanRank) &&
            sourcePlanRank > destinationPlanRank
              ? toPositiveInt(source.protectedProductionInputQuantity, 0)
              : 0;
          const available =
            toPositiveInt(source.available, 0) +
            borrowedPriorityInputUnits;
          return available > 0
            ? {
                ...source,
                available,
                borrowedPriorityInputUnits,
              }
            : null;
        })
        .filter(Boolean)
        .sort((left, right) => (
          left.price - right.price ||
          right.available - left.available
        ));
      const cheapestSources = rankedSources.slice(
        0,
        MAX_SOURCES_PER_GOOD,
      );
      const routedSources = [];
      let sourcePool = cheapestSources;
      if (destination.replacementNeeded > 0) {
        const boundedSources = new Map();
        const addSource = (source) => {
          if (
            source &&
            boundedSources.size < MAX_PRIORITY_SOURCE_POOL
          ) {
            boundedSources.set(source.station.stationID, source);
          }
        };
        for (const source of rankedSources) {
          if (
            Number(source.station.systemID) ===
            Number(destination.station.systemID)
          ) {
            addSource(source);
          }
        }
        for (
          const source of rankedSources
            .filter(
              (entry) =>
                Number(entry.station.regionID) ===
                Number(destination.station.regionID),
            )
            .slice(0, MAX_PRIORITY_REGIONAL_SOURCES)
        ) {
          addSource(source);
        }
        for (
          const source of rankedSources.slice(
            0,
            MAX_PRIORITY_GLOBAL_SOURCES,
          )
        ) {
          addSource(source);
        }
        sourcePool = [...boundedSources.values()];
      }
      for (const source of sourcePool) {
        if (checkpoint) await checkpoint();
        if (source.station.stationID === destination.station.stationID) continue;
        const routeSpec = buildRouteSpec(source.station, destination.station);
        if (!routeSpec) continue;
        const jumps = routeSpec.systemIDs.length - 1;
        routedSources.push({ source, routeSpec, jumps });
      }
      routedSources.sort((left, right) => (
        destination.replacementNeeded > 0
          ? left.jumps - right.jumps ||
            left.source.price - right.source.price ||
            right.source.available - left.source.available
          : left.source.price - right.source.price ||
            right.source.available - left.source.available ||
            left.jumps - right.jumps
      ));
      for (
        const { source, routeSpec, jumps } of
        routedSources.slice(0, MAX_SOURCES_PER_GOOD)
      ) {
        const grossUnitMargin = destination.price - source.price;
        const shortageRatio = destination.needed / Math.max(1, destination.target || destination.needed);
        if (
          destination.replacementNeeded <= 0 &&
          grossUnitMargin <= 0 &&
          shortageRatio < 0.35
        ) continue;
        const indicativeQuantity = Math.max(
          1,
          Math.min(good.shipmentQuantity, source.available, destination.needed),
        );
        const estimatedGrossMargin = grossUnitMargin * indicativeQuantity;
        const travelMinutes = getEstimatedTravelMinutes(jumps);
        opportunities.push({
          good,
          sourceStation: source.station,
          destinationStation: destination.station,
          sourceAvailable: source.available,
          borrowedPriorityInputUnits:
            source.borrowedPriorityInputUnits,
          destinationNeeded: destination.needed,
          sourceUnitPrice: source.price,
          destinationUnitPrice: destination.price,
          procurementOrder: destination.procurementOrder,
          priorityDemandUnits: destination.replacementNeeded,
          priorityDemandKinds: destination.priorityDemandKinds,
          priorityDemandClasses: destination.priorityDemandClasses,
          priorityDemandUnitsByClass:
            destination.priorityDemandUnitsByClass,
          priorityItemKinds: destination.priorityItemKinds,
          oldestPriorityDemandAtMs:
            destination.oldestPriorityDemandAtMs,
          priorityProductionPlanRank:
            destination.priorityProductionPlanRank,
          routeSpec,
          jumps,
          travelMinutes,
          // Kept so a per-flight candidate can re-price the one term of the
          // score that depends on how fast the hull is, without rebuilding the
          // dozen terms that do not.
          estimatedGrossMargin,
          score:
            (estimatedGrossMargin / travelMinutes) +
            (destination.replacementNeeded > 0 ? 1_000_000_000 : 0) +
            (destination.replacementNeeded > 0 ? -(jumps * 1_000_000) : 0) +
            getProductionInputPlanPriorityBonus(
              destination.priorityProductionPlanRank,
            ) +
            (
              toPositiveInt(
                destination.priorityDemandUnitsByClass.replacement,
                0,
              ) > 0 &&
              destination.priorityItemKinds.includes("hull")
                ? 50_000_000
                : 0
            ) +
            (
              destination.oldestPriorityDemandAtMs > 0
                ? Math.min(
                    25_000_000,
                    Math.max(
                      0,
                      (simNow() - destination.oldestPriorityDemandAtMs) /
                        60_000,
                    ) * 10_000,
                  )
                : 0
            ) +
            (shortageRatio * 10_000) -
            (routeSpec.riskBand === "nullsec" ? 4_000 : routeSpec.riskBand === "lowsec" ? 2_500 : 0),
        });
        if (checkpoint) await checkpoint();
      }
    }
    if (checkpoint) await checkpoint(true);
  }
  if (checkpoint) await checkpoint();
  opportunities.sort((left, right) => right.score - left.score);
  if (checkpoint) await checkpoint();
  return opportunities;
}

function normalizeLogisticsProfile(logisticsProfile) {
  return {
    logisticsClass: String(logisticsProfile && logisticsProfile.logisticsClass || "feeder"),
    lowSecurityAccess: Boolean(logisticsProfile && logisticsProfile.lowSecurityAccess),
    capacityM3: Math.max(
      0,
      toFiniteNumber(logisticsProfile && logisticsProfile.capacityM3, 1),
    ),
    // The hauler's fitted state, when the caller resolved one. Carries the align
    // time and warp speed that price a jump, and the special holds that decide
    // how much of a given good fits.
    fittedProfile: (logisticsProfile && logisticsProfile.fittedProfile) || null,
    maximumCargoValueISK: Math.max(
      1,
      toFiniteNumber(logisticsProfile && logisticsProfile.maximumCargoValueISK, 1),
    ),
    shipmentMultiplier: Math.max(
      0.1,
      toFiniteNumber(logisticsProfile && logisticsProfile.shipmentMultiplier, 1),
    ),
    ...(typeof logisticsProfile?.allowsDomesticRoute === "function"
      ? { allowsDomesticRoute: logisticsProfile.allowsDomesticRoute } : {}),
  };
}

function routeSupportsProfile(routeSpec, logisticsProfile) {
  if (!routeSpec) return false;
  // Owner decision, 21 October 2026: all real hauler bands may travel any
  // distance and security band. Native gate/base checks and shipment escort
  // custody authorize the journey; hull bands still size and price the load.
  return ["feeder", "regional", "bulk", "secure", "trunk"].includes(logisticsProfile.logisticsClass);
}

function buildCandidateForProfile(opportunity, logisticsProfile, observe = null) {
  if (
    !opportunity ||
    !opportunity.good ||
    !routeSupportsProfile(opportunity.routeSpec, logisticsProfile)
  ) {
    observe?.(opportunity, "no reachable crew");
    return null;
  }
  const good = opportunity.good;
  // Per good: a special hold counts towards what it is legal to hold and
  // towards nothing else.
  const factionLoad = opportunity.factionLogistics ? sizeFactionLoad(opportunity, logisticsProfile) : null;
  const capacityM3 = factionLoad ? factionLoad.capacityM3 : logisticsProfile.fittedProfile
    ? fittedShipProfile.haulCapacityForTypeM3(
          logisticsProfile.fittedProfile,
          good.typeID,
        )
    : logisticsProfile.capacityM3;
  // Whole units, floored per hold rather than against the summed volume: nothing
  // rides half in the ore hold and half in the cargo hold.
  //
  // The wing is the unit that carries, not the hull: a freight wing is several
  // identical freighters, and a shipment is sized against all of their holds. It
  // is loaded into as few of them as it fits in; the rest stay docked.
  const wingHulls = factionLoad ? 1 : Math.max(1, toFiniteNumber(logisticsProfile.wingHulls, 1));
  const unitVolumeM3 = Math.max(0.000001, toFiniteNumber(good.volume, 1));
  const byCapacity = Math.floor((capacityM3 * wingHulls * HAUL_FILL_FRACTION) / unitVolumeM3);
  const maximumByVolume = !factionLoad && logisticsProfile.fittedProfile
    ? wingHulls * fittedShipProfile.maximumUnitsForTypeM3(
          logisticsProfile.fittedProfile,
          good.typeID,
          unitVolumeM3,
          { fillFraction: HAUL_FILL_FRACTION },
        )
    : byCapacity;
  // The value cap is per hull, and a wing risks one cap per freighter it sails.
  let maximumByValue = Math.floor(
    (logisticsProfile.maximumCargoValueISK * wingHulls) /
      Math.max(0.01, opportunity.sourceUnitPrice),
  );
  if (
    maximumByValue < 1 &&
    good.category === catalog.CATEGORY.SHIP &&
    toPositiveInt(opportunity.priorityDemandUnits, 0) > 0
  ) {
    // A replacement-priority hull whose unit value exceeds the profile's
    // cargo-value cap may still travel one at a time; otherwise 900M-ISK
    // faction hulls can never leave their shipyard on ordinary haulers.
    maximumByValue = 1;
  }
  const requested = Math.max(
    1,
    Math.floor(good.shipmentQuantity * logisticsProfile.shipmentMultiplier),
  );
  const quantity = factionLoad ? factionLoad.quantity : Math.max(0, Math.min(
    requested,
    opportunity.sourceAvailable,
    opportunity.destinationNeeded,
    maximumByVolume,
    maximumByValue,
  ));
  if (quantity <= 0) {
    observe?.(opportunity, opportunity.sourceAvailable <= 0 || opportunity.destinationNeeded <= 0
      ? "already claimed" : "value/hold cap");
    return null;
  }
  const cargoBaysByHull = !factionLoad && logisticsProfile.fittedProfile
    ? freightBayPlan.byHull(logisticsProfile, good, quantity,
        Math.max(1, Math.ceil(quantity / freightBayPlan.maximumUnits(logisticsProfile, good)))) : null;
  // Re-price the run for the hull that will actually fly it, and swap the one
  // score term that depended on the flat estimate. A slow freighter now loses a
  // long route to a faster industrial, which is the point of having both.
  const travelMinutes = logisticsProfile.fittedProfile
    ? getEstimatedTravelMinutes(
        opportunity.jumps,
        logisticsProfile.fittedProfile,
        opportunity.routeSpec,
      )
    : opportunity.travelMinutes;
  const estimatedGrossMargin = toFiniteNumber(opportunity.estimatedGrossMargin, 0);
  const score = travelMinutes === opportunity.travelMinutes
    ? opportunity.score
    : opportunity.score -
      (estimatedGrossMargin / Math.max(0.000001, opportunity.travelMinutes)) +
      (estimatedGrossMargin / Math.max(0.000001, travelMinutes));
  return {
    ...opportunity,
    travelMinutes,
    score,
    quantity,
    ...(factionLoad ? { cargoBays: factionLoad.cargoBays } : {}),
    ...(cargoBaysByHull ? { cargoBaysByHull } : {}),
    capacityM3,
    wingCapacityM3: capacityM3 * wingHulls,
    cargoVolume: quantity * good.volume,
    capacityUtilization:
      (quantity * good.volume) / (capacityM3 * wingHulls),
    logisticsProfile,
    routeClass: opportunity.routeSpec.routeClass,
    riskBand: opportunity.routeSpec.riskBand,
    sourceHubTier: String(opportunity.sourceStation.hubTier || "local"),
    destinationHubTier: String(
      opportunity.destinationStation.hubTier || "local",
    ),
  };
}

// Keep the concrete flight in the public selector signatures even though
// eligibility is currently determined by its normalized logistics profile.
function chooseForFlight(flight, sourceStationID, opportunities, logisticsProfile, observe = null) {
  const normalizedProfile = normalizeLogisticsProfile(logisticsProfile);
  // Opportunities arrive ordered by a hull-blind score. Re-pricing a candidate
  // for this hull can reorder them, so take the best rather than the first --
  // returning the first would compute the honest score and then discard it.
  let best = null;
  for (const opportunity of Array.isArray(opportunities) ? opportunities : []) {
    if (Number(opportunity.sourceStation.stationID) !== Number(sourceStationID)) continue;
    const candidate = buildCandidateForProfile(opportunity, normalizedProfile, observe);
    if (!candidate) continue;
    observe?.(opportunity, "usable");
    if (!normalizedProfile.fittedProfile) return candidate;
    if (!best || candidate.score > best.score) best = candidate;
  }
  return best;
}

function chooseRepositionForFlight(
  flight,
  currentStationID,
  opportunities,
  logisticsProfile,
  options = {},
) {
  const currentStation = catalog.getStation(currentStationID);
  if (!currentStation) return null;
  const normalizedProfile = normalizeLogisticsProfile(logisticsProfile);
  const sourceCounts = options.sourceCounts instanceof Map
    ? options.sourceCounts
    : new Map();
  const pickupLoads = options.pickupLoads instanceof Map ? options.pickupLoads : null;
  const maximumAtSource = Math.max(
    1,
    toPositiveInt(options.maximumAtSource, 1),
  );
  const maximumOpportunities = Math.max(
    1,
    toPositiveInt(options.maximumOpportunities, 64),
  );

  let best = null, bestHome = false;
  for (
    const opportunity of (Array.isArray(opportunities) ? opportunities : [])
      .slice(0, maximumOpportunities)
  ) {
    if (opportunity && opportunity.estateDelivery) continue;
    // Preserve dispatch urgency across needs. Compare only alternative sources
    // of the first usable station/item need, inside the existing bounded list.
    if (best && (Number(opportunity.destinationStation.stationID) !== Number(best.destinationStation.stationID) ||
        Number(opportunity.good.typeID) !== Number(best.good.typeID))) continue;
    const targetStationID = toPositiveInt(
      opportunity && opportunity.sourceStation &&
        opportunity.sourceStation.stationID,
      0,
    );
    if (!targetStationID || targetStationID === Number(currentStationID)) continue;
    if (!pickupLoads && toPositiveInt(sourceCounts.get(targetStationID), 0) >= maximumAtSource) {
      continue;
    }
    const candidate = buildCandidateForProfile(pickupLoads ? pickupLoads.get(opportunity) : opportunity, normalizedProfile, options.observe);
    if (!candidate) continue;
    const repositionRouteSpec = buildRouteSpec(
      currentStation,
      opportunity.sourceStation,
      opportunity.factionLogistics ? opportunity.factionID : 0,
    );
    if (!routeSupportsProfile(repositionRouteSpec, normalizedProfile)) {
      options.observe?.(opportunity, "no reachable crew");
      continue;
    }
    const repositionJumps = require("./livingStationTransfer").isStationTransferSpec(repositionRouteSpec)
      ? 0 : repositionRouteSpec.systemIDs.length - 1;
    const home = Boolean(normalizedProfile.allowsDomesticRoute?.(repositionRouteSpec) &&
      normalizedProfile.allowsDomesticRoute?.(candidate.routeSpec) &&
      (Number(candidate.destinationStation.stationID) === Number(currentStationID) ||
        normalizedProfile.allowsDomesticRoute?.(buildRouteSpec(candidate.destinationStation, currentStation,
          opportunity.factionLogistics ? opportunity.factionID : 0))));
    if (best && (bestHome && !home || bestHome === home &&
        best.repositionJumps + best.jumps <= repositionJumps + candidate.jumps)) continue;
    bestHome = home;
    best = {
      ...candidate,
      repositionRouteSpec,
      repositionJumps,
      repositionTravelMinutes: getEstimatedTravelMinutes(
        repositionJumps,
        normalizedProfile.fittedProfile,
        repositionRouteSpec,
      ),
    };
  }
  return best;
}

module.exports = {
  buildRouteSpec,
  planAroundDanger,
  detourSuffix,
  buildRegionalOpportunities,
  chooseForFlight,
  chooseRepositionForFlight,
  getEstimatedTravelMinutes,
  routeSupportsProfile,
  _testing: {
    buildCandidateForProfile,
    getRouteWarpSecondsForProfile,
    buildProductionInputPlanRanks,
    getProductionInputPlanPriorityBonus,
    normalizeLogisticsProfile,
    routeSpecCache,
    routeSupportsProfile,
  },
};
