"use strict";
require("./helpers/testEnv")();
// b22 C3 #253 (owner, 8 Nov 2026): datacore supply 6x, config-tunable, weighted to Quantum + Hydromagnetic
// Physics for the sale pile. Spec: SPEC-b22-C3-surplus-datacores-20261109 sections 3a / 3b weights.
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../src/_secondary/exoticMaterials/exoticPolicy");
const { createExoticCatalog } = require("../src/_secondary/exoticMaterials/exoticCatalog");

test("3a default multiplier is 10: 80 datacores/day at a reference faction, the 28-day cap follows (2240)", () => {
  assert.equal(policy.DATACORE_VERIFICATION_MULTIPLIER, 10, "the constant is the fallback and holds the new default");
  assert.equal(policy.dailyRate("datacore", { pilots: 1000 }), 80);
  assert.equal(policy.laneCap("datacore", { pilots: 1000 }), 80 * 28);
  // ~527 pilots (the design's ~58/day figure): 80 x sqrt(0.527)
  assert.ok(Math.abs(policy.dailyRate("datacore", { pilots: 527 }) - 80 * Math.sqrt(0.527)) < 1e-9);
  assert.ok(policy.dailyRate("datacore", { pilots: 527 }) > 57.9 && policy.dailyRate("datacore", { pilots: 527 }) < 58.2);
});
test("3a the configured multiplier scales the datacore lane and its cap; other lanes are unchanged", () => {
  assert.equal(policy.dailyRate("datacore", { pilots: 1000, datacoreMultiplier: 3 }), 24);
  assert.equal(policy.dailyRate("datacore", { pilots: 1000, datacoreMultiplier: 10 }), 80);
  assert.equal(policy.laneCap("datacore", { pilots: 1000, datacoreMultiplier: 10 }), 80 * 28);
  assert.equal(policy.dailyRate("decryptor", { pilots: 1000, datacoreMultiplier: 10 }), 1 / 6);
  assert.equal(policy.dailyRate("ownIngredient", { pilots: 1000, pirate: true, datacoreMultiplier: 10 }), 24);
  assert.equal(policy.dailyRate("relicLoot", { pilots: 1000, datacoreMultiplier: 10 }), 16);
});
test("3a an invalid multiplier (0, 11, negative, NaN, text, null) falls back to the default 10, never to 0 or unbounded", () => {
  for (const bad of [0, 0.5, 11, 1000, -1, -3, NaN, "x", "abc", null, Infinity]) {
    assert.equal(policy.dailyRate("datacore", { pilots: 1000, datacoreMultiplier: bad }), 80, "bad value " + bad);
  }
  assert.equal(policy.dailyRate("datacore", { pilots: 1000, datacoreMultiplier: 1 }), 8, "the minimum 1 is valid");
});
test("3a the config key exists: default 10, min 1, max 10, in config/xeve.json and the loaded config", () => {
  const json = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "../../config/xeve.json"), "utf8"));
  assert.equal((json.livingEconomy || json).livingEconomyDatacoreSupplyMultiplier, 10);
  assert.equal(require("../src/config").livingEconomyDatacoreSupplyMultiplier, 10);
});

// Sale-pile weights (used by 3b): Quantum 3, Hydromagnetic 3, every other datacore 1.
const NAMES = require("../src/_secondary/exoticMaterials/exoticCatalog").DATACORES;
const catalog = createExoticCatalog({ resolveName: name => 1000 + NAMES.indexOf(name) + 1 });
test("3a sale weights: Quantum and Hydromagnetic Physics 3, the other 15 datacores 1; chooseTypes splits 3:3:1 each", () => {
  const weights = policy.saleWeights(catalog.datacores);
  assert.equal(weights.size, 17);
  const byName = new Map(catalog.datacores.map(row => [row.name, weights.get(row.typeID)]));
  assert.equal(byName.get("Datacore - Quantum Physics"), 3);
  assert.equal(byName.get("Datacore - Hydromagnetic Physics"), 3);
  assert.equal([...byName.values()].filter(weight => weight === 1).length, 15);
  const split = policy.chooseTypes(21 * 10, weights, new Map());
  const count = name => split.find(row => row.typeID === catalog.datacores.find(c => c.name === name).typeID).quantity;
  assert.equal(count("Datacore - Quantum Physics"), 30);
  assert.equal(count("Datacore - Hydromagnetic Physics"), 30);
  assert.equal(count("Datacore - Laser Physics"), 10);
  assert.equal(split.reduce((sum, row) => sum + row.quantity, 0), 210);
});
test("3a sale weights tolerate a type missing from the catalog (an unresolved name is simply absent)", () => {
  const partial = catalog.datacores.filter(row => row.name !== "Datacore - Quantum Physics");
  const weights = policy.saleWeights(partial);
  assert.equal(weights.size, 16);
  assert.equal([...weights.values()].filter(weight => weight === 3).length, 1);
});

// MINING-REACH r2 (owner 6 Dec 2026): a grounded 24305 fit is fed. Its bill's datacores are
// bill stock even when the sale pile holds them, and its two fields are weighted up while it waits.
test("MINING-REACH r2: a grounded bill's datacores are exempt from the sale pile", () => {
  const salePile = require("../src/_secondary/exoticMaterials/datacoreSalePile");
  const pool = { available: () => 9, peekExoticSource: () => ({ stationID: 7, saleHeld: { "20424": 9 } }) };
  assert.equal(salePile.billAvailable(pool, 500001, 20424, 7), 0, "the pile holds all nine for sale");
  assert.equal(salePile.billAvailable(pool, 500001, 20424, 7, true), 9, "a grounded bill counts them");
});

test("MINING-REACH r2: a grounded 24305 raises the 20424/20413 weights to about ten a day each", () => {
  const { createExoticDemand } = require("../src/_secondary/exoticMaterials/exoticStage");
  const { LANES } = require("../src/_secondary/exoticMaterials/exoticCatalog");
  const goods = [{ typeID: 24305, name: "Modulated Deep Core Strip Miner II", category: "mining_module",
    factionRecipe: { kind: "advanced" } }];
  const index = new Map([[24305, { supported: true,
    datacores: [{ typeID: 20424, quantity: 2 }, { typeID: 20413, quantity: 2 }] }]]);
  const usage = { state: "available", has: () => true, assignedHulls: () => 1 };
  const catalog = { relicLoot: [], pirateHull: () => null, pirate: () => null };
  const plain = createExoticDemand({ catalog, index, usage, goods })(500001, LANES.DATACORE).weights;
  assert.equal(plain.get(20424), 2);
  assert.equal(plain.get(20413), 2);
  const fed = createExoticDemand({ catalog, index, usage, goods,
    groundedProducts: () => new Set([24305]) })(500001, LANES.DATACORE).weights;
  assert.equal(fed.get(20424), 10, "2 cores x the 5x grounded feed weight");
  assert.equal(fed.get(20413), 10);
});
