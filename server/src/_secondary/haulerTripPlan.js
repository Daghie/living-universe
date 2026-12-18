"use strict";

// Describe a complete work trip using the shared #292/#299 home boundary.
// Route construction uses the existing station-pair cache, never a search per
// flight tick. Only the selected pickup/delivery and its return are retained.
function createHaulerTripPlan({ state, territory, world, catalog, routePlanner, route }) {
  function returnFrom(flight, stationID, homeStationID) {
    const source = catalog.getStation(stationID), home = catalog.getStation(homeStationID);
    return source && home ? routePlanner.buildRouteSpec(source, home, flight.homeFactionID) : null;
  }
  function describe(flight, cargo) {
    if (!cargo) return null;
    const living = state(), plan = territory.planFor(living), base = plan.baseFor(flight);
    if (!base) return null;
    const space = territory.freightScope(living, world, plan);
    const outbound = cargo.routeSpec || route(flight.routeID);
    const delivery = cargo.deliveryRouteSpec || outbound;
    const departure = catalog.getStation(cargo.sourceStationID);
    const destination = catalog.getStation(cargo.destinationStationID);
    if (!outbound || !departure || !destination) return null;
    const originHome = space.domestic(flight, { systemIDs: [departure.systemID] });
    const home = originHome ? departure : catalog.getStation(base.stationID);
    if (!home) return null;
    const returnRouteSpec = destination.stationID === home.stationID ? null :
      returnFrom(flight, destination.stationID, home.stationID);
    const requiresEscort = !space.domestic(flight, outbound) || !space.domestic(flight, delivery) ||
      Boolean(returnRouteSpec && !space.domestic(flight, returnRouteSpec));
    return { requiresEscort, sourceStationID: home.stationID, sourceSystemID: home.systemID,
      sourceNodeIndex: 0, returnRouteSpec,
      ...(cargo.reposition ? { pickupStationID: cargo.pickupStationID,
        hintedDestinationStationID: cargo.destinationStationID, hintedTypeID: cargo.typeID,
        ...(Object.hasOwn(cargo, "factionLogistics") ? { factionLogistics: cargo.factionLogistics === true } : {}) } : {}) };
  }
  return { describe, returnFrom };
}

module.exports = { createHaulerTripPlan };
