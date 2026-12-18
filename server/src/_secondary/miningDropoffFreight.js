"use strict";

const { requestClass } = require("./freightDispatchOrder");
const { CLASSES } = require("./factionDeliveryQueue");

// Active holdings are a separate, small row group, never the custody history.
// Requests are indexed once per planning pass; only real freight can release a
// holding. Production/refining at the drop-off station remains unauthorized.
function opportunities({ pool, access, catalog, routePlanner, stationTransfer, requirements, reprocessing, efficiency, reportFailure, state = {}, limit = 32 }) {
  const owners = require("../modApi").factionProductionOwners;
  const refining = require("../modApi").livingEconomyReprocessing;
  const factories = new Map();
  for (const request of requirements) {
    try {
      const employer = owners.getEmployer(request.corporationID);
      if (!employer?.pirate || request.demandKind !== "production_input" || !(request.remainingQuantity > 0) ||
          !access.authorize(employer, Number(request.stationID))) continue;
      const key = `${employer.factionID}:${request.stationID}`;
      const factory = factories.get(key) || { employer, stationID: Number(request.stationID), minerals: new Map() };
      const typeID = Number(request.typeID), importance = requestClass(request), previous = factory.minerals.get(typeID);
      if (!previous || CLASSES[importance] < CLASSES[previous]) factory.minerals.set(typeID, importance);
      factories.set(key, factory);
    } catch (error) { reportFailure("factionFreightPlanning", request, error); }
  }
  if (!factories.size) return [];
  const result = [];
  const holdings = pool.listMiningDropoffs?.() || [];
  const start = Number(state.miningDropoffPlanningCursor || 0) % Math.max(1, holdings.length);
  let pairs = 0;
  for (let visited = 0; visited < Math.min(64, holdings.length); visited++) {
    // Keep a holding's factory scan together. At today's eleven authorized
    // pirate factories this stays inside the pair cap and avoids repeatedly
    // skipping the last factories for a holding at a planning boundary.
    if (pairs > 0 && pairs + factories.size > 256) return result;
    const holding = holdings[(start + visited) % holdings.length];
    state.miningDropoffPlanningCursor = (start + visited + 1) % holdings.length;
    try {
      if (result.length >= limit) break;
      const sourceStation = catalog.getStation(holding.stationID), good = catalog.getGood(holding.typeID);
      if (!sourceStation || !good) continue;
      for (const factory of factories.values()) {
        if (++pairs > 256) return result;
        if (factory.employer.factionID !== holding.factionID) continue;
        try {
          const portion = refining.describeOrePortion(reprocessing, holding.typeID, efficiency(factory.stationID));
          const supplied = portion && [...portion.perPortion].filter(([typeID, quantity]) => quantity > 0 && factory.minerals.has(typeID));
          if (!supplied?.length) continue;
          const deliveryClass = supplied.map(([typeID]) => factory.minerals.get(typeID))
            .reduce((best, importance) => CLASSES[importance] < CLASSES[best] ? importance : best, "reserve");
          const destinationStation = catalog.getStation(factory.stationID);
          const routeSpec = destinationStation && routePlanner.buildRouteSpec(sourceStation, destinationStation, holding.factionID);
          if (!routeSpec) continue;
          const jumps = stationTransfer.isStationTransferSpec(routeSpec)
            ? 0 : Math.max(0, routeSpec.systemIDs.length - 1);
          result.push({ factionLogistics: true, miningDropoff: true, deliveryClass, dropoffCorporationID: holding.corporationID,
            factionID: holding.factionID, corporationID: factory.employer.corporationID,
            sourceStation, destinationStation, good, routeSpec, jumps,
            sourceAvailable: holding.available, destinationNeeded: holding.available,
            sourceUnitPrice: good.priceAnchor || 1, travelMinutes: routePlanner.getEstimatedTravelMinutes(jumps),
            score: 1, stockOnly: true });
          if (result.length >= limit) break;
        } catch (error) { reportFailure("factionFreightPlanning", `${holding.stationID}:${holding.typeID}->${factory.stationID}`, error); }
      }
    } catch (error) { reportFailure("factionFreightPlanning", holding, error); }
  }
  return result;
}

module.exports = { opportunities };
