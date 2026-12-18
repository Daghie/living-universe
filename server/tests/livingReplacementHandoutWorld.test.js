"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";
const T = 1700000000000;

function scene() {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, T);
  const ledger = universe.machines.getCorporationStockLedger();
  ledger.clear(); ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const donor = Object.values(population.actors).find(actor => actor.factionID === 500001 && actor.shipTypeID === 621);
  assert.ok(donor, "a Caldari Caracal pilot");
  const fit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"))(donor);
  assert.ok(fit.items.every(item => catalog.getGood(item.typeID)));
  const actors = {};
  const state = require(root + "livingEconomyState").buildDefaultState();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  economy._testing.setRuntimeStateForTest(state, T);
  economy._testing.setFreightAdaptersForTest({ getActorByID: id => actors[id] });
  const supply = require(root + "livingDeploymentSupply").createDeploymentSupply({ getLedger: () => ledger,
    resolveFit: () => fit, getSkillTier: () => donor.skillTier, markActorDirty() {},
    replacementRequests: economy.getReplacementHandoutRequests,
    getActor: id => actors[id], onReplacementIssue: economy.recordReplacementHandout });
  const pilot = (id, age) => {
    const actor = actors[id] = { ...structuredClone(donor), actorID: id,
      stockDrawn: false, stockReservationID: null, stockGeneration: 1, awaitingStockShipTypeID: donor.shipTypeID };
    const [demandID] = economy.registerReplacementLoss({ encounterID: `loss-${id}`, nowMs: T + age,
      victims: [{ ...actor, deploymentItems: fit.items }] });
    assert.ok(demandID);
    return { actor, demand: state.replacementDemands[demandID] };
  };
  const stock = items => ledger.deployments.credit({ corporationID: donor.corporationID,
    stationID: donor.homeStationID, token: `factory-${Object.keys(ledger.deployments.get(donor.corporationID).operations).length}`, items, nowMs: T + 500 });
  return { universe, population, ledger, economy, state, supply, pilot, fit, actors, stock, catalog, donor };
}

test("the shared fit goes to the older pilot, the displaced request orders a replacement, and restart/replay preserves both identities", {
  skip: reference.available ? false : reference.reason,
}, async () => {
  const s = scene(), old = s.pilot("z-old", 100), young = s.pilot("a-young", 200);
  Object.assign(young.demand, { status: "fulfilled", adjustmentNamespaceVersion: 1, fulfilledAtMs: T + 300,
    fulfilledQuantities: Object.fromEntries(s.fit.items.map(item => [item.typeID, item.quantity])) });
  const settle = require(root + "livingDeploymentSettlement");
  assert.equal(settle.creditDemand(s.ledger, young.demand, T + 300), true);
  assert.equal(s.supply.draw(young.actor, young.actor.shipTypeID, { nowMs: T + 400 }), "refused");
  assert.equal(s.supply.draw(old.actor, old.actor.shipTypeID, { nowMs: T + 400 }), "drawn");
  assert.equal(old.demand.status, "cancelled", "the served, untouched request does not order another package");
  await s.economy._testing.processReplacementDemands(new Map(), T + 500, null,
    s.economy._testing.createFactionSupply(), { actors: s.actors });
  assert.equal(young.demand.status, "pending");
  assert.equal(young.demand.stockCreditRevision, 1);
  assert.equal(s.economy.listReplacementRequirements().find(row => row.typeID === 621).remainingQuantity, 1,
    "a new hull is ordered for the waiting pilot");
  const coverage = require(root + "livingEconomyDemandCoverage");
  await coverage.audit(s.state, new Map(), { getStockRow: s.economy._testing.createFactionSupply().getStockRow,
    getRecipe: require(root + "livingEconomyIndustry").getRecipe,
    stations: s.economy._testing.createFactionSupply().stations().filter(station => station.factionID === s.donor.factionID), activeJobs: [] }, T + 501);
  assert.equal(young.demand.requirements.find(row => row.typeID === 621).supply.plannedOutputUnits, 1,
    "the factory input plan asks for one replacement hull");

  // A pre-revision saved credit must migrate to new debit identities. Deliver the
  // hull and fittings separately, so the factory staging and restock credit run.
  assert.equal(young.demand.adjustmentNamespaceVersion, 2, "old saved credits use the new restock debit namespace");
  const hull = s.fit.items.filter(item => item.typeID === 621), fittings = s.fit.items.filter(item => item.typeID !== 621);
  s.stock(hull);
  await s.economy._testing.processReplacementDemands(new Map(), T + 600, null,
    s.economy._testing.createFactionSupply(), { actors: s.actors });
  assert.equal(young.demand.fulfilledQuantities[621], 1);
  assert.equal(young.demand.status, "pending");
  s.stock(fittings);
  await s.economy._testing.processReplacementDemands(new Map(), T + 700, null,
    s.economy._testing.createFactionSupply(), { actors: s.actors });
  assert.equal(young.demand.status, "fulfilled");
  assert.equal(s.ledger.factionResources.available(young.actor.factionID, 621, young.actor.homeStationID), 1);
  const tokens = Object.keys(s.ledger.deployments.get(young.actor.corporationID).operations);
  assert.ok(tokens.some(token => token.includes("restock1")), "shelf debits have the new restock identity");
  assert.ok(tokens.includes(`replacement:${young.demand.demandID}:${young.demand.createdAtMs}:restock:1`));
  const savedState = require(root + "livingEconomyState");
  assert.equal(savedState.writeState(s.state, { fullRewrite: true }).success, true);
  assert.equal(savedState.flushDurably().success, true);
  const replayState = savedState.readState();
  const restarted = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: s.ledger });
  restarted._testing.setRuntimeStateForTest(replayState, T + 800);
  restarted._testing.setFreightAdaptersForTest({ getActorByID: id => s.actors[id] });
  await restarted._testing.processReplacementDemands(new Map(), T + 800, null,
    restarted._testing.createFactionSupply(), { actors: s.actors });
  assert.equal(Object.keys(replayState.replacementDemands).length, 2);
  assert.equal(replayState.replacementDemands[young.demand.demandID].stockCreditRevision, 1);
  assert.deepEqual(Object.keys(s.ledger.deployments.get(young.actor.corporationID).operations), tokens);
  assert.equal(s.ledger.factionResources.available(young.actor.factionID, 621, young.actor.homeStationID), 1);
});

