"use strict";

require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const NOW = 1_800_000_000_000;
let population;

function fixture() {
  population ||= require(root + "livingUniverseRuntime").createLivingUniverseRuntime().plan.buildPopulationPlan(5000, NOW);
  const world = require("../src/space/worldData");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger({ worldData: world });
  ledger.factionAccess.configure(population);
  return { population, world, pool: ledger.factionResources, access: ledger.factionAccess,
    catalog: require(root + "livingEconomyCatalog"), routePlanner: require(root + "livingEconomyRoutePlanner") };
}

test("a fresh world has exactly two reserve-kind bases, both selected pirate reserve docks", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const f = fixture();
  const selected = require(root + "livingPirateIndustryStations").createPirateIndustryStations({ world: f.world }).list();
  const raw = require(root + "livingTerritories").forState(f.population).bases();
  const reserves = [...new Map([...raw, ...f.access.stations(), ...f.access.materialStations()]
    .filter(base => base.kind === "reserve").map(base => [base.stationID, base])).values()];
  assert.equal(Object.keys(f.population.actors).length, 5000);
  assert.deepEqual(reserves.map(base => [base.factionID, base.stationID, base.pirateReserveDock]).sort(),
    [[500010, 60012556, true], [500012, 60014945, true]]);
  const { shelfFor } = require("../src/_secondary/pirateHeadquartersFreight");
  const { getEmployer } = require(root + "factionProductionOwners");
  for (const base of f.access.materialStations()) {
    const employer = getEmployer(base.corporationID);
    const expected = employer.pirate && (base.kind === "headquarters" || reserves.some(row => row.stationID === base.stationID));
    assert.equal(shelfFor(base, employer, 34), expected ? 200000 : 0,
      "factory-kind selections and empire bases retain their existing behavior");
  }
  assert.deepEqual(selected.filter(base => base.pirateReserveDock && base.kind === "factory")
    .map(base => base.stationID).sort(), [60012862, 60013060, 60014329]);
  console.log("RESERVE263_FRESH_BASES", JSON.stringify(reserves.map(base => ({
    factionID: base.factionID, stationID: base.stationID, name: f.world.getStationByID(base.stationID).stationName,
    selectedReserveDock: selected.some(row => row.stationID === base.stationID && row.pirateReserveDock),
  }))));
});

// Tritanium-only projection of the 19 October played capture, not a stock grant
// in a running world: station, employer, ready, working need, strategic placement.
const CAPTURED = [
  { factionID: 500010, dockID: 60012556, bases: [
    [60012568, 1000127, 2453712, 129393786, 410692821],
    [60013261, 1000141, 200000, 200000, 200000],
    [60012571, 1000127, 330, 88886671, 89307178],
    [60012556, 1000127, 0, 200000, 1],
  ] },
  { factionID: 500012, dockID: 60014945, bases: [
    [60014944, 1000134, 4732222, 73595313, 43037777],
    [60014941, 1000134, 33415076, 229023596, 456962222],
    [60014945, 1000134, 0, 200000, 1],
  ] },
];

