"use strict";
// b29 (Tidy 4 FIND-territory-refusals-planner, coordinator option A): a real cargo hauler on its own legal freight route
// may stand outside its faction's high-sec (the planner's fallback path); every other runFlight test still applies and
// every other flight keeps the current-system rule (#390).
// #605's row reaches the war table (publicRouteAllowed), so this file must attest its throwaway store first.
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

function fixture({ family = "hauler", role = "hauler" } = {}) {
  const factionID = 500001;
  const rows = data.systems.filter(r => r[1] === factionID).slice(0, 8);
  const foreign = data.systems.find(r => r[1] === 500002);
  const systems = [...rows, foreign].map(([solarSystemID, factionID, regionID]) =>
    ({ solarSystemID, factionID, regionID, security: 0.6 }));
  const ids = rows.map(r => r[0]), outside = foreign[0];
  // Home high-sec ids[0..3]; the only gate path ids[0] -> ids[2] that is not ids[1] runs through the foreign system.
  const links = [[ids[0], ids[1]], [ids[1], ids[2]], [ids[0], outside], [outside, ids[2]],
    [ids[2], ids[3]], [ids[4], ids[5]], [ids[6], ids[7]]];
  const stations = ids.map((solarSystemID, i) => ({ stationID: 100 + i, solarSystemID, corporationID: 99 }));
  stations.push({ stationID: 200, solarSystemID: outside, corporationID: 99 });
  const worldData = { getSolarSystems: () => systems, getStations: () => stations,
    getStationFactionID: () => factionID,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const corporation = { corporationID: 10, factionID, specialty: "logistics", families: ["hauler", "convoy", "miner"] };
  const policy = { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8,
    hosting: stations.map(s => ({ corporationID: 10, stationID: s.stationID, ownerCorporationID: 99, reason: "Authorized base" })) };
  const base = { stationID: 100, systemID: ids[0], operatingSystemIDs: ids.slice(0, 4) };
  const state = { corporateTerritories: { rules: policy, corporations: [{ ...corporation, bases: [base] }] },
    actors: { a1: { actorID: "a1", role } } };
  // The planner's fallback freight route: home -> foreign high-sec -> home (no own-high-sec path was asked for here).
  const route = { routeID: "living_faction_500001_100_102", systemIDs: [ids[0], outside, ids[2]] };
  const flight = { flightID: "f1", family, actorIDs: ["a1"], routeID: route.routeID, homeCorporationID: 10,
    operationalBaseStationID: 100, currentSystemID: outside };
  return { ids, outside, worldData, state, route, flight };
}

function tick(x, recover = undefined) {
  const seen = { ran: 0, held: 0 };
  population.runFlight(x.state, x.flight, x.route, x.worldData, 100, () => seen.ran++, () => seen.held++, recover);
  return seen;
}

test("hauler on its fallback freight route, standing in another empire's high-sec on that path: runs, not held", () => {
  const x = fixture();
  assert.equal(population.allowsRoute(x.state, x.flight, x.route, x.worldData), true, "allowsRoute already accepts it");
  const seen = tick(x);
  assert.deepEqual(seen, { ran: 1, held: 0 });
  assert.notEqual(x.flight.lastError, "EMPIRE_TERRITORY_ROUTE_REFUSED");
  assert.equal(x.flight.territoryRefusals, undefined);
});

test("the same hauler standing OFF its path is still held (current system must be on the route)", () => {
  const x = fixture();
  x.flight.currentSystemID = x.ids[5];
  const seen = tick(x);
  assert.deepEqual(seen, { ran: 0, held: 1 });
  assert.equal(x.flight.lastError, "EMPIRE_TERRITORY_ROUTE_REFUSED");
});

test("hauler at home on the same route runs (unchanged)", () => {
  const x = fixture();
  x.flight.currentSystemID = x.ids[0];
  assert.deepEqual(tick(x), { ran: 1, held: 0 });
});

test("#390 unchanged: police, combat and miner flights standing in the same foreign system are held", () => {
  for (const family of ["police", "combat", "miner"]) {
    const x = fixture({ family, role: family === "miner" ? "miner" : "pilot" });
    const seen = tick(x);
    assert.deepEqual(seen, { ran: 0, held: 1 }, family);
    assert.equal(x.flight.lastError, "EMPIRE_TERRITORY_ROUTE_REFUSED", family);
  }
});

test("#390 unchanged: a hauler-family wing whose first pilot is not a hauler is held abroad", () => {
  const x = fixture({ family: "convoy", role: "pilot" });
  assert.deepEqual(tick(x), { ran: 0, held: 1 });
});

test("a hauler whose dynamic route or journey is not allowed is still held abroad", () => {
  const x = fixture();
  x.flight.dynamicRouteSpec = { systemIDs: [x.ids[0], x.ids[2]] };   // no gate between them: not physical
  assert.deepEqual(tick(x), { ran: 0, held: 1 });
});

test("held hauler abroad off its path still goes home after the refusal limit (#390 recovery kept)", () => {
  const x = fixture();
  x.flight.currentSystemID = x.ids[5];
  let homed = 0;
  const recover = { log: () => {}, goHome: () => { homed++; return true; } };
  for (let i = 0; i < population.TERRITORY_REFUSAL_LIMIT; i++) tick(x, recover);
  assert.equal(homed, 1);
});

test("a hauler in another empire's system OFF its path logs 'failed: off-path' (the hold skips the current-system test for haulers)", () => {
  const x = fixture();
  const [, other] = data.systems.filter(r => r[1] === 500002);
  x.worldData.getSolarSystems().push({ solarSystemID: other[0], factionID: 500002, regionID: other[2], security: 0.6 });
  x.flight.currentSystemID = other[0];
  const lines = [];
  const seen = tick(x, { log: (line, _flight, _nowMs, reason) => lines.push({ line, reason }) });
  assert.deepEqual(seen, { ran: 0, held: 1 });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].reason, "off-path");
  assert.match(lines[0].line, /failed: off-path,/);
});

