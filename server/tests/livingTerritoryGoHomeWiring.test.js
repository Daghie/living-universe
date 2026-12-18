"use strict";
// b22 B3 (#390) runtime call-site: the runtime must hand the refused-route path a goHome that is the
// livingTerritoryGoHome one. Real runtime, real runFlight refusal logic (driven with an empire fixture);
// the go-home factory is spied through the require cache. Mutant: drop the `recover` argument -> RED.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ambient = path.join(__dirname, "..", "src/space/npc/ambientTraffic");
const goHomeModule = require(path.join(ambient, "livingTerritoryGoHome"));
const population = require(path.join(ambient, "livingTerritorialPopulation"));
const data = require(path.join(ambient, "empireTerritoryAuthority.json"));
const { planTerritories } = require(path.join(ambient, "livingTerritoryPlan"));
const world = require("./helpers/livingWorld");

function refusedEmpireFlight() {
  const factionID = 500001;
  const rows = data.systems.filter(r => r[1] === factionID).slice(0, 4);
  const systems = rows.map(([solarSystemID, f, regionID]) => ({ solarSystemID, factionID: f, regionID, security: 0.6 }));
  const ids = rows.map(r => r[0]);
  const stations = ids.map((solarSystemID, i) => ({ stationID: 100 + i, solarSystemID, corporationID: 99 }));
  const worldData = { getSolarSystems: () => systems, getStations: () => stations, getStationFactionID: () => factionID,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: () => [] };
  const base = { stationID: 100, systemID: ids[0], operatingSystemIDs: ids.slice(0, 3) };
  const state = { corporateTerritories: { rules: { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1,
    empireBaseBudget: 8, hosting: [] }, corporations: [{ corporationID: 10, factionID, specialty: "mining",
    families: ["miner"], bases: [base] }] } };
  const flight = { flightID: "refused", routeID: "saved", homeCorporationID: 10, operationalBaseStationID: 100,
    currentSystemID: ids[0], dynamicRouteSpec: { systemIDs: [ids[0], ids[2]] } };   // no gate between them: refused
  return { state, worldData, flight, route: { systemIDs: ids.slice(0, 3) } };
}

test("b22 B3 call-site: the runtime's refused-route handler calls livingTerritoryGoHome once, at check N, for that flight", t => {
  const calls = [];
  t.mock.method(goHomeModule, "createTerritoryGoHome", () => (flight, nowMs) => { calls.push(flight.flightID); return true; });
  const { createLivingUniverseRuntime } = require(path.join(ambient, "livingUniverseRuntime"));
  const universe = createLivingUniverseRuntime();
  const actor = world.actor("living_actor_0", { currentSystemID: 1 });
  const flight = world.flight("flight_0", [actor], { currentSystemID: 1, phase: "docked", nextTransitionAtMs: 0 });
  world.installUniverse({ actors: [actor], flights: [flight], runtime: universe });

  // Make the real refusal logic see a refused empire route for this runtime flight.
  const fx = refusedEmpireFlight(), real = population.runFlight;
  t.mock.method(population, "runFlight", (_state, _flight, _route, _world, nowMs, run, hold, recover) =>
    real(fx.state, fx.flight, fx.route, fx.worldData, nowMs, run, hold, recover));

  for (let i = 0; i < population.TERRITORY_REFUSAL_LIMIT + 2; i++) {
    if (i === population.TERRITORY_REFUSAL_LIMIT - 1) assert.deepEqual(calls, [], "not before check N");
    flight.nextTransitionAtMs = 0;
    universe.machines.runScheduledFlights({ scenes: new Map() }, 10_000 + i * 60_000);
  }
  assert.deepEqual(calls.slice(0, 1), [flight.flightID], "goHome reached the runtime flight at check N");
});
