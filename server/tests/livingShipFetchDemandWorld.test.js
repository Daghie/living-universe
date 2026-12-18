"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const { emptyShelf } = require("./helpers/deploymentStock");
const { WAIT, drive } = require("./helpers/shipFetchTravel");

// A pilot grounded by a real loss raised a replacement demand. When a fetched ship
// serves that pilot the economy must not also build a replacement, and a
// replacement already being built must finish into stock without a second draw.

const root = "../src/space/npc/ambientTraffic/";
const T = 1700000000000;

function scene() {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const state = universe.plan.buildPopulationPlan(1000, T);
  universe._testing.setRuntimeStateForTest(state, T);
  const economyModule = require(root + "livingEconomyRuntime");
  const economyState = require(root + "livingEconomyState").buildDefaultState();
  economyModule._testing.setRuntimeStateForTest(economyState, T);
  const ledger = universe.machines.getCorporationStockLedger();
  ledger.clear();
  ledger.factionAccess.configure(state);
  universe.machines.ensureCorporationStockGenesis(state, T);
  return { universe, state, ledger, pool: ledger.factionResources, fetch: universe.machines.getShipFetch(),
    economy: economyModule.getDefaultLivingEconomyRuntime(), economyState };
}

function findCases(s, count) {
  const catalog = require(root + "livingEconomyCatalog");
  const employers = require(root + "factionProductionOwners");
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const worldData = require("../src/space/worldData");
  const cases = [];
  const usedStations = new Set();
  const byKey = new Map();
  for (const actor of Object.values(s.state.actors)) {
    const employer = employers.getEmployer(actor.corporationID);
    if (!employer || employer.pirate || actor.stockDrawn !== true || !s.state.flights[actor.flightID]) continue;
    const fit = resolveFit(actor);
    if (!fit || !fit.items.every(item => catalog.getGood(item.typeID)) || !catalog.getStation(actor.homeStationID)) continue;
    const key = `${actor.factionID}|${JSON.stringify(fit.items)}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ actor, fit });
  }
  for (const group of byKey.values()) {
    for (const { actor: pilot, fit } of group) {
      if (cases.length >= count) return cases;
      const flight = s.state.flights[pilot.flightID];
      flight.phase = "docked";
      if (usedStations.has(pilot.homeStationID)) continue;
      const reachable = s.fetch.reachable(s.state, pilot);
      const lender = group.find(({ actor }) => actor.homeStationID !== pilot.homeStationID && !usedStations.has(actor.homeStationID) &&
        reachable.has(Number(worldData.getStationByID(actor.homeStationID)?.solarSystemID)));
      if (!lender) continue;
      usedStations.add(pilot.homeStationID); usedStations.add(lender.actor.homeStationID);
      cases.push({ pilot, flight, fit, lender: lender.actor });
    }
  }
  return cases;
}

function ground(s, { pilot, fit, lender }, suffix) {
  emptyShelf(s.ledger, pilot);
  pilot.stockDrawn = false; pilot.stockReservationID = null; pilot.stockGeneration = 1;
  pilot.awaitingStockShipTypeID = pilot.shipTypeID; pilot.awaitingStockSinceMs = T;
  s.ledger.deployments.credit({ corporationID: lender.corporationID, stationID: lender.homeStationID,
    token: `surplus-${suffix}`, items: fit.items, nowMs: T });
  const demandIDs = s.economy.registerReplacementLoss({ encounterID: `enc-${suffix}`, nowMs: T, victims: [{
    actorID: pilot.actorID, flightID: pilot.flightID, profileID: pilot.profileID, shipTypeID: pilot.shipTypeID,
    shipName: "test hull", homeStationID: pilot.homeStationID, corporationID: pilot.corporationID,
    deploymentItems: fit.items }] });
  assert.equal(demandIDs.length, 1, "the loss raised a replacement demand");
  return s.economyState.replacementDemands[demandIDs[0]];
}

function fly(s, pilot, at) {
  s.fetch.wave(s.state, at + WAIT, { force: true });
  assert.ok(pilot.fetch, "dispatched");
  const trip = pilot.fetch;
  drive(s, pilot, "returning", at + WAIT);
  return trip;
}

test("a pilot served by a fetched ship closes its replacement demand with a receipt, and no hull is built for it", {
  skip: reference.available ? false : reference.reason, timeout: 170000,
}, () => {
  const s = scene();
  const [found] = findCases(s, 1);
  assert.ok(found);
  const demand = ground(s, found, "a");
  assert.equal(demand.status, "pending");
  assert.ok(s.economy.listReplacementRequirements().some(row => row.demandID === demand.demandID), "the economy would build it");
  const homeBefore = found.fit.items.map(item => s.pool.available(found.pilot.factionID, item.typeID, found.pilot.homeStationID));

  const trip = fly(s, found.pilot, T + 1000);
  assert.equal(found.pilot.stockDrawn, true, "boarded");
  assert.equal(demand.status, "cancelled");
  assert.equal(demand.closedByFetch.token, trip.token);
  assert.equal(demand.closedByFetch.actorID, found.pilot.actorID);
  const receipt = s.economyState.events.find(event => event.kind === "replacement_demand_closed_by_fetch" && event.demandID === demand.demandID);
  assert.ok(receipt, "a journal event is the receipt");
  assert.equal(s.economyState.metrics.replacementDemandsClosedByFetch, 1);
  assert.equal(s.economy.listReplacementRequirements().some(row => row.demandID === demand.demandID), false, "nothing is left to produce");
  assert.equal(s.economy.getReplacementDemandSnapshot().has(found.pilot.actorID), false);

  // Home: the flight is free, nothing was built or credited at the pilot's station, and a replay closes nothing twice.
  drive(s, found.pilot, null, found.pilot.fetch.boardedAtMs);
  assert.equal(found.pilot.fetch, undefined);
  assert.deepEqual(found.fit.items.map(item => s.pool.available(found.pilot.factionID, item.typeID, found.pilot.homeStationID)), homeBefore);
  assert.equal(s.economyState.events.filter(event => event.kind === "replacement_demand_closed_by_fetch").length, 1);
  assert.equal(s.economy.closeReplacementDemandForFetch({ demandID: demand.demandID, actorID: found.pilot.actorID, token: trip.token, nowMs: T + 5000 }).action, "none");
});

test("a replacement already being built is left to finish into stock, and the pilot does not draw twice", {
  skip: reference.available ? false : reference.reason, timeout: 170000,
}, () => {
  const s = scene();
  const [found] = findCases(s, 1);
  assert.ok(found);
  const demand = ground(s, found, "b");
  const hull = found.fit.items.find(item => item.typeID === found.pilot.shipTypeID);
  demand.fulfilledQuantities[hull.typeID] = hull.quantity;                // the hull is already staged
  const trip = fly(s, found.pilot, T + 1000);
  assert.equal(found.pilot.stockDrawn, true);
  assert.equal(demand.status, "pending", "a running job is never cancelled");
  assert.equal(demand.fetchServedToken, trip.token);
  assert.equal(s.economyState.metrics.replacementDemandsClosedByFetch || 0, 0);
  drive(s, found.pilot, null, found.pilot.fetch.boardedAtMs);
  assert.equal(found.pilot.fetch, undefined);

  // The replacement finishes: every line staged, status fulfilled, credited to stock at the pilot's station.
  for (const item of demand.requirements) demand.fulfilledQuantities[item.typeID] = item.quantity;
  demand.status = "fulfilled"; demand.fulfilledAtMs = T + 10;
  const issuedBefore = s.ledger.factionResources.listCustody().filter(op => op.status === "issued" && op.actorID === found.pilot.actorID).length;
  const stockBefore = found.fit.items.map(item => s.pool.available(found.pilot.factionID, item.typeID, found.pilot.homeStationID));
  assert.equal(require(root + "livingDeploymentSettlement").creditDemand(s.ledger, demand, T + 20), true);
  found.fit.items.forEach((item, index) => assert.equal(
    s.pool.available(found.pilot.factionID, item.typeID, found.pilot.homeStationID), stockBefore[index] + item.quantity, "it finishes into stock"));
  assert.equal(s.universe.machines.retryGroundedStockDraw(found.pilot, T + 30), true);
  assert.equal(s.ledger.factionResources.listCustody().filter(op => op.status === "issued" && op.actorID === found.pilot.actorID).length, issuedBefore,
    "the pilot has its ship and draws no second one");
});

test("a pilot whose replacement is already delivered does not fetch, and a close that fails is retried on arrival", {
  skip: reference.available ? false : reference.reason, timeout: 170000,
}, () => {
  const s = scene();
  const [delivered, late] = findCases(s, 2);
  assert.ok(delivered && late, "two independent cases");
  const done = ground(s, delivered, "c");
  for (const item of done.requirements) done.fulfilledQuantities[item.typeID] = item.quantity;
  done.status = "fulfilled";
  assert.equal(require(root + "livingDeploymentSettlement").creditDemand(s.ledger, done, T + 10), true);
  const again = ground(s, late, "d");
  s.fetch.wave(s.state, T + WAIT, { force: true });
  assert.equal(delivered.pilot.fetch, undefined, "it draws the delivered replacement at home");
  assert.equal(delivered.pilot.fetchBlocked, undefined);
  assert.ok(late.pilot.fetch);

  // The economy fails at boarding: the ship stays issued and the demand is closed on arrival, once.
  const real = s.economy.closeReplacementDemandForFetch;
  let failures = 1;
  s.economy.closeReplacementDemandForFetch = function closeFailing(details) {
    if (failures-- > 0) throw new Error("ECONOMY_DOWN");
    return real.call(this, details);
  };
  try {
    drive(s, late.pilot, "returning", T + WAIT);
    assert.equal(late.pilot.stockDrawn, true);
    assert.equal(again.status, "pending");
    drive(s, late.pilot, null, late.pilot.fetch.boardedAtMs);
  } finally {
    s.economy.closeReplacementDemandForFetch = real;
  }
  assert.equal(again.status, "cancelled");
  assert.equal(s.economyState.events.filter(event => event.kind === "replacement_demand_closed_by_fetch" && event.demandID === again.demandID).length, 1);
});
