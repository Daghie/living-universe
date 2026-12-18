"use strict";

require("./helpers/testEnv")({ livingEconomy: true, blueprintOriginalsInUse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();

test("the T1 access grant counts a real faction library original before granting missing designs", {
  skip: world.available ? false : world.reason,
}, () => {
  const holdings = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintHoldings");
  assert.equal(require("../src/space/npc/ambientTraffic/livingEconomyBlueprintGenesis")
    .runGenesis({ force: true }).success, true);
  assert.equal(holdings.isEnabled(), true);
  const exotic = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS;
  let selected;
  for (const owner of owners.filter(row => row.specialty === "industry")) {
    const station = catalog.getFactionIndustryStation({ stationID: owner.registeredStationID,
      corporationID: owner.corporationID, factionID: owner.factionID, raceID: owner.raceID });
    assert.ok(station);
    for (const good of goods) {
      const recipe = exotic.getIndex().get(good.typeID);
      if (!recipe?.requiresSourceCopy || exotic.industry.factionHoldsT1Original(recipe.sourceProductTypeID)) continue;
      const original = holdings.findOriginal(owner.corporationID, recipe.sourceBlueprintTypeID, recipe.sourceProductTypeID);
      if (!original) continue;
      if (catalog.getProducerCeiling(station, good) > 0) {
        selected = { owner, good, recipe, station, original }; break;
      }
    }
    if (selected) break;
  }
  assert.ok(selected, "a real held original outside registered T1 access is required");
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const station = { ...selected.station, factionResourceAccess: true };
  assert.equal(exotic.t1Access.grant(state, [station], 100), 1);
  const receipt = state.industryT1AccessGrants[selected.owner.factionID];
  const product = receipt.products.find(row => row.productTypeID === selected.good.typeID);
  assert.ok(product, "the faction already may build this advanced product");
  assert.equal(product.previouslyAvailable, true, "a real original counts even before economy adoption");
  assert.equal(receipt.waitingBefore, receipt.products.filter(row => {
    const recipe = exotic.getIndex().get(row.productTypeID);
    return !exotic.industry.factionHoldsT1Original(recipe.sourceProductTypeID) &&
      !holdings.findOriginal(selected.owner.corporationID, recipe.sourceBlueprintTypeID, recipe.sourceProductTypeID);
  }).length);
  assert.equal(receipt.waitingAfter, 0);
  const cold = structuredClone(state), before = structuredClone(receipt);
  assert.equal(exotic.t1Access.grant(cold, [station], 200), 0);
  assert.deepEqual(cold.industryT1AccessGrants[selected.owner.factionID], before);
  assert.equal(Object.keys(state.industryBlueprints).length, 0, "the access grant creates no blueprint items");
});
