"use strict";

const root = "../../src/space/npc/ambientTraffic/";
const { createFactionResources } = require(root + "livingFactionResources");
const owners = require(root + "factionProductionOwners");
const employer = owners.EMPLOYERS.find(row => row.factionID === 500002 && row.specialty === "industry");
const NOW = 1_800_000_000_000;

function fixture(crews = 1) {
  const rows = new Map();
  const access = { active: () => true, stations: () => [],
    authorize: (owner, stationID) => owner.factionID === employer.factionID && [10, 20, 30, 40].includes(stationID),
    authorizeTransport: (owner, stationID) => owner.factionID === employer.factionID && [10, 20, 30, 40].includes(stationID) };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) =>
        [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  const catalog = { PROCUREMENT_INPUT_GOODS: [], CATEGORY: { ORE: "ore" },
    getTargetQuantity: () => 1000,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, category: "mineral",
      targetQuantity: 1000, priceAnchor: 1, volume: 1, shipmentQuantity: 1000 }) };
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_flight, stationID, offers) => {
      const row = offers.find(offer => offer.sourceStation.stationID === stationID && offer.sourceAvailable > 0 && offer.destinationNeeded > 0);
      return row ? { ...row, quantity: Math.min(5, row.sourceAvailable, row.destinationNeeded),
        cargoVolume: 5, capacityM3: 5, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
    },
    chooseRepositionForFlight: () => null,
  };
  const state = { jobs: {}, metrics: {} }, livingState = { actors: {}, flights: {} };
  for (let i = 0; i < crews; i++) {
    const flightID = `haul-${i}`, actorID = `pilot-${i}`;
    livingState.actors[actorID] = { actorID, role: "hauler" };
    livingState.flights[flightID] = { flightID, homeCorporationID: employer.corporationID,
      family: "hauler", phase: "docked", stationID: 10, actorIDs: [actorID] };
  }
  let serial = 0;
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => true, markJob: () => {}, markFlight: () => {},
    getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 100, getMaxJobsPerPulse: () => 100,
    requirements: () => [], factoryBatches: () => [],
    reportFailure: (_stage, _item, error) => { throw error; },
  };
  function credit(stationID, typeID, quantity) {
    return pool.credit({ corporationID: employer.corporationID, stationID,
      token: `fixture:${stationID}:${typeID}:${quantity}`, items: [{ typeID, quantity }] });
  }
  function request(stationID = 30, typeID = 34, remainingQuantity = 1000, demandClass = "stock") {
    return { corporationID: employer.corporationID, stationID, typeID, remainingQuantity,
      demandKind: "production_input", demandClass, outputTypeID: 99,
      demandID: `stock:${stationID}:99:${typeID}` };
  }
  function batch(stationID, productTypeID, inputs) {
    return { station: { stationID, corporationID: employer.corporationID },
      good: { typeID: productTypeID }, inputs: inputs.map(([typeID, quantity, available = quantity]) =>
        ({ typeID, quantity, availableForCandidate: available })) };
  }
  return { pool, rows, access, catalog, routePlanner, state, livingState, services, credit, request, batch };
}

module.exports = { fixture, employer, NOW };
