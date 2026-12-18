"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

test("a real empire recipe builds one premium spare without requiring or reserving its fittings", {
  skip: world.available ? false : world.reason,
}, async t => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const stateStore = require(root + "livingEconomyState");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const hull = itemTypeIDByName("Cerberus"), ordinary = itemTypeIDByName("Caracal");
  const good = catalog.getGood(hull);
  const doctrine = require("../src/space/npc/governance/packageDoctrineCatalog").getPackageDoctrines()
    .find(d => d.role === "police" && d.heritage === "caldari" && d.shipTypeID === hull);
  assert.ok(doctrine, "the authored Caldari police doctrine intends the named Cerberus hull");
  assert.equal(require("../src/space/npc/governance/npcDoctrineGovernance").validateDoctrine(doctrine,
    require("../src/space/npc/governance/doctrineAuthoring").STRICT_VALIDATION_OPTIONS).success, true);
  const actor = { ...Object.values(population.actors).find(a => a.factionID === 500001), role: "police" };
  require("../src/space/npc/governance/actorLoadout").assignDoctrine(actor, doctrine, { profileID: doctrine.doctrineID });
  assert.equal(actor.shipTypeID, hull);
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const fit = resolveFit(actor); assert.ok(fit, "the actual doctrine passes validateDoctrine");
  const factory = ledger.factionAccess.productionStations().find(s => s.factionID === 500001);
  assert.ok(factory);
  const usage = require("../src/_secondary/factionPilotProductionUsage").createFactionPilotProductionUsage({
    getEmployer: require(root + "factionProductionOwners").getEmployer,
    resolveFit: a => a.shipTypeID === hull ? fit : { shipTypeID: ordinary, items: [{ typeID: ordinary, quantity: 1 }] },
  });
  usage.replacePopulation(Array.from({ length: 100 }, (_, n) => ({ ...actor, actorID: `spare-${n}`,
    corporationID: factory.corporationID, factionID: factory.factionID, shipTypeID: n < 10 ? hull : ordinary })));
  const state = stateStore.buildDefaultState(); industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Spare builder", career: "manufacturer",
    corporationID: factory.corporationID, factionID: factory.factionID, stationID: factory.stationID,
    manufacturerIdentityID: "manufacturer:spare-world", authoritativeManufacturerID: "manufacturer:spare-world",
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    manufacturingSlots: 3, scienceSlots: 1, researchSpecialization: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10; state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog,
    pilotProductionUsage: usage.snapshot(), getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw Error("spare reached public stock"); },
    commitFactionSource: () => { assert.equal(stateStore.writeState(state).success, true); stateStore.flushDurably(); },
  });
  const station = supply.stations().find(s => s.stationID === factory.stationID && s.corporationID === factory.corporationID);
  const recipe = industry.getRecipe(good, factory.corporationID);
  assert.equal(recipe.finiteRuns, true); assert.ok(recipe.materials.length > 1, "the real empire material bill");
  const pool = ledger.factionResources;
  const credit = (token, items) => { assert.equal(pool.credit({ corporationID: factory.corporationID,
    stationID: factory.stationID, token, items }).success, true); };
  credit("spare-real-materials", recipe.materials.map(m => ({ typeID: m.typeID, quantity: m.quantityPerRun * 3 })));
  const fitItems = fit.items.filter(i => i.typeID !== hull);
  const missing = fitItems.find(i => !recipe.materials.some(m => m.typeID === i.typeID));
  assert.ok(missing);
  credit("spare-partial-fit", fitItems.filter(i => i.typeID !== missing.typeID));
  const copy = industry._testing.createBlueprintAsset(state, { corporationID: factory.corporationID,
    stationID: factory.stationID, blueprintTypeID: recipe.blueprintTypeID, blueprintName: recipe.blueprintName,
    productTypeID: hull, productTypeName: "Cerberus", original: false, materialEfficiency: 2,
    timeEfficiency: 4, runsRemaining: 3 }, 1);
  // Only the Cerberus has a stock target in this fixture. The recipe, faction
  // pool, fit, copy, worker, scheduler, reservations and completions are real.
  const ceiling = catalog.getProducerCeiling;
  t.mock.method(catalog, "getProducerCeiling", (s, g) => g.typeID === hull ? ceiling(s, g) : 0);
  const deps = { ...supply, stations: [station], allStations: supply.stations(), factionScoped: true, addEvent() {} };
  const now = 1_800_000_000_000;
  // Owner, 4 Oct evening: every hull builds before its fit is ready (see
  // docs/EXOTIC-MATERIALS.md). Fittings never enter its material reservation.
  const beforeInputs = new Map(recipe.materials.map(m => [m.typeID,
    pool.available(factory.factionID, m.typeID, factory.stationID)]));
  const beforeFit = new Map(fitItems.map(item => [item.typeID,
    pool.available(factory.factionID, item.typeID, factory.stationID)]));
  assert.equal(beforeFit.get(missing.typeID), 0, "the full fitting is deliberately unavailable");
  await industry.process(state, new Map(), deps, now);
  const jobs = Object.values(state.industryJobs).filter(j => j.productTypeID === hull);
  assert.equal(jobs.length, 1); const job = jobs[0];
  assert.equal(job.premiumSpare, true); assert.equal(job.productQuantity, 1);
  assert.equal(job.manufacturerIdentityID, state.industryPilots[1].manufacturerIdentityID);
  assert.equal(copy.runsRemaining, 2);
  assert.equal(pool.available(factory.factionID, hull, factory.stationID), 0);
  for (const input of job.inputs) assert.equal(pool.available(factory.factionID, input.typeID, factory.stationID),
    beforeInputs.get(input.typeID) - input.quantity, "the recorded finite material bill is spent once");
  for (const item of fitItems) {
    assert.ok(!job.inputs.some(input => input.typeID === item.typeID), "no fitting is reserved as hull input");
    assert.equal(pool.available(factory.factionID, item.typeID, factory.stationID), beforeFit.get(item.typeID));
  }
  await industry.process(state, new Map(), deps, now + 1);
  assert.equal(Object.values(state.industryJobs).filter(j => j.productTypeID === hull).length, 1);
  assert.equal(copy.runsRemaining, 2, "a repeated pulse does not install a second spare");
  await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 1);
  await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 2);
  assert.equal(pool.available(factory.factionID, hull, factory.stationID), 1, "one credited hull, once");
  for (const item of fitItems) assert.equal(pool.available(factory.factionID, item.typeID, factory.stationID),
    beforeFit.get(item.typeID), "completion preserves every independent fitting balance");
  credit("spare-final-fit-item", [missing]);
  for (const item of fitItems) assert.ok(pool.available(factory.factionID, item.typeID, factory.stationID) >= item.quantity);
  const deferred = Number(state.metrics.industryPremiumHullDeferred) || 0;
  await industry.process(state, new Map(), deps, job.endsAtMs + 600_000);
  assert.equal(Object.values(state.industryJobs).filter(j => j.productTypeID === hull).length, 1);
  assert.ok(state.metrics.industryPremiumHullDeferred > deferred);
  assert.equal(copy.runsRemaining, 2, "no second spare consumes another copy run");
});
