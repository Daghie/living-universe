"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const skip = world.available ? reference.requireTables(["industryBlueprints", "researchFieldAuthority"]) : world.reason;

test("all nine factions copy, invent and build the five mining modules using their installed bills", { skip }, async t => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const exotic = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
  const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const runtime = require("../src/services/industry/industryRuntimeState");
  const invention = require("../src/_secondary/exoticMaterials/factionInvention");
  const modules = [
    ["Damage Control II", "Damage Control I", ["Nanite Engineering", "Molecular Engineering"]],
    ["Medium Shield Extender II", "Medium Shield Extender I", ["Hydromagnetic Physics", "Quantum Physics"]],
    ["Modulated Strip Miner II", "Strip Miner I", ["Mechanical Engineering", "Laser Physics"]],
    // b30.4 (order 23, N4): the deep-core strip miner is invented from the same Strip Miner I blueprint.
    ["Modulated Deep Core Strip Miner II", "Strip Miner I", ["Mechanical Engineering", "Laser Physics"]],
    ["Mining Laser Upgrade II", "Mining Laser Upgrade I", ["Mechanical Engineering", "Laser Physics"]],
  ];
  let pilot;
  t.mock.method(workforce, "choosePilot", () => pilot);
  const factions = [...new Map(owners.EMPLOYERS.filter(e => e.specialty === "industry" || e.pirate)
    .map(e => [e.factionID, e])).values()];
  assert.equal(factions.length, 9);
  for (const owner of factions) for (const [name, sourceName, fields] of modules) {
    await t.test(`${owner.factionName}: ${name}`, async () => {
      const good = catalog.GOODS.find(g => g.name === name);
      const recipe = exotic.getIndex().get(good.typeID);
      assert.equal(recipe.supported, true);
      assert.equal(catalog.getGood(recipe.sourceProductTypeID).name, sourceName);
      assert.deepEqual(recipe.datacores.map(c => [exotic.getCatalog().get(c.typeID).name, c.quantity]).sort(),
        fields.map(field => [`Datacore - ${field}`, 2]).sort());
      const state = stateStore.buildDefaultState();
      industry._testing.ensureIndustryState(state);
      const stationID = owner.registeredStationID || catalog.STATIONS.find(s =>
        owners.getEmployer(s.corporationID)?.factionID === owner.factionID)?.stationID;
      const station = { ...catalog.getFactionIndustryStation({ stationID,
        corporationID: owner.corporationID, factionID: owner.factionID, raceID: owner.raceID }),
      factionResourceAccess: true };
      assert.ok(station.stationID > 0);
      pilot = { pilotID: 1, name: "Mining module scientist", skills: {} };
      const balances = new Map(), receipts = new Set();
      const account = { factionID: owner.factionID, cashISK: 100_000_000, escrowISK: 0 };
      const read = (_map, _stationID, typeID) => ({ quantity: balances.get(typeID) || 0, price: 1 });
      const deps = { getStockRow: read, quoteCopyInstallationCost: runtime.quoteCopyInstallationCost,
        accountForCopyInstallation: () => account, checkpointCopyInstallation: () => true,
        adjustStock: async adjustment => {
          if (!receipts.has(adjustment.adjustmentID)) {
            const next = (balances.get(adjustment.good.typeID) || 0) + adjustment.deltaQuantity;
            assert.ok(next >= 0, "only finite fixture stock can be spent");
            balances.set(adjustment.good.typeID, next);
            receipts.add(adjustment.adjustmentID);
          }
          return { success: true };
        } };
      exotic.t1Access.grant(state, [station], 1);
      assert.equal(exotic.t1Access.permits(state, owner.corporationID, recipe), true);
      const candidate = { good, recipe: industry.getRecipe(good, owner.corporationID),
        station, runs: 1, outputQuantity: 1, inputs: [], demandDriven: true };
      assert.equal(candidate.recipe.finiteRuns, true);
      const copyJob = await industry._testing.startInvention(state, candidate, new Map(), deps, 1_000_000);
      assert.equal(copyJob.activity, "copying");
      assert.equal(copyJob.inventionFor, good.typeID);
      assert.ok(copyJob.installationReceipt.amountISK > 0);
      assert.equal(account.cashISK, 100_000_000 - copyJob.installationReceipt.amountISK);
      const original = state.industryBlueprints[copyJob.blueprintAssetID];
      assert.equal(original.original, true);
      assert.equal(original.blueprintTypeID, recipe.sourceBlueprintTypeID);
      assert.equal(copyJob.durationSeconds, Math.max(1, Math.round(recipe.sourceCopyingSeconds * 10 *
        workforce.scienceTimeMultiplier(pilot, "copying") * industry._testing.getTimeScale())));
      assert.equal(await industry._testing.completeJob(state, copyJob, new Map(), deps, copyJob.endsAtMs - 1), false);
      assert.equal(await industry._testing.completeJob(state, copyJob, new Map(), deps, copyJob.endsAtMs), true);
      const source = exotic.industry.pickSourceCopy(state.industryBlueprints, owner.corporationID, recipe.sourceBlueprintTypeID);
      assert.equal(source.runsRemaining, 10);
      balances.set(recipe.datacores[0].typeID, 2);
      assert.equal(await industry._testing.startInvention(state, candidate, new Map(), deps, copyJob.endsAtMs + 1), null,
        "one field never pays a two-field invention bill");
      assert.equal(source.runsRemaining, 10);
      balances.set(recipe.datacores[1].typeID, 2);
      const plan = exotic.industry.planInvention({ candidate, pilot, available: typeID => balances.get(typeID) || 0 });
      assert.equal(plan.ok, true);
      assert.ok(plan.chance > 0 && plan.chance < 1, "the installed success chance is retained");
      // Pick a deterministic successful job identity without modifying its chance.
      while (!invention.rollSucceeds(`LEI-${String(state.nextIndustryJobNumber).padStart(8, "0")}`, plan.chance))
        state.nextIndustryJobNumber++;
      const attempt = await industry._testing.startInvention(state, candidate, new Map(), deps, copyJob.endsAtMs + 2);
      assert.equal(attempt.activity, "invention");
      assert.equal(attempt.inventionChance, plan.chance);
      assert.equal(source.runsRemaining, 9);
      for (const core of recipe.datacores) assert.equal(balances.get(core.typeID), 0);
      assert.equal(await industry._testing.reserveInputs(state, attempt, new Map(), deps, attempt.startedAtMs + 1), true);
      assert.equal(source.runsRemaining, 9, "retrying a reservation spends no second run");
      assert.equal(await industry._testing.completeJob(state, attempt, new Map(), deps, attempt.endsAtMs - 1), false);
      assert.equal(await industry._testing.completeJob(state, attempt, new Map(), deps, attempt.endsAtMs), true);
      assert.equal(attempt.inventionSucceeded, true);
      const earned = state.industryBlueprints[attempt.inventedBlueprintAssetID];
      assert.equal(earned.original, false);
      assert.ok(earned.runsRemaining > 0);
      assert.equal(industry._testing.createManufacturingJob(state, candidate, earned, pilot, new Map(), read,
        attempt.endsAtMs + 1), null, "an earned copy cannot replace missing assembly materials");
      assert.equal(balances.get(good.typeID) || 0, 0);
      for (const input of candidate.recipe.materials) balances.set(input.typeID, input.quantityPerRun);
      const before = new Map(balances), runs = earned.runsRemaining;
      const build = industry._testing.createManufacturingJob(state, candidate, earned, pilot, new Map(), read,
        attempt.endsAtMs + 2);
      assert.ok(build);
      assert.equal(await industry._testing.reserveInputs(state, build, new Map(), deps, build.createdAtMs), true);
      assert.equal(earned.runsRemaining, runs - 1);
      for (const input of build.inputs) assert.equal(balances.get(input.typeID), before.get(input.typeID) - input.quantity);
      assert.equal(await industry._testing.completeJob(state, build, new Map(), deps, build.endsAtMs - 1), false);
      assert.equal(balances.get(good.typeID) || 0, 0);
      assert.equal(await industry._testing.completeJob(state, build, new Map(), deps, build.endsAtMs), true);
      assert.equal(balances.get(good.typeID), 1);
    });
  }
});
