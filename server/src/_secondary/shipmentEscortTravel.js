"use strict";

// Shipment escorts share the hauler's physical gate reach. The escort's home
// base must remain authorized; police, defence and other journeys keep their area.
function createShipmentEscortTravel(d) {
  const owns = (flight, kind) => kind === "shipment_escort" && d.employer(flight)?.specialty === "escort";
  function permits(flight, systemIDs) {
    const plan = d.plan(), base = plan.baseFor(flight);
    const corporation = plan.corporation(flight.homeCorporationID);
    if (!base || !corporation || !Array.isArray(systemIDs) || !systemIDs.length ||
        !d.allowsHome(flight, base)) return false;
    const authority = d.authority();
    return systemIDs.every((id, i) => authority.graph.has(Number(id)) &&
      (!i || authority.graph.get(Number(systemIDs[i - 1]))?.includes(Number(id))));
  }
  function path(flight, source, target, fallback) {
    const shortest = fallback();
    return permits(flight, shortest) ? shortest : null;
  }
  return { owns, permits, path };
}

module.exports = { createShipmentEscortTravel };
