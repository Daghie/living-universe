"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { gasGood, recipeGasInputs, gasShortfalls } = require("../src/_secondary/gasHarvestingDemand");
const gas = [...require("../src/_secondary/gasSiteCatalog").BY_TYPE.keys()][0];

function inputs(overrides = {}) {
  return { inputs: new Set([gas]), requirements: [], policy: { factions: [] },
    employer: () => ({ factionID: 500001 }), authorized: () => true,
    available: () => 0, inbound: () => 0, ...overrides };
}
test("gas descriptors enable real custody with zero passive target or procurement catalog entry", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  assert.equal(gasGood(gas).targetQuantity, 0);
  assert.equal(catalog.miningResourceFamily(catalog.getGood(gas)), "gas");
  assert.equal(catalog.TRADE_GOODS.some(row => row.typeID === gas), false);
});
test("recipe eligibility comes only from actual inputs, without turning equipment outputs into gas demand", () => {
  const actual = recipeGasInputs([{ typeID: 1 }, { typeID: 2 }], (good, corp) =>
    good.typeID === 1 && corp === 10 ? { materials: [{ typeID: gas }, { typeID: 34 }] } : null,
  [10, 20], id => Boolean(gasGood(id)));
  assert.equal(actual.recipes, 1); assert.deepEqual([...actual.inputs], [gas]);
});
test("an empty recipe input set does not read stock, reserves, permissions or create trips", () => {
  const never = () => { throw Error("empty demand performed a lookup"); };
  assert.deepEqual(gasShortfalls({ inputs: new Set(), get requirements() { return never(); },
    available: never, authorized: never }), []);
});
test("factory and usage reserve targets share holdings and in-transit custody exactly once", () => {
  const base = { corporationID: 10, stationID: 20 };
  const result = gasShortfalls(inputs({ requirements: [{ ...base, typeID: gas, remainingQuantity: 100 }],
    policy: { factions: [{ factionID: 500001, bases: [{ ...base, quantities: { [gas]: 120 } }] }] },
    available: () => 30, inbound: () => 40 }));
  assert.equal(result.length, 1); assert.equal(result[0].requestedUnits, 50);
  assert.equal(result[0].targetQuantity, 120);
});
test("stock and awaiting-credit cargo satisfy demand without synthetic buffers", () => {
  assert.deepEqual(gasShortfalls(inputs({ requirements: [{ corporationID: 10, stationID: 20,
    typeID: gas, remainingQuantity: 12 }], available: () => 9, inbound: () => 3 })), []);
});
test("station access and recipe gas type restrictions are re-read", () => {
  let allowed = true;
  const d = inputs({ requirements: [gas, 34].map(typeID => ({ corporationID: 10, stationID: 20,
    typeID, remainingQuantity: 10 })), authorized: () => allowed });
  assert.equal(gasShortfalls(d).length, 1); allowed = false;
  assert.deepEqual(gasShortfalls(d), []);
});
