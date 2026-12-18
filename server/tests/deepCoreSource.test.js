"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// MINING-REACH r2 section 3 (owner 04:11 Q3): no seeded T2 BPO or BPC. The Modulated Deep
// Core Strip Miner II (24305) keeps the normal chain: the 17483 Strip Miner I original is
// copied, the copy is invented with 2x Mechanical Engineering (20424) + 2x Laser Physics
// (20413), and the earned BPC builds the module. The 12109 Deep Core Mining Laser I original
// is a T1 ship-fitting module and is not part of that chain. The full copy -> invent -> build
// run for all nine factions is the existing regression row in
// exoticMaterialsMiningModulesWorld.test.js; this file pins the seed and recipe inputs.
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;

test("no 24305 original or BPC is seeded; 17483 and 12109 are 13 of 13", { skip }, () => {
  const authority = require("../src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority");
  const corporations = authority.listCorporations();
  assert.equal(corporations.length, 13);
  for (const corporation of corporations) {
    const types = new Set(corporation.blueprints.map(row => Number(row.blueprintTypeID)));
    assert.equal(types.has(24305), false, `${corporation.corporationID} seeds no T2 strip miner original`);
    assert.equal(types.has(17483), true, `${corporation.corporationID} holds the Strip Miner I original`);
    assert.equal(types.has(12109), true, `${corporation.corporationID} holds the Deep Core Mining Laser I original`);
  }
});

test("the 24305 invention recipe consumes 17483's copy and 20424/20413, never 12109", { skip }, () => {
  const exotic = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
  const id = name => require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName(name);
  const recipe = exotic.getIndex().get(id("Modulated Deep Core Strip Miner II"));
  assert.ok(recipe && recipe.supported, "the installed SDE carries the invention activity");
  assert.equal(recipe.sourceProductTypeID, id("Strip Miner I"), "copied from the Strip Miner I original");
  assert.deepEqual(recipe.datacores.map(core => Number(core.typeID)).sort((a, b) => a - b),
    [20413, 20424], "2x Laser Physics + 2x Mechanical Engineering");
  for (const core of recipe.datacores) assert.equal(Number(core.quantity), 2);
  assert.equal(recipe.requiresSourceCopy, true);
  const inputs = new Set([recipe.sourceBlueprintTypeID, ...recipe.datacores.map(core => Number(core.typeID))]);
  assert.equal(inputs.has(12109), false, "the Deep Core Mining Laser I BPO is not an input");
});
