"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

// #271. ownFactionReplacementProduction.test.js hands the audit its stations directly, so it
// never noticed that the REAL planning stage built its faction view without the #253
// own-pilots permit. This file runs the registered stage against the real pulse port.
test("the replacement planner stage gives a foreign hull the faction's own pilots fly a producer, and only that", {
  skip: world.available ? false : world.reason,
}, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const kestrel = catalog.getGood(itemTypeIDByName("Kestrel"));
  assert.ok(kestrel, "the Kestrel is a catalogued hull");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  // Minmatar, Gallente, Amarr: an empire that is not the Kestrel's Caldari builder.
  const industryBases = ledger.factionAccess.stations("industry");
  const factionID = [500002, 500004, 500003].find(id => industryBases.filter(row => row.factionID === id).length >= 2);
  assert.ok(factionID, "a non-Caldari empire has two factories");
  // A freshly planned population gives no such empire a Kestrel; the played world of 6 October
  // had Minmatar, Gallente and Amarr pilots in them. Reproduce that with nothing invented: one
  // of the faction's own pilots takes over the complete, valid assignment of a Caldari Kestrel
  // pilot in the same role, and the real usage engine decides what that permits.
  const actors = Object.values(population.actors);
  const template = actors.find(row => row.factionID === 500001 && row.shipTypeID === kestrel.typeID);
  assert.ok(template, "a Caldari pilot flies a Kestrel");
  const pilot = actors.find(row => row.factionID === factionID && row.role === template.role && !row.retiredAtMs);
  assert.ok(pilot, "the empire has a pilot in the same role");
  for (const key of ["profileID", "doctrineID", "shipTypeID", "equipmentBand", "droneBay", "pilotSkills"]) {
    if (template[key] === undefined) delete pilot[key]; else pilot[key] = structuredClone(template[key]);
  }
  universe._testing.setRuntimeStateForTest(population);
  const usage = universe.inspect.getPilotProductionUsage();
  assert.equal(usage.state, "available");
  assert.equal(usage.has(factionID, kestrel.typeID), true, "the faction's own pilot now flies a Kestrel");
  const bases = industryBases.filter(row => row.factionID === factionID);
  const factory = bases[0], destination = bases.find(row => row.stationID !== factory.stationID);

  const state = require(root + "livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const worker = { pilotID: 1, characterID: 1, name: "Foreign hull maker", career: "manufacturer",
    corporationID: factory.corporationID, factionID, stationID: factory.stationID,
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false, schedulerEligible: true,
      status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
  state.industryPilots = { 1: worker }; state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  state.nextIndustryPilotNumber = 10000;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  const t0 = 1_800_000_000_000;
  economy._testing.setRuntimeStateForTest(state, t0);

  const port = economy._testing.buildPulsePort();
  const view = port.createFactionSupply().stations().find(row => row.stationID === factory.stationID);
  assert.ok(view, "the factory is in the faction view");
  assert.notEqual(catalog.getProductRaceID(kestrel), view.raceID, "the Kestrel is foreign to this factory");
  // A hull of another race that NO pilot of this faction flies: #253 must keep refusing it.
  const unflown = catalog.GOODS.find(good => good.category === catalog.CATEGORY.SHIP && catalog.getProductRaceID(good) &&
    catalog.getProductRaceID(good) !== view.raceID && !usage.has(factionID, good.typeID) && !good.pirateFactionID &&
    industry.getRecipe(good, factory.corporationID));
  assert.ok(unflown, "a foreign hull no pilot of the faction flies exists");
  assert.equal(catalog.getProducerCeiling(view, unflown), 0, "and the building path refuses it");
  assert.ok(catalog.getProducerCeiling(view, kestrel) > 0, "while the building path builds the Kestrel");

  const request = (demandID, good) => ({ demandID, status: "pending", corporationID: factory.corporationID,
    stationID: destination.stationID, requirements: [{ typeID: good.typeID, quantity: 1 }] });
  state.replacementDemands.flown = request("flown", kestrel);
  state.replacementDemands.unflown = request("unflown", unflown);

  const stage = economy._testing.getPulseRegistry().list().find(row => row.id === "demandCoverage");
  assert.ok(stage, "the demand coverage stage is registered");
  await stage.run({ port, pass: new Map([["stockMap", new Map()]]), nowMs: t0 + 1, workBudget: null });

  const flown = state.replacementDemands.flown.requirements[0].supply;
  assert.ok(flown, "the Kestrel request was audited");
  assert.notEqual(flown.blockingReason, "NO_ELIGIBLE_PRODUCER", "a hull the faction's own pilot flies has a producer");
  assert.equal(flown.producerStationID, factory.stationID, "the staffed factory of the pilot's own faction");
  assert.ok(flown.plannedRuns > 0, "a build is planned");
  const recipe = industry.getRecipe(kestrel, factory.corporationID);
  assert.deepEqual(flown.inputRequirements.map(row => row.typeID).sort((a, b) => a - b),
    recipe.materials.map(row => row.typeID).sort((a, b) => a - b), "every Kestrel material is planned as an input");
  assert.ok(flown.inputRequirements.every(row => row.requiredQuantity > 0), "with a quantity to bring to the factory");
  assert.ok(["AWAITING_PRODUCTION_INPUT_FREIGHT", "PRODUCTION_INPUT_STOCK_EXHAUSTED"].includes(flown.blockingReason),
    "the empty factory now waits for materials, not for a producer");

  const refused = state.replacementDemands.unflown.requirements[0].supply;
  assert.ok(refused, "the unflown hull request was audited");
  assert.equal(refused.blockingReason, "NO_ELIGIBLE_PRODUCER", "a hull no pilot of the faction flies is still refused");
  assert.equal(refused.producerStationID, 0);
  assert.deepEqual(refused.inputRequirements, [], "and nothing is ordered for it");
});

test("every pulse stage takes its faction view from the one factory the building path uses", () => {
  const fs = require("node:fs"), path = require("node:path");
  const directory = path.join(__dirname, root, "livingEconomyPulseStages");
  const files = fs.readdirSync(directory).filter(name => name.endsWith(".js"));
  assert.ok(files.includes("17-demandCoverage.js"), "the stage directory is the one the registry loads");
  for (const name of files) {
    const file = path.join(directory, name);
    const source = fs.readFileSync(file, "utf8");
    assert.equal(/\bcreateFactionEconomy\b/.test(source), false,
      `${name} must not assemble its own faction view: spreading the port is how the #253 permit was dropped`);
    if (/\bport\.createFactionSupply\b/.test(source)) {
      assert.ok(require(file).requires.includes("createFactionSupply"), `${name} declares the shared faction view`);
    }
  }
});
