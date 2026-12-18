"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

test("multi-role miners use legal tier hulls, equipment and the union of mining skills", { skip }, () => {
  const catalog = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog");
  const { validateDoctrine } = require("../src/space/npc/governance/npcDoctrineGovernance");
  const { STRICT_VALIDATION_OPTIONS, itemNameByTypeID } = require("../src/space/npc/governance/doctrineAuthoring");
  const expected = ["Venture", "Retriever", "Skiff", "Mackinaw"];
  for (const [index, tier] of catalog.TIERS.entries()) {
    const fits = catalog.getMiningFits(tier);
    assert.equal(Boolean(fits.ice), index > 0, "Venture cannot harvest ice");
    for (const [family, fit] of Object.entries(fits)) {
      assert.equal(itemNameByTypeID(fit.shipTypeID), expected[index]);
      assert.equal(fit.skillTier, tier);
      assert.equal(fit.miningProfile.resourceFamily, family);
      const result = validateDoctrine(fit, STRICT_VALIDATION_OPTIONS);
      assert.equal(result.success, true, `${fit.doctrineID}: ${result.errorMsg}`);
      assert.ok(fit.pilotSkills.some(skill => skill.name === "Ice Harvesting"));
      assert.ok(fit.pilotSkills.some(skill => skill.name === "Gas Cloud Harvesting"));
      assert.deepEqual(fit.pilotSkills, fits.ore.pilotSkills);
      if (index >= 2 && family !== "ore") {
        assert.ok(fit.modules.some(module => module.name.includes(family === "ice" ? "Ice Harvester II" : "Gas Cloud Harvester II")));
      }
    }
  }
  for (const doctrine of catalog.getMultiRoleMiningDoctrines()) {
    assert.equal(validateDoctrine(doctrine, STRICT_VALIDATION_OPTIONS).success, true, doctrine.doctrineID);
  }
});

test("the real deployment resolver supplies each intended tier hull with its entire named ore fit", { skip }, () => {
  const catalog = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog");
  const profiles = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const resolveFit = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const commonAdvanced = { "Medium Shield Extender II": 2, "Multispectrum Shield Hardener I": 1,
    "Damage Control II": 1, "Medium Core Defense Field Extender I": 2,
    // b30.4 (order 23 / item 34): one deep-core strip miner for Mercoxit.
    "Modulated Strip Miner II": 1, "Modulated Deep Core Strip Miner II": 1, "Mining Laser Upgrade II": 1,
    "Hobgoblin II": 5, "Mining Drone II": 5 };
  const expected = {
    entry: { Venture: 1, "1MN Afterburner I": 1, "Small Shield Extender I": 1,
      "Multispectrum Shield Hardener I": 1, "Small Core Defense Field Extender I": 2,
      "Miner I": 2, "Mining Laser Upgrade I": 1, "Hobgoblin I": 1, "Mining Drone I": 1 },
    competent: { Retriever: 1, "Medium Shield Extender I": 2, "Damage Control I": 1,
      "Medium Core Defense Field Extender I": 2, "Strip Miner I": 1, "Modulated Deep Core Strip Miner II": 1,
      "Mining Laser Upgrade I": 1, "Hobgoblin I": 5, "Mining Drone I": 5 },
    experienced: { Skiff: 1, ...commonAdvanced },
    specialist: { Mackinaw: 1, ...commonAdvanced },
  };
  for (const tier of catalog.TIERS) {
    const ore = catalog.getMiningFits(tier).ore;
    const actor = { ...ore, actorID: `ore-fit:${tier}`, profileID: profiles.getLivingProfileID(ore.doctrineID) };
    const fit = resolveFit(actor);
    assert.ok(fit, `${tier} must resolve rather than defer its grant`);
    assert.equal(fit.shipTypeID, ore.shipTypeID);
    const hull = registry.resolveItemByTypeID(fit.shipTypeID);
    assert.equal(hull.name, Object.keys(expected[tier])[0]);
    assert.equal(hull.groupName, tier === "entry" ? "Frigate" : tier === "competent" ? "Mining Barge" : "Exhumer");
    const byName = Object.fromEntries(fit.items.map(item => [registry.resolveItemByTypeID(item.typeID).name, item.quantity]));
    assert.deepEqual(byName, expected[tier], `${tier}: hull, tank, rigs, harvesters and drones`);
  }
});

