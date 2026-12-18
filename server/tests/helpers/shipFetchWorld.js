"use strict";

const root = "../../src/space/npc/ambientTraffic/";
const T = 1700000000000;

function scene(atMs = T) {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
      actorCarriesFreight: () => false, getFlightCargo: () => [],
      registerReplacementLoss: () => [], registerSalvageOpportunity() {} },
  });
  const state = universe.plan.buildPopulationPlan(1000, atMs);
  universe._testing.setRuntimeStateForTest(state, atMs);
  const ledger = universe.machines.getCorporationStockLedger();
  ledger.clear();
  ledger.factionAccess.configure(state);
  universe.machines.ensureCorporationStockGenesis(state, atMs);
  return { universe, state, ledger, pool: ledger.factionResources, fetch: universe.machines.getShipFetch() };
}

const worldData = () => require("../../src/space/worldData");
function totals(pool, factionID, items) {
  return items.map(item => pool.listBalances().filter(row => row.factionID === factionID && row.typeID === item.typeID)
    .reduce((sum, row) => sum + row.available, 0));
}

// The lender's own two spares per based pilot are never lent, so nothing is
// surplus until a fit is added above them (what the orphan return does in a real
// world): credit one more complete fit at the lender's station.
function addSurplus(ledger, lender, fit, token) {
  ledger.deployments.credit({ corporationID: lender.corporationID, stationID: lender.homeStationID, token, items: fit.items, nowMs: T });
}

function choose({ universe, state, fetch }, wantPirate) {
  const employers = require(root + "factionProductionOwners");
  const resolveFit = universe.machines.resolveFit || (actor => require(root + "livingDeploymentFits")
    .createDeploymentFitResolver(require("../../src/space/npc/npcData"))(actor));
  const fitKey = actor => JSON.stringify(resolveFit(actor)?.items || null);
  const byFaction = new Map();
  for (const actor of Object.values(state.actors)) {
    const employer = employers.getEmployer(actor.corporationID);
    if (!employer || Boolean(employer.pirate) !== wantPirate || actor.stockDrawn !== true) continue;
    const flight = state.flights[actor.flightID];
    if (!flight) continue;
    const key = `${actor.factionID}|${fitKey(actor)}`;
    if (!byFaction.has(key)) byFaction.set(key, []);
    byFaction.get(key).push(actor);
  }
  for (const group of byFaction.values()) {
    if (group.length < 2 || fitKey(group[0]) === "null") continue;
    for (const pilot of group) {
      const flight = state.flights[pilot.flightID];
      flight.phase = "docked";
      const reachable = fetch.reachable(state, pilot);
      const origin = universe.machines.getShipFetchOrigin
        ? universe.machines.getShipFetchOrigin(flight, pilot) : pilot.homeStationID;
      for (const other of group) {
        if (other === pilot || other.homeStationID === pilot.homeStationID || other.homeStationID === origin) continue;
        const station = worldData().getStationByID(other.homeStationID);
        if (station && reachable.has(Number(station.solarSystemID))) return { pilot, lender: other, flight, fit: resolveFit(pilot) };
      }
    }
  }
  return null;
}

module.exports = { scene, choose, totals, addSurplus, T, worldData };
