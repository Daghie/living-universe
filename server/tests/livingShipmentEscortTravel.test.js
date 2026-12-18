"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const territory = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
const geography = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
const employers = require("../src/services/corporation/empireEmployers");

function fixture() {
  const employer = employers.forSpecialty(500001, "escort");
  const rows = geography.systems.filter(r => r[1] === employer.factionID).slice(0, 6);
  const foreign = geography.systems.find(r => r[1] === 500002);
  const ids = rows.map(r => r[0]), outside = foreign[0];
  const systems = [...rows, foreign].map(([solarSystemID, factionID, regionID]) =>
    ({ solarSystemID, factionID, regionID, security: 0.6 }));
  const links = ids.slice(1).map((id, i) => [ids[i], id]);
  links.push([ids[0], outside], [outside, ids.at(-1)]);
  const station = { stationID: 100, solarSystemID: ids[0], corporationID: employer.corporationID };
  const world = { getSolarSystems: () => systems, getStationByID: id => id === 100 ? station : null,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationFactionID: () => employer.factionID,
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const base = { stationID: 100, systemID: ids[0], operatingSystemIDs: ids.slice(0, 2) };
  const state = { corporateTerritories: { rules: { empireTerritoryRevision: 1 },
    corporations: [{ ...employer, bases: [base] }] } };
  const flight = { family: "escort", homeCorporationID: employer.corporationID, operationalBaseStationID: 100,
    currentSystemID: ids[0] };
  return { ids, outside, world, state, flight, station };
}

test("distant shipment escorts use real gates across faction boundaries through every mission entry and return", () => {
  const { state, flight, ids, outside, world } = fixture();
  const fallback = () => [ids[0], outside, ids.at(-1)];
  assert.equal(territory.pathFor(state, flight, ids[0], ids.at(-1), world, fallback, "traffic_escort"), null);
  assert.deepEqual(territory.pathFor(state, flight, ids[0], ids.at(-1), world, fallback, "shipment_escort"), fallback());
  assert.equal(territory.allowsMissionRoute(state, flight, ids, world, "shipment_escort"), true);
  assert.equal(territory.allowsMissionRoute(state, flight, ids, world, "security_response"), false);
  let ran = 0, held = 0;
  flight.missionJourney = { kind: "shipment_escort", systemIDs: ids };
  for (const systemID of ids) {
    flight.currentSystemID = systemID;
    territory.runFlight(state, flight, { systemIDs: ids.slice(0, 2) }, world, 1, () => ran++, () => held++);
  }
  assert.equal(ran, ids.length); assert.equal(held, 0);
  assert.deepEqual(territory.pathFor(state, flight, ids.at(-1), ids[0], world,
    () => [ids.at(-1), outside, ids[0]], "shipment_escort"), [ids.at(-1), outside, ids[0]]);
});

// Owner decision, 21 October 2026: shipment escorts follow haulers outside home space.
test("shipment escorts admit foreign and lowsec gates but reject broken gates and invalid home bases", () => {
  const { state, flight, ids, outside, world, station } = fixture();
  assert.equal(territory.allowsMissionRoute(state, flight, [ids[0], outside], world, "shipment_escort"), true);
  assert.equal(territory.allowsMissionRoute(state, flight, [ids[0], ids.at(-1)], world, "shipment_escort"), false);
  world.getSolarSystems().find(s => s.solarSystemID === ids[2]).security = 0.3;
  assert.equal(territory.allowsMissionRoute(state, flight, ids, world, "shipment_escort"), true);
  station.corporationID = 999;
  assert.equal(territory.allowsMissionRoute(state, flight, ids.slice(0, 2), world, "shipment_escort"), false);
});

test("police and defence wings receive no shipment-area exception", () => {
  for (const specialty of ["patrol", "defence"]) {
    const { state, flight, ids, world } = fixture();
    const employer = employers.forSpecialty(500001, specialty);
    state.corporateTerritories.corporations[0].corporationID = employer.corporationID;
    flight.homeCorporationID = employer.corporationID; flight.family = specialty;
    assert.equal(territory.allowsMissionRoute(state, flight, ids, world, "shipment_escort"), false);
  }
});

test("pirate shipment travel keeps real gate and home-base validation at every scheduled entry", () => {
  const { state, flight, ids, world } = fixture();
  const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.pirate);
  state.corporateTerritories.corporations[0].corporationID = owner.corporationID;
  delete state.corporateTerritories.corporations[0].specialty;
  flight.homeCorporationID = owner.corporationID; flight.family = "convoy"; flight.roleSequence = ["escort"];
  assert.deepEqual(territory.pathFor(state, flight, ids[0], ids.at(-1), world, () => ids, "shipment_escort"), ids);
  flight.missionJourney = { kind: "shipment_escort", systemIDs: [ids[0], ids.at(-1)] };
  let ran = 0, held = 0;
  territory.runFlight(state, flight, { systemIDs: ids.slice(0, 2) }, world, 1, () => ran++, () => held++);
  assert.equal(ran, 0); assert.equal(held, 1); assert.equal(flight.lastError, "SHIPMENT_ESCORT_ROUTE_REFUSED");
});
