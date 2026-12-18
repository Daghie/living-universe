"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const skip = reference.requireTables(["itemTypes", "industryBlueprints", "reprocessingStatic"]);
const test = require("node:test"), assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
test.after(() => require("../src/gameStore")._closeSqliteForTests());

for (const [name, blueprintTypeID] of [["Mamba", 78367], ["Gila", 17715], ["Covetor", 17476]]) {
  test(`${name}: permanent recipe retains its existing product-based blueprint identity`, { skip }, () => {
    const good = catalog.GOODS.find(row => row.name === name);
    const recipe = industry.getRecipe(good, 1000127);
    assert.equal(recipe.blueprintTypeID, blueprintTypeID);
    assert.equal(recipe.permanentAccess, true);
    assert.equal(recipe.finiteRuns === true, false);
  });
}

// Complete recipe snapshots captured on 4b8cf5f8 before the runtime/data change.
for (const [name, corporationID, hash] of [
  ["Taranis", 98190102, "7581987e250ed844a00be09334507d1147e28484d34dc55044d08dc73d079af7"],
  ["Taranis", 1000127, "eab189de4c1a3f7ea1afb2c5c3053c15b8e0500c4701ff8b6f7f3cc2093d805e"],
  ["Hammerhead II", 98190102, "45a1b65e2b400bc1777800a8d7646275eeee2e38dfc9d3377a7a00fe4fae6c94"],
  ["Hammerhead II", 1000127, "34047d052519160f73be3e6e6021ffae4b56d417cf00a852725b5452d5fa3b83"],
]) {
  test(`R2e ${name} / ${corporationID}: entire advanced recipe stays unchanged`, { skip }, () => {
    const good = catalog.GOODS.find(row => row.name === name);
    const recipe = industry.getRecipe(good, corporationID);
    assert.equal(recipe.blueprintTypeID, good.typeID);
    assert.equal(recipe.finiteRuns, true);
    assert.equal(recipe.permanentAccess, false);
    assert.equal(createHash("sha256").update(JSON.stringify(recipe)).digest("hex"), hash);
  });
}
