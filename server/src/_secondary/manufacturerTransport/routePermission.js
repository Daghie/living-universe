"use strict";

// #275 authorizes this finite station-to-station collection corridor. It does
// not enlarge a Manufacturer's ordinary ambient operating area. The runtime
// freezes a gate-connected, faction-permitted route before it claims the ship.
function owned(flight) {
  const trip = flight?.manufacturerTrip;
  return trip?.revision === 1 && Array.isArray(trip.systemIDs) && trip.systemIDs.length > 0 &&
    (!flight.missionJourney || flight.missionJourney.ownerID === trip.id &&
      flight.missionJourney.kind === "manufacturer_research") ? trip : null;
}
function route(flight, source, target) {
  const trip = owned(flight);
  if (!trip) return null;
  const a = trip.systemIDs.indexOf(Number(source)), b = trip.systemIDs.indexOf(Number(target));
  if (a < 0 || b < 0) return null;
  return a <= b ? trip.systemIDs.slice(a, b + 1) : trip.systemIDs.slice(b, a + 1).reverse();
}
function permits(flight, systems, world) {
  if (!Array.isArray(systems) || !systems.length) return false;
  const expected = route(flight, systems[0], systems.at(-1));
  return expected?.length === systems.length && systems.every((id, i) => id === expected[i] &&
    (i === 0 || world.getStargatesForSystem(systems[i - 1]).some(gate =>
      Number(gate.destinationSolarSystemID) === Number(id))));
}
module.exports = { owned, route, permits };