test("kill -9 mid-trip: the saved hauler and world state reloaded from JSON resume abroad (not held)", () => {
  const x = fixture();
  const saved = JSON.parse(JSON.stringify({ state: x.state, flight: x.flight, route: x.route }));
  const y = { ...x, state: saved.state, flight: saved.flight, route: saved.route };
  assert.deepEqual(tick(y), { ran: 1, held: 0 });
});

test("the hauler's shipment escort on the same fallback path abroad runs too (existing shipment-escort rule, R7 row 6)", () => {
  const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
  const escortCorp = EMPLOYERS.find(row => row.factionID === 500001 && row.specialty === "escort");
  assert.ok(escortCorp, "an empire escort corporation exists for the faction");
  const x = fixture();
  const corp = x.state.corporateTerritories.corporations[0];
  x.state.corporateTerritories.corporations.push({ ...corp, corporationID: escortCorp.corporationID,
    specialty: "escort", families: ["escort", "convoy"], bases: corp.bases.map(b => ({ ...b })) });
  for (const row of x.state.corporateTerritories.rules.hosting.slice()) {
    x.state.corporateTerritories.rules.hosting.push({ ...row, corporationID: escortCorp.corporationID });
  }
  const escort = { flightID: "e1", family: "escort", actorIDs: ["g1"], routeID: "escort_home",
    homeCorporationID: escortCorp.corporationID, operationalBaseStationID: 100, currentSystemID: x.outside,
    missionJourney: { kind: "shipment_escort", systemIDs: x.route.systemIDs.slice(), cursor: 1 } };
  const ranHauler = tick(x), seen = { ran: 0, held: 0 };
  population.runFlight(x.state, escort, { routeID: "escort_home", systemIDs: [x.ids[0]] }, x.worldData, 100,
    () => seen.ran++, () => seen.held++);
  assert.deepEqual(ranHauler, { ran: 1, held: 0 }, "hauler runs");
  assert.deepEqual(seen, { ran: 1, held: 0 }, "its escort runs with it, not held / not sent home");
  // Released from the escort job (no shipment journey) and still abroad: #390 holds it as before.
  delete escort.missionJourney;
  const after = { ran: 0, held: 0 };
  population.runFlight(x.state, escort, { routeID: "escort_home", systemIDs: [x.ids[0]] }, x.worldData, 160_000,
    () => after.ran++, () => after.held++);
  assert.deepEqual(after, { ran: 0, held: 1 }, "an escort no longer escorting is held abroad (#390)");
  // A traffic escort (help call, not a shipment journey) standing abroad keeps #390 too.
  escort.missionJourney = { kind: "traffic_escort", systemIDs: x.route.systemIDs.slice(), cursor: 1 };
  const traffic = { ran: 0, held: 0 };
  population.runFlight(x.state, escort, { routeID: "escort_home", systemIDs: [x.ids[0]] }, x.worldData, 220_000,
    () => traffic.ran++, () => traffic.held++);
  assert.deepEqual(traffic, { ran: 0, held: 1 }, "a traffic escort abroad is held (#390)");
});

