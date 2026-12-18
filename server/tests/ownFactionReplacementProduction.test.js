"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

test("Amarr builds its pilots' foreign equipment with finite inputs, a worker, freight and complete replacement issue", {
  skip: world.available ? false : world.reason,
}, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  universe._testing.setRuntimeStateForTest(population);
  const usage = universe.inspect.getPilotProductionUsage();
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const coverage = require(root + "livingEconomyDemandCoverage");
  const workforce = require(root + "livingEconomyIndustrialWorkforce");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  // #253's 3 October owner rule builds what pilots actually fly. Empire raiders
  // became police in 462a7a91; use an existing Amarr Merlin escort's foreign fit.
  const goods = ["Merlin", "Antimatter Charge S", "Small Shield Extender I", "Magnetic Field Stabilizer I"]
    .map(name => catalog.getGood(itemTypeIDByName(name)));
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const bases = ledger.factionAccess.stations("industry").filter(row => row.factionID === 500003);
  assert.ok(bases.length >= 2);
  const factory = bases[0], destination = bases.find(row => row.stationID !== factory.stationID);
  const pilot = Object.values(population.actors).find(row => row.factionID === factory.factionID &&
    row.role === "escort" && row.shipTypeID === goods[0].typeID);
  assert.ok(pilot, "an existing Amarr escort flies a Merlin");
  const actor = { ...pilot, homeStationID: destination.stationID, stockDrawn: false,
    awaitingStockShipTypeID: pilot.shipTypeID, stockGeneration: 1 };
  const fit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"))(actor);
  assert.ok(fit);
  assert.ok(goods.every(good => fit.items.some(item => item.typeID === good.typeID)),
    "the selected pilot carries every named foreign hull, ammo and module");
  const originalFit = [actor.profileID, actor.doctrineID, actor.shipTypeID];
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog, pilotProductionUsage: usage,
    getStockRow: () => ({ quantity: 0, price: 1 }), adjustStock: () => { throw Error("public stock used"); } });
  const stations = supply.stations().filter(row => [factory.stationID, destination.stationID].includes(row.stationID));
  const station = stations.find(row => row.stationID === factory.stationID);
  for (const good of goods) {
    assert.equal(usage.has(factory.factionID, good.typeID), true, good.name);
    assert.equal(catalog.getProductProductionFactor({ ...station, pilotProductionUsage: null }, good), 0, "old foreign gate");
    assert.equal(catalog.getProductProductionFactor(station, good),
      catalog.getProductProductionFactor({ ...station, pilotProductionUsage: null, raceID: catalog.getProductRaceID(good) }, good), "native production factor");
    assert.ok(catalog.getProducerCeiling(station, good) > 0, good.name);
    assert.equal(catalog.getProductProductionFactor({ ...station, factionResourceAccess: false }, good), 0, "public table unchanged");
    assert.equal(catalog.getProductProductionFactor({ ...station, factionID: 500099 }, good), 0, "a faction absent from the usage set gains no permission");
  }
  const unused = catalog.GOODS.find(good => catalog.getProductRaceID(good) && catalog.getProductRaceID(good) !== station.raceID &&
    !usage.has(factory.factionID, good.typeID) && !good.pirateFactionID);
  assert.ok(unused);
  assert.equal(catalog.getProductProductionFactor(station, unused), 0, "unused foreign products stay forbidden");
  const state = require(root + "livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const worker = { pilotID: 1, characterID: 1, name: "Amarr maker", career: "manufacturer",
    corporationID: factory.corporationID, factionID: factory.factionID, stationID: factory.stationID,
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false, schedulerEligible: true,
      status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
  state.industryPilots = { 1: worker }; state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  state.nextIndustryPilotNumber = 10000;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  const t0 = 1_800_000_000_000;
  economy._testing.setRuntimeStateForTest(state, t0);
  const demandIDs = economy.registerReplacementLoss({ nowMs: t0, encounterID: "destroyed-Merlin", victims: [{ ...actor,
    deploymentItems: fit.items, shipName: "patrol label" }] });
  assert.equal(demandIDs.length, 1);
  const demand = state.replacementDemands[demandIDs[0]];
  const deps = { ...supply, stations: [], allStations: stations, factionScoped: true, addEvent: () => {} };
  const audit = async (nowMs, rows = stations) => coverage.audit(state, new Map(), {
    getStockRow: supply.getStockRow, getRecipe: industry.getRecipe, stations: rows, factionScoped: true,
    activeJobs: Object.values(state.industryJobs), workerIndex: workforce.createWorkerIndex(state) }, nowMs);
  state.replacementDemands.permissionCheck = { demandID: "permissionCheck", status: "pending",
    corporationID: actor.corporationID, stationID: destination.stationID,
    requirements: goods.map(good => ({ typeID: good.typeID, quantity: 1 })) };
  await audit(t0, stations.map(row => ({ ...row, pilotProductionUsage: null })));
  for (const item of state.replacementDemands.permissionCheck.requirements) assert.equal(item.supply.blockingReason, "NO_ELIGIBLE_PRODUCER");
  await audit(t0 + 1);
  for (const item of state.replacementDemands.permissionCheck.requirements) assert.equal(item.supply.producerStationID, factory.stationID);
  delete state.replacementDemands.permissionCheck;
  for (const item of demand.requirements) assert.notEqual(item.supply.blockingReason, "NO_ELIGIBLE_PRODUCER", item.typeName);
  assert.equal(demand.requirements.find(row => row.typeID === goods[0].typeID).supply.producerStationID, factory.stationID);
  await industry.process(state, new Map(), { ...deps, priorityRequirements: economy.listReplacementRequirements() }, t0 + 2);
  assert.equal(Object.keys(state.industryJobs).length, 0, "without inputs nothing starts");
  const inputTotals = new Map();
  for (const item of fit.items) for (const material of industry.getRecipe(catalog.getGood(item.typeID), factory.corporationID).materials) {
    inputTotals.set(material.typeID, (inputTotals.get(material.typeID) || 0) + material.quantityPerRun * Math.max(10, item.quantity));
  }
  const inputs = [...inputTotals].map(([typeID, quantity]) => ({ typeID, quantity }));
  ledger.factionResources.credit({ corporationID: factory.corporationID, stationID: destination.stationID, token: "fixture-finite-materials", items: inputs });
  const transport = { corporationID: factory.corporationID, stationID: destination.stationID,
    destinationStationID: factory.stationID, token: "fixture-input-freight", items: inputs };
  ledger.factionResources.transfer(transport); ledger.factionResources.settleTransfer({ ...transport, delivered: true });
  assert.ok(inputs.every(item => ledger.factionResources.available(factory.factionID, item.typeID, destination.stationID) === 0));
  let nowMs = t0 + 1000;
  for (let turn = 0; turn < 40; turn++) {
    const remaining = fit.items.filter(item => ledger.factionResources.available(factory.factionID, item.typeID, factory.stationID) < item.quantity);
    if (!remaining.length) break;
    await industry.process(state, new Map(), { ...deps, priorityRequirements: economy.listReplacementRequirements() }, nowMs);
    const running = Object.values(state.industryJobs).filter(job => job.status === "running");
    assert.ok(running.length, "the staffed factory starts a real job");
    nowMs = Math.max(...running.map(job => job.endsAtMs)) + 1;
    await industry.process(state, new Map(), { ...deps, priorityRequirements: [] }, nowMs);
  }
  const jobs = Object.values(state.industryJobs);
  for (const item of fit.items) assert.ok(ledger.factionResources.available(factory.factionID, item.typeID, factory.stationID) >= item.quantity, `produced ${item.typeID}`);
  assert.ok(jobs.every(job => job.status === "completed" && job.pilotID === 1 && job.stationID === factory.stationID));
  for (const input of inputs) assert.equal(ledger.factionResources.available(factory.factionID, input.typeID, factory.stationID),
    input.quantity - jobs.reduce((sum, job) => sum + (job.inputs.find(row => row.typeID === input.typeID)?.quantity || 0), 0), "real inputs consumed");
  const delivery = { corporationID: factory.corporationID, stationID: factory.stationID,
    destinationStationID: destination.stationID, token: "fixture-replacement-freight", items: fit.items };
  ledger.factionResources.transfer(delivery);
  await economy._testing.processReplacementDemands(new Map(), ++nowMs, null, supply);
  assert.equal(demand.status, "pending", "in transit does not release the pilot");
  ledger.factionResources.settleTransfer({ ...delivery, delivered: true });
  await economy._testing.processReplacementDemands(new Map(), ++nowMs, null, supply);
  assert.equal(demand.status, "fulfilled"); assert.ok(demand.stockCreditedAtMs > 0);
  const deployment = require(root + "livingDeploymentSupply").createDeploymentSupply({ getLedger: () => ledger,
    npcData: require("../src/space/npc/npcData"), getReserveDepth: () => 0, markActorDirty: () => {},
    getSkillTier: () => actor.skillTier, requestSupply: () => {} });
  assert.equal(deployment.draw(actor, actor.shipTypeID, { nowMs: ++nowMs }), "drawn");
  assert.equal(ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID).status, "issued");
  assert.deepEqual([actor.profileID, actor.doctrineID, actor.shipTypeID], originalFit);
  const beforeReplay = fit.items.map(item => ledger.factionResources.available(factory.factionID, item.typeID, destination.stationID));
  await economy._testing.processReplacementDemands(new Map(), ++nowMs, null, supply);
  assert.deepEqual(fit.items.map(item => ledger.factionResources.available(factory.factionID, item.typeID, destination.stationID)), beforeReplay, "delivery credit is idempotent");
});