test("every catalogued replacement hull uses the same FIFO boarding rule", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const catalog = require(root + "livingEconomyCatalog");
  const hulls = catalog.GOODS.filter(good => good.category === catalog.CATEGORY.SHIP);
  assert.ok(hulls.length > 20, "exercise the entire hull catalog");
  const { createDeploymentStock } = require(root + "livingDeploymentStock");
  const { createDeploymentSupply } = require(root + "livingDeploymentSupply");
  for (const hull of hulls) {
    const rows = new Map(), items = [{ typeID: hull.typeID, quantity: 1 }, { typeID: 34, quantity: 5 }];
    const ledger = { deployments: createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback,
      write: (key, value) => { rows.set(key, structuredClone(value)); return true; } }) };
    const old = { actorID: "old", corporationID: 42, shipTypeID: hull.typeID, homeStationID: 10,
      doctrineID: "fit", skillTier: "entry", stockDrawn: false }, young = { ...old, actorID: "young" };
    const requests = [old, young].map((actor, n) => ({ ...actor, demandID: actor.actorID, status: "pending",
      stationID: 10, createdAtMs: T + n, requirements: items }));
    const supply = createDeploymentSupply({ getLedger: () => ledger, resolveFit: () => ({ items }),
      getSkillTier: () => "entry", markActorDirty() {}, replacementRequests: () => requests,
      getActor: id => id === "old" ? old : young });
    ledger.deployments.credit({ corporationID: 42, stationID: 10, token: "delivered", items });
    assert.equal(supply.draw(young, hull.typeID), "refused", hull.name);
    assert.equal(supply.draw(old, hull.typeID), "drawn", hull.name);
  }
});

test("a credited pilot still waiting keeps its fit bill and queue age through archive and retention", {
  skip: reference.available ? false : reference.reason,
}, async () => {
  const s = scene(), waiting = s.pilot("waiting", 100);
  Object.assign(waiting.demand, { status: "fulfilled", fulfilledAtMs: T + 200,
    fulfilledQuantities: Object.fromEntries(s.fit.items.map(item => [item.typeID, item.quantity])) });
  assert.equal(require(root + "livingDeploymentSettlement").creditDemand(s.ledger, waiting.demand, T + 200), true);
  const now = T + 10 * 24 * 60 * 60_000;
  s.state.telemetry = { ...s.state.telemetry, lastSnapshotAtMs: now };
  const port = s.economy._testing.buildPulsePort();
  await port.archiveFinishedState(now);
  await s.economy._testing.pruneOldState(now);
  assert.equal(s.state.replacementDemands[waiting.demand.demandID], waiting.demand);
  assert.deepEqual(waiting.demand.requirements.map(({ typeID, quantity }) => ({ typeID, quantity })), s.fit.items);
  assert.equal(waiting.demand.createdAtMs, T + 100);
  assert.equal(waiting.demand.archivedAtMs, undefined);
});

test("factories count a delivered fit once while its older pilot waits to board", {
  skip: reference.available ? false : reference.reason,
}, async () => {
  const s = scene(), old = s.pilot("old-credited", 100), young = s.pilot("young-pending", 200);
  Object.assign(old.demand, { status: "fulfilled", fulfilledAtMs: T + 300,
    fulfilledQuantities: Object.fromEntries(s.fit.items.map(item => [item.typeID, item.quantity])) });
  assert.equal(require(root + "livingDeploymentSettlement").creditDemand(s.ledger, old.demand, T + 300), true);
  const source = s.economy._testing.createFactionSupply();
  for (let turn = 0; turn < 3; turn++) {
    await s.economy._testing.processReplacementDemands(new Map(), T + 400 + turn, null, source, { actors: s.actors });
  }
  assert.equal(old.demand.stockCreditedAtMs, T + 300);
  assert.equal(young.demand.status, "pending");
  assert.deepEqual(young.demand.fulfilledQuantities, {}, "the older complete fit is not recycled as another delivery");
  const protectedSupply = s.economy._testing.createFactionSupply({ protectHandouts: true });
  assert.equal(source.getStockRow(new Map(), old.actor.homeStationID, 621, old.actor.corporationID).quantity, 1);
  assert.equal(protectedSupply.getStockRow(new Map(), old.actor.homeStationID, 621, old.actor.corporationID).quantity, 0);
  await require(root + "livingEconomyDemandCoverage").audit(s.state, new Map(), {
    getStockRow: protectedSupply.getStockRow, getRecipe: require(root + "livingEconomyIndustry").getRecipe,
    stations: source.stations().filter(station => station.factionID === s.donor.factionID), activeJobs: [] }, T + 500);
  assert.equal(young.demand.requirements.find(row => row.typeID === 621).supply.plannedOutputUnits, 1);
  assert.equal(s.ledger.factionResources.available(old.actor.factionID, 621, old.actor.homeStationID), 1,
    "planning keeps the station pool shared and physically unchanged");
});
