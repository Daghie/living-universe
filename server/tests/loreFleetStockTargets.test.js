"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { planStockTargets } = require("../../tools/build-lore-fleet-stock-targets");

test("wing targets count complete modules and loaded rounds, including tier-below ships", () => {
  const actors = [{ actorID: "one", flightID: "wing", rounds: 200 }, { actorID: "two", flightID: "wing", rounds: 300 },
    { actorID: "unrelated", flightID: "other", rounds: 10 }];
  let fits = 0;
  const plan = planStockTargets({ actors, variantsOf: actor => [actor, { ...actor, lower: true }],
    resolveFit: actor => { fits++; return { items: [{ typeID: actor.lower ? 2 : 1, quantity: 1 },
      { typeID: 3, quantity: actor.lower ? 2 : 4 }, { typeID: 4, quantity: actor.rounds }] }; },
    itemClass: typeID => typeID < 3 ? "hull" : typeID === 3 ? "module" : "charge", itemName: String });
  const targets = new Map(plan.items.map(row => [row.typeID, row.targetQuantity]));
  assert.deepEqual([...targets], [[1, 4], [2, 4], [3, 16], [4, 1000]]);
  assert.equal(fits, 6, "one fit read per candidate, independent of station or catalog size");
  assert.equal(plan.wings, 2);
});
