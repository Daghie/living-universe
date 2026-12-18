"use strict";

const escorts = require("./shipmentEscort");
const itemKey = (row, stationID) => `${row.factionID}:${stationID}:${row.good.typeID}`;

// A pass-local forecast, never cargo custody. Index offers once; reservations
// update only offers sharing that faction's source stock or destination demand.
function createFreightPickupLoads({ opportunities, livingState, routePlanner,
  employerOf, hasCargoHauler, getDockedStationID, getFlightLogisticsProfile,
  allowsRoute, reportFailure, selectLoad = (_flight, rows, choose) => choose(rows), loadSelected = () => {},
  flights = Object.values(livingState.flights || {}), deferForecast = false, observe = null }) {
  const remaining = new Map(), atSource = new Map(), bySource = new Map(), byDestination = new Map();
  const sourceClaims = new Map(), destinationClaims = new Map(), claims = new Map();
  function append(index, key, row) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(row);
  }
  for (const offer of opportunities) {
    const view = { ...offer };
    const source = itemKey(offer, offer.sourceStation.stationID);
    const destination = itemKey(offer, offer.destinationStation.stationID);
    const row = { offer, view, source, destination };
    remaining.set(offer, view);
    append(atSource, `${offer.factionID}:${offer.sourceStation.stationID}`, view);
    append(bySource, source, row); append(byDestination, destination, row);
  }
  function refresh(source, destination) {
    for (const row of new Set([...(bySource.get(source) || []), ...(byDestination.get(destination) || [])])) {
      row.view.sourceAvailable = Math.max(0, row.offer.sourceAvailable - (sourceClaims.get(row.source) || 0));
      row.view.destinationNeeded = Math.max(0, row.offer.destinationNeeded - (destinationClaims.get(row.destination) || 0));
      row.view.factoryInputNeeded = Math.max(0, (row.offer.factoryInputNeeded || 0) - (destinationClaims.get(row.destination) || 0));
    }
  }
  function release(flight) {
    const old = claims.get(flight.flightID);
    if (!old) return;
    claims.delete(flight.flightID);
    sourceClaims.set(old.source, sourceClaims.get(old.source) - old.quantity);
    destinationClaims.set(old.destination, destinationClaims.get(old.destination) - old.quantity);
    refresh(old.source, old.destination);
  }
  function reserve(flight, candidate) {
    if (!(candidate?.quantity > 0)) return;
    release(flight);
    const source = itemKey(candidate, candidate.sourceStation.stationID);
    const destination = itemKey(candidate, candidate.destinationStation.stationID);
    claims.set(flight.flightID, { source, destination, quantity: candidate.quantity });
    sourceClaims.set(source, (sourceClaims.get(source) || 0) + candidate.quantity);
    destinationClaims.set(destination, (destinationClaims.get(destination) || 0) + candidate.quantity);
    refresh(source, destination);
  }
  // One waiting load is one positive chooseForFlight quantity, using exactly
  // its remaining lendable stock, unmet demand, trip size, hold and value caps.
  // Taking that forecast quantity once prevents duplicate offers from counting
  // the same stock or demand again; a partial final trip is still one load.
  function takeWaitingLoad(flight, stationID, rows) {
    const profile = getFlightLogisticsProfile(flight);
    let candidate = selectLoad(flight, rows, offers => routePlanner.chooseForFlight(flight, stationID, offers, profile, observe));
    if (candidate?.quantity > 0 && !allowsRoute(flight, candidate.routeSpec)) {
      candidate = selectLoad(flight, rows.filter(row => allowsRoute(flight, row.routeSpec)),
        offers => routePlanner.chooseForFlight(flight, stationID, offers, profile, observe));
    }
    if (candidate?.quantity > 0) { reserve(flight, candidate); loadSelected(flight, candidate); }
  }
  const docked = [], approaching = [];
  for (const flight of flights) {
    if (flight.retirementOperationID || flight.freightJobID || flight.shipmentEscort && !flight.shipmentEscort.pickupStationID ||
        !hasCargoHauler(flight, livingState)) continue;
    if (flight.freightReposition?.status === "enroute") approaching.push(flight);
    else if (flight.phase === "docked" && !flight.freightReposition) docked.push(flight);
  }
  const order = (a, b) => String(a.flightID).localeCompare(String(b.flightID));
  // Crews already at the dock get first use of its goods. Each approaching crew
  // then takes at most one future load, with its own profile and route rights.
  const waiting = [...docked.sort(order), ...approaching.sort(order)];
  function forecast(accept = () => true) {
  for (const flight of waiting) {
    try {
      if (claims.has(flight.flightID) || flight.freightJobID || flight.shipmentEscort && !flight.shipmentEscort.pickupStationID || flight.retirementOperationID) continue;
      const employer = employerOf(flight.homeCorporationID);
      const stationID = flight.freightReposition?.targetStationID || getDockedStationID(flight);
      const rows = employer && atSource.get(`${employer.factionID}:${stationID}`)?.filter(row => accept(row) && escorts.pickupOffer(flight, row));
      if (rows?.length) takeWaitingLoad(flight, stationID, rows);
    } catch (error) { reportFailure(flight, error); }
  }
  }
  if (!deferForecast) forecast();
  return {
    remaining, reserve, release, forecast,
    loaded(flight, candidate) {
      // Real loading already reduced the original offers. Replace this crew's
      // forecast with that debit instead of subtracting the same load twice.
      release(flight);
      refresh(itemKey(candidate, candidate.sourceStation.stationID),
        itemKey(candidate, candidate.destinationStation.stationID));
    },
  };
}

module.exports = { createFreightPickupLoads };