// #605 (b30 gate run 3 world red 'reservation and runFlight agree'): the exception above is for freight routes. A PLAIN
// pick-up (collectionJobID, no escorted / trade mark) is booked by reserve() only inside own high-sec
// (collectionRouteFlyable), so runFlight holds its hauler abroad as before 11fe0d130. Escorted and trade pick-ups keep
// their own rule (escortedCollectionRuns): crossFactionTradeFlow593 'route admission + runFlight' and the escorted rows.
test("#605: a cargo hauler on a PLAIN pick-up route standing in another empire's high-sec is held; on its freight route it runs", t => {
  const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
  const corp = EMPLOYERS.find(row => row.factionID === 500001 && row.specialty === "industry");
  assert.ok(corp, "an empire industry (hauler) corporation exists for the faction");
  // The pick-up route's own admission (publicRouteAllowed) asks the war table: none here, and no store is opened.
  const wars = require("../src/services/corporation/warRuntimeState");
  const listWars = wars.listWarsForOwner;
  wars.listWarsForOwner = () => [];
  t.after(() => { wars.listWarsForOwner = listWars; });
  const factionID = 500001;
  const rows = data.systems.filter(r => r[1] === factionID).slice(0, 3);
  const foreign = data.systems.find(r => r[1] === 500002);
  const systems = [...rows, foreign].map(([solarSystemID, factionID, regionID]) =>
    ({ solarSystemID, factionID, regionID, security: 0.6 }));
  const ids = rows.map(r => r[0]), outside = foreign[0];
  const links = [[ids[0], ids[1]], [ids[1], ids[2]], [ids[0], outside], [outside, ids[2]]];
  const stations = [{ stationID: 60000100, solarSystemID: ids[0], corporationID: corp.corporationID },
    { stationID: 60000102, solarSystemID: ids[2], corporationID: corp.corporationID }];
  const world = { getSolarSystems: () => systems, getStations: () => stations, getStationFactionID: () => factionID,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const policy = { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8, hosting: [] };
  const base = { stationID: 60000100, systemID: ids[0], operatingSystemIDs: ids.slice() };
  const state = { corporateTerritories: { rules: policy, corporations: [{ corporationID: corp.corporationID, factionID,
    specialty: "industry", families: ["hauler", "convoy"], bases: [base] }] }, actors: { c1: { actorID: "c1", role: "hauler" } } };
  const jobID = "station-collection:b30-plain";
  const systemIDs = [ids[0], outside, ids[2]], endpointStationIDs = [60000100, 60000102];
  const pickup = { routeID: "station_collection_b30-plain", collectionJobID: jobID, systemIDs, endpointStationIDs };
  const freight = { routeID: "living_faction_500001_60000100_60000102", systemIDs, endpointStationIDs };
  const hauler = extra => ({ flightID: "h1", family: "hauler", actorIDs: ["c1"], homeCorporationID: corp.corporationID,
    operationalBaseStationID: 60000100, currentSystemID: outside, ...extra });
  const run = (flight, route, recover) => {
    const seen = { ran: 0, held: 0 };
    population.runFlight(state, flight, route, world, 100, () => seen.ran++, () => seen.held++, recover);
    return seen;
  };
  // The guards: the pick-up route itself is admitted (so a hold below is the territory rule), reserve refuses it.
  assert.equal(population.allowsRoute(state, hauler({ freightJobID: jobID }), pickup, world), true, "pick-up route admitted");
  assert.equal(population.collectionRouteFlyable(state, hauler({ freightJobID: jobID }), pickup, world), false,
    "reserve refuses it: not all own high-sec");
  const reasons = [], recover = { log: (_line, _flight, _atMs, reason) => reasons.push(reason), goHome: () => false };
  const onPickup = hauler({ freightJobID: jobID, routeID: pickup.routeID, dynamicRouteSpec: pickup });
  assert.deepEqual(run(onPickup, pickup, recover), { ran: 0, held: 1 }, "plain pick-up abroad: held, as reserve refuses it");
  assert.equal(onPickup.lastError, "EMPIRE_TERRITORY_ROUTE_REFUSED");
  assert.deepEqual(reasons, ["current-system-outside-faction"], "the log names the test that held it");
  // The mark on the flight's dynamicRouteSpec alone also turns the exception off.
  assert.deepEqual(run(hauler({ freightJobID: jobID, routeID: freight.routeID, dynamicRouteSpec: pickup }), freight),
    { ran: 0, held: 1 }, "pick-up mark on dynamicRouteSpec only: held");
  // The same hauler on its legal freight route through the same system runs (11fe0d130 kept).
  assert.deepEqual(run(hauler({ routeID: freight.routeID }), freight), { ran: 1, held: 0 }, "freight route abroad: runs");
});