for (const capture of CAPTURED) test(`selected reserve ${capture.dockID} borrows one finite shelf in the captured below-working shape (owner, 22 Oct 2026)`, {
  skip: reference.available ? false : reference.reason,
}, () => {
  const f = fixture(), { factionID, dockID } = capture;
  const bases = capture.bases.map(([stationID, corporationID, ready, working, placement]) => ({
    stationID, corporationID, ready, working: { 34: working }, quantities: { 34: placement },
    reserveOnly: stationID === dockID,
  }));
  for (const base of bases.filter(base => base.ready > 0)) assert.equal(f.pool.credit({
    corporationID: base.corporationID, stationID: base.stationID, token: `capture:${base.stationID}`,
    items: [{ typeID: 34, quantity: base.ready }],
  }).success, true);
  const state = { jobs: {}, metrics: {}, mineralReservePolicy: { revision: 2, factions: [{ factionID, bases }] } };
  const options = { ...f, state, livingState: { actors: {}, flights: {} }, requirements: [], resolveFit: () => null, nowMs: NOW };
  const freight = require(root + "livingFactionLogistics");
  function plan() {
    const targets = freight.buildTargets(options);
    return { targets, offers: freight.buildOpportunities({ ...options, targets }).filter(row =>
      row.good.typeID === 34 && row.destinationStation.stationID === dockID) };
  }
  const before = plan(), dock = before.targets.get(`${factionID}:${dockID}:34`);
  assert.equal(dock.quantity, 200000);
  assert.equal(dock.headquartersShelf, 200000);
  assert.equal(dock.headquartersShelfNeed, 200000);
  // Owner-approved Option B replaces the former zero-offer working-buffer rule.
  assert.equal(before.offers.length, 1, "one legal source can fill the missing selected reserve shelf");
  assert.equal(before.offers[0].sourceAvailable, 200000);
  assert.equal(before.offers[0].destinationNeeded, 200000);
  assert.equal(before.offers[0].factoryInputNeeded, 0);
  for (const base of bases) assert.equal(f.pool.available(factionID, 34, base.stationID), base.ready,
    "planning creates no stock and removes none from a source");
  const sources = bases.filter(base => base.ready > 0).map(base => ({ stationID: base.stationID,
    ready: base.ready, protectedWorking: before.targets.get(`${factionID}:${base.stationID}:34`).quantity }));
  const sourceID = before.offers[0].sourceStation.stationID;
  const source = bases.find(base => base.stationID === sourceID);
  assert.ok(source.ready < before.targets.get(`${factionID}:${sourceID}:34`).quantity,
    "this is the captured below-working source, without extra stock");
  const trip = { corporationID: source.corporationID, stationID: sourceID, destinationStationID: dockID,
    token: `captured-shelf:${dockID}`, items: [{ typeID: 34, quantity: 200000 }] };
  assert.equal(f.pool.transfer(trip).success, true);
  state.jobs.shelf = { factionLogistics: true, factionID, destinationStationID: dockID,
    typeID: 34, quantity: 200000, status: "in_transit" };
  // The same serialized inbound record is sufficient after a planning restart.
  state.jobs = JSON.parse(JSON.stringify(state.jobs));
  assert.equal(plan().offers.length, 0, "the next pass cannot send a second shelf while this one is inbound");
  assert.equal(f.pool.available(factionID, 34, sourceID), source.ready - 200000);
  assert.equal(f.pool.available(factionID, 34, dockID), 0, "inbound stock is not ready stock");
  assert.equal(f.pool.settleTransfer({ ...trip, delivered: true }).success, true);
  assert.equal(f.pool.settleTransfer({ ...trip, delivered: true }).success, true);
  state.jobs.shelf.status = "delivered";
  assert.equal(f.pool.available(factionID, 34, dockID), 200000, "delivery credits the finite parcel once");
  assert.equal(plan().offers.length, 0, "a delivered shelf does not unlock the working or strategic remainder");
  const factory = f.access.materialStations().find(base => base.factionID === factionID && base.kind === "factory");
  assert.ok(factory, "use an actual selected production facility for the borrowing control");
  const bill = { corporationID: factory.corporationID, stationID: factory.stationID, typeID: 34,
    demandClass: "stock", demandKind: "production_input",
    remainingQuantity: f.pool.available(factionID, 34, factory.stationID) + 200000 };
  const factoryTargets = freight.buildTargets({ ...options, requirements: [bill] });
  const factoryOffers = freight.buildOpportunities({ ...options, targets: factoryTargets, requirements: [bill] })
    .filter(row => row.good.typeID === 34 && row.destinationStation.stationID === factory.stationID);
  assert.ok(factoryOffers.length > 0, "a genuine factory request still has the 3 October borrowing exception");
  assert.ok(factoryOffers.every(row => row.factoryInputNeeded === 200000 && row.sourceAvailable > 0));
  // Separate ordinary-surplus control. Remove the delivered shelf into custody
  // and fund other buffers; no such funding occurs in the captured proof above.
  assert.equal(f.pool.reserve({ corporationID: bases.find(base => base.stationID === dockID).corporationID,
    stationID: dockID, token: "positive-control-empty-dock", items: [{ typeID: 34, quantity: 200000 }] }).success, true);
  for (const base of bases.filter(base => base.stationID !== dockID)) {
    const target = before.targets.get(`${factionID}:${base.stationID}:34`);
    const quantity = target.quantity - f.pool.available(factionID, 34, base.stationID) +
      (base.stationID === sources[0].stationID ? 200000 : 0);
    if (quantity > 0) assert.equal(f.pool.credit({ corporationID: base.corporationID, stationID: base.stationID,
      token: `positive-control:${base.stationID}`, items: [{ typeID: 34, quantity }] }).success, true);
  }
  const after = plan();
  assert.equal(after.offers.length, 1, "the native route and authorization admit a real surplus parcel");
  assert.equal(after.offers[0].sourceAvailable, 200000);
  assert.equal(after.offers[0].destinationNeeded, 200000);
  console.log("RESERVE263_CAPTURED_SHAPE", JSON.stringify({ factionID, dockID, sources,
    offersWithoutAddedSurplus: before.offers.length, factoryOffers: factoryOffers.length,
    sourceID, sourceAfterCapturedDebit: source.ready - 200000, deliveredOnce: 200000,
    offersWithSurplus: after.offers.map(row => ({ sourceStationID: row.sourceStation.stationID,
      available: row.sourceAvailable, needed: row.destinationNeeded })) }));
});