test("saved specialist Hulks keep legal ore, ice and gas profiles until loss; replacement supply asks for a Mackinaw", { skip }, () => {
  const catalog = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog");
  const authoring = require("../src/space/npc/governance/doctrineAuthoring");
  const profiles = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const resolver = require("../src/space/npc/ambientTraffic/livingDeploymentFits")
    .createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const { createMiningFitMetadata, replacementFit, reservePackages } = require("../src/_secondary/multiRoleMiningFits");
  const legacy = catalog.getMultiRoleMiningDoctrine("lu_miner_specialist_ore_v1");
  const actor = { ...legacy, actorID: "saved-hulk", stockDrawn: true, profileID: profiles.getLivingProfileID(legacy.doctrineID) };
  const metadata = createMiningFitMetadata({ getFits: catalog.getMiningFits, getSupportFits: () => null,
    profileID: profiles.getLivingProfileID, assignDoctrine: Object.assign,
    mergeSkills: require("../src/space/npc/governance/doctrineFallbacks").mergePilotSkillLists });
  assert.equal(authoring.itemNameByTypeID(actor.shipTypeID), "Hulk");
  assert.equal(catalog.getMiningFits("experienced", actor).ore.shipTypeID, actor.shipTypeID,
    "every current Hulk is retained even if the old pilot's saved tier differs");
  metadata.configure(actor);
  for (const family of ["ore", "ice", "gas"]) {
    assert.equal(actor.miningFits[family].shipTypeID, legacy.shipTypeID);
    assert.equal(actor.miningFits[family].doctrineID, `lu_miner_specialist_${family}_v1`);
  }
  assert.ok(!reservePackages(actor, resolver).some(row => row.kind === "tier-upgrade"));
  const before = structuredClone(actor);
  const replacement = replacementFit(actor, { getFits: catalog.getMiningFits,
    profileID: profiles.getLivingProfileID, resolveFit: resolver });
  assert.equal(authoring.itemNameByTypeID(replacement.shipTypeID), "Mackinaw");
  assert.equal(replacement.deploymentItems.find(item => item.typeID === replacement.shipTypeID).quantity, 1);
  assert.deepEqual(actor, before, "a replacement request does not change lost-ship evidence or custody");
  metadata.configure(actor, { replacingHull: true });
  assert.equal(authoring.itemNameByTypeID(actor.miningFits.ore.shipTypeID), "Mackinaw");
  assert.equal(actor.shipTypeID, legacy.shipTypeID, "metadata alone does not issue a new ship");
  const fresh = { role: "miner", skillTier: "specialist", pilotSkills: [] };
  const { createPopulationPasses } = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses");
  createPopulationPasses({ resolveProfileID: profiles.getLivingProfileID })
    .applyTierHullLadder({ actors: { fresh }, flights: {} });
  assert.equal(authoring.itemNameByTypeID(fresh.shipTypeID), "Mackinaw");
  assert.equal(fresh.doctrineID, "lu_miner_specialist_ore_v2");
});

test("all nine factions retain mining recipes with the integrated T1 authority and T2 copy policy", { skip }, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const { recipe } = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
  const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const owners = [...new Map(EMPLOYERS.map(owner => [owner.factionID, owner])).values()];
  assert.equal(owners.length, 9);
  for (const name of ["Gas Cloud Scoop I", "Gas Cloud Harvester I", "Gas Cloud Harvester II",
    "Ice Harvester I", "Ice Harvester II", "Ice Harvester Upgrade I", "Ice Harvester Upgrade II"]) {
    const good = catalog.TRADE_GOODS.find(row => row.name === name);
    assert.ok(good, name);
    assert.equal(good.category, catalog.CATEGORY.MINING_MODULE);
    for (const owner of owners) {
      const authority = recipe(good, catalog, undefined, 1, owner.corporationID);
      // #261/#262 baa3c6a6 X7 makes every advanced recipe use finite copies.
      const advanced = good.factionRecipe.kind === "advanced";
      assert.equal(authority.permanentAccess, !advanced, `${owner.factionID}:${name}`);
      assert.equal(authority.finiteRuns === true, advanced, `${owner.factionID}:${name}`);
      assert.ok(authority.materials.length > 0);
      assert.ok(authority.materials.every(material => material.quantityPerRun > 0));
      assert.ok(catalog.getProductProductionFactor({ factionID: owner.factionID,
        factionResourceAccess: true, industryStrength: 1 }, good) > 0);
    }
  }
});

test("a grounded historical miner keeps its S1 manifest; a new pilot receives its tier barge before genesis", { skip }, () => {
  const { createPopulationPasses } = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses");
  const catalog = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog");
  const original = { actorID: "historical", role: "miner", skillTier: "competent",
    doctrineID: "legacy-venture", profileID: "legacy-profile", shipTypeID: catalog.getMiningFits("entry").ore.shipTypeID,
    pilotSkills: [], stockDrawn: false, stockGeneration: 0, stockFitRecovery: { classification: "our-error-genesis" } };
  const fresh = { ...original, actorID: "new-pilot" };
  delete fresh.stockDrawn; delete fresh.stockFitRecovery;
  const passes = createPopulationPasses({ resolveProfileID: id => `profile:${id}` });
  passes.applyTierHullLadder({ actors: { historical: original, fresh }, flights: {} });
  assert.equal(original.doctrineID, "legacy-venture"); assert.equal(original.profileID, "legacy-profile");
  assert.equal(original.shipTypeID, catalog.getMiningFits("entry").ore.shipTypeID);
  assert.deepEqual(original.stockFitRecovery, { classification: "our-error-genesis" });
  assert.equal(fresh.doctrineID, catalog.getMiningFits("competent").ore.doctrineID);
  assert.equal(fresh.shipTypeID, catalog.getMiningFits("competent").ore.shipTypeID);
});
