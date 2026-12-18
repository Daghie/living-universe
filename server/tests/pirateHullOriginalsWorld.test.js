"use strict";
require("./helpers/testEnv")({ livingEconomy: true, blueprintOriginalsInUse: true });
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const test = require("node:test"), assert = require("node:assert/strict");
const { PIRATE_HULL_NAMES } = require("../../tools/build-faction-hull-bills");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const exotic = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
const genesis = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis");

test.after(() => require("../src/gameStore")._closeSqliteForTests());
const goodByName = name => catalog.GOODS.find(row => row.name === name);

for (const name of PIRATE_HULL_NAMES) test(`R1 ${name}: permanent original and native own NET`, { skip }, () => {
  const good = goodByName(name);
  const hull = exotic.getCatalog().pirateHull(name);
  const owner = owners.EMPLOYERS.find(row => row.factionID === hull.factionID);
  const net = exotic.getCatalog().pirate(hull.factionID);
  const recipe = industry.getRecipe(good, owner.corporationID);
  assert.equal(recipe.finiteRuns === true, false, `${name}: no finite copies`);
  assert.equal(recipe.permanentAccess, true, name);
  assert.equal(recipe.materials.find(row => row.typeID === net.ingredientTypeID)?.quantityPerRun,
    hull.netPerHull, `${name}: physical own-faction NET at native quantity`);
  for (const typeID of [34, 35, 36]) assert.ok(recipe.materials.some(row =>
    row.typeID === typeID && row.quantityPerRun > 0), `${name}: mineral ${typeID}`);
});

async function checkManufacturing(t, name, factionName = "Guristas Pirates", missingNativeBlueprint = false) {
  const good = goodByName(name);
  const libraries = authority.listCorporations().filter(row => row.factionName === factionName);
  const library = libraries.find(row => row.blueprints.some(entry => entry.productTypeID === good.typeID)) || libraries[0];
  const employer = owners.EMPLOYERS.find(row => row.factionName === factionName && (row.pirate || row.specialty === "industry"));
  const corporationID = employer.corporationID;
  const factionID = employer.factionID;
  t.mock.method(authority, "listCorporations", () => libraries);
  assert.equal(genesis.runGenesis({ force: true }).failures, 0);
  if (missingNativeBlueprint) {
    assert.equal(require("../src/services/industry/industryStaticData").getBlueprintDefinitionByProductTypeID(good.typeID), null);
    assert.equal(industry.getRecipe(good, corporationID).blueprintTypeID, good.typeID, "no native blueprint: product-ID fallback");
  }
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const station = { stationID: library.headquarters.stationID, systemID: library.headquarters.systemID,
    corporationID, factionID, factionResourceAccess: true,
    security: -0.5, hubTier: "local", demand: {}, production: {} };
  t.mock.method(catalog, "getProducerCeiling", (_station, item) => item.typeID === good.typeID ? 1 : 0);
  const datacores = new Set(exotic.getCatalog().datacores.map(row => row.typeID));
  const balances = new Map();
  const getStockRow = (_map, _stationID, typeID) => ({ quantity: typeID === good.typeID || datacores.has(typeID)
    ? 0 : balances.get(typeID) ?? 1_000_000_000, price: 1 });
  const now = 1_800_000_000_000;
  const candidate = industry._testing.buildCandidate(state, new Map(), getStockRow, station, good, now,
    { priorityDemandUnits: 1, priorityRequirementKind: "hull" });
  assert.ok(candidate, `${name}: manufacturing candidate`);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Guristas Manufacturer",
    career: "manufacturer", stationID: station.stationID, corporationID,
    factionID, skills: {}, identityStatus: "authoritative", countsAsPopulation: true,
    employerPolicyGrandfathered: true, researchSpecialization: true, manufacturingSlots: 1, scienceSlots: 1,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const failures = [];
  const planned = t.mock.method(exotic.industry, "planInvention");
  await industry.process(state, new Map(), { stations: [station], allStations: [station], factionScoped: true,
    priorityRequirements: [{ typeID: good.typeID, remainingQuantity: 1, requirementKind: "hull",
      corporationID, stationID: station.stationID, preferredProducerStationID: station.stationID }],
    getStockRow, adjustStock: async adjustment => {
      const typeID = adjustment.good.typeID;
      const next = getStockRow(null, station.stationID, typeID).quantity + adjustment.deltaQuantity;
      assert.ok(next >= 0, `funded input ${typeID}`);
      balances.set(typeID, next);
      return { success: true };
    }, addEvent: () => {}, reportFailure: (_stage, _item, error) => failures.push(error.message),
  }, now);
  assert.deepEqual(failures, []);
  const jobs = Object.values(state.industryJobs);
  t.diagnostic(JSON.stringify({ hull: name, recipeBlueprintTypeID: candidate.recipe.blueprintTypeID,
    permanentAccess: candidate.recipe.permanentAccess, finiteRuns: candidate.recipe.finiteRuns === true,
    jobs: jobs.map(job => ({ activity: job.activity, blueprintAssetID: job.blueprintAssetID,
      blueprintTypeID: job.blueprintTypeID })), inventionPlans: planned.mock.callCount() }));
  assert.equal(jobs.length, 1, `${name}: one job starts without datacores`);
  assert.equal(jobs[0].activity, "manufacturing");
  assert.equal(jobs[0].productTypeID, good.typeID);
  assert.equal(jobs[0].blueprintTypeID, good.typeID, "existing product-based recipe identity is retained");
  assert.equal(jobs[0].blueprintAssetID, null, "permanent access uses the existing direct manufacturing path");
  assert.deepEqual(state.industryBlueprints, {}, "direct manufacturing creates no blueprint asset");
  assert.equal(planned.mock.callCount(), 0, "no invention or pirate research is planned");
  assert.ok(jobs[0].inputs.every(row => !datacores.has(row.typeID)), "no datacores spent");
}

test("R2 Gila starts direct permanent manufacturing with zero datacores and no research", { skip },
  t => checkManufacturing(t, "Gila"));
test("Mamba keeps its existing direct permanent manufacturing path", { skip },
  t => checkManufacturing(t, "Mamba"));
test("empire Covetor keeps its existing direct permanent manufacturing path", { skip },
  t => checkManufacturing(t, "Covetor", "Caldari State"));
test("Arbalest without a native blueprint keeps its product ID and directly manufactures", { skip },
  t => checkManufacturing(t, "'Arbalest' Cruise Launcher I", "Guristas Pirates", true));
