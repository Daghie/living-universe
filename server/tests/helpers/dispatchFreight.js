"use strict";

const { fixture: factoryFixture, NOW } = require("./factoryFreight");
const owners = require("../../src/space/npc/ambientTraffic/factionProductionOwners");
const { createFactionResources } = require("../../src/space/npc/ambientTraffic/livingFactionResources");
const early = owners.EMPLOYERS.find(row => row.factionID === 500001 && row.specialty === "industry");
const late = owners.EMPLOYERS.find(row => row.factionID === 500002 && row.specialty === "industry");

// Short controlled routes and the native coordinator/stock ledger. The four
// addresses mirror logistics-mtm's two-faction, one-slot counterexample.
function fixture() {
  const f = factoryFixture(0), bases = [];
  for (const [owner, stations] of [[early, [10, 20]], [late, [30, 40]]]) {
    for (const stationID of stations) bases.push({ stationID, systemID: stationID,
      corporationID: owner.corporationID, factionID: owner.factionID,
      working: { 34: 100 }, quantities: { 34: 1000 } });
  }
  f.access.authorize = f.access.authorizeTransport = (owner, stationID) =>
    bases.some(base => base.factionID === owner.factionID && base.stationID === stationID);
  f.pool = createFactionResources({
    read: id => {
      if (f.rows.has(id)) return structuredClone(f.rows.get(id));
      const children = [...f.rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) =>
        [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { f.rows.set(id, structuredClone(value)); return true; },
    remove: id => f.rows.delete(id), flush: () => {}, ...f.access,
  });
  f.services.getLedger = () => ({ factionResources: f.pool, factionAccess: f.access });
  f.state.mineralReservePolicy = { revision: 2, factions: [early, late].map(owner =>
    ({ factionID: owner.factionID, bases: bases.filter(base => base.factionID === owner.factionID) })) };
  f.catalog.getReserveTargetQuantity = () => 1000;
  f.catalog.getTargetQuantity = station => station.mineralReserveTargets?.[34] ?? 1000;
  f.services.getMaxJobsPerPulse = () => 1;
  f.services.resolveFit = () => null;
  const requests = [];
  f.services.requirements = () => requests;
  function crew(id, owner, stationID) {
    f.livingState.actors[id] = { actorID: id, role: "hauler", stockDrawn: true, stockReservationID: `issue:${id}` };
    f.livingState.flights[id] = { flightID: id, homeCorporationID: owner.corporationID,
      family: "hauler", phase: "docked", stationID, actorIDs: [id] };
  }
  function credit(owner, stationID, typeID, quantity) {
    return f.pool.credit({ corporationID: owner.corporationID, stationID,
      token: `dispatch:${stationID}:${typeID}:${quantity}`, items: [{ typeID, quantity }] });
  }
  function request(owner, stationID, typeID, demandClass, demandKind = "replacement", quantity = 5) {
    requests.push({ corporationID: owner.corporationID, stationID, typeID, remainingQuantity: quantity,
      demandClass, demandKind, outputTypeID: 99, demandID: `dispatch:${stationID}:${typeID}` });
  }
  crew("a", early, 10); crew("b", late, 30);
  return { ...f, bases, requests, crew, credit, request };
}

module.exports = { fixture, early, late, NOW };
