"use strict";

// One synchronous planning slice. Crews with the same base and authored travel
// policy share a permission check; busy crews still establish legal reach. This
// is not a forecast of free crews, cargo capacity or empty pickup trips.
function createFreightSourceReach({ livingState, employerOf, hasCargoHauler,
  getFlightLogisticsProfile, allowsRoute, domestic, routeSupportsProfile, reportFailure }) {
  const groups = new Map(), byFaction = new Map(), answers = new WeakMap();
  for (const flight of Object.values(livingState.flights || {})) {
    if (flight.retirementOperationID || !hasCargoHauler(flight, livingState)) continue;
    const employer = employerOf(flight.homeCorporationID);
    if (!employer) continue;
    const authored = flight.logisticsProfile || {};
    const key = `${flight.homeCorporationID}:${flight.operationalBaseStationID}:${authored.logisticsClass || "feeder"}:${authored.lowSecurityAccess === true}`;
    if (groups.has(key)) continue;
    groups.set(key, null);
    try {
      const profile = { ...getFlightLogisticsProfile(flight),
        allowsDomesticRoute: route => domestic(flight, route) };
      const group = { flight, profile };
      groups.set(key, group);
      if (!byFaction.has(employer.factionID)) byFaction.set(employer.factionID, []);
      byFaction.get(employer.factionID).push(group);
    } catch (error) { reportFailure(flight, error); }
  }
  const canHaul = (route, factionID) => {
    let byOwner = answers.get(route);
    if (!byOwner) answers.set(route, byOwner = new Map());
    if (!byOwner.has(factionID)) byOwner.set(factionID, (byFaction.get(factionID) || []).some(group => {
      try { return allowsRoute(group.flight, route) && routeSupportsProfile(route, group.profile); }
      catch (error) { reportFailure(group.flight, error); return false; }
    }));
    return byOwner.get(factionID);
  };
  const homeAnswers = new WeakMap();
  canHaul.domestic = (route, factionID) => {
    let owners = homeAnswers.get(route);
    if (!owners) homeAnswers.set(route, owners = new Map());
    if (!owners.has(factionID)) owners.set(factionID,
      (byFaction.get(factionID) || []).some(group => domestic(group.flight, route)));
    return owners.get(factionID);
  };
  return canHaul;
}

module.exports = { createFreightSourceReach };
