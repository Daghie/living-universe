"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createHullBillAudit } = require("./hull-bills");

test("native component outputs are apportioned once and NET is not converted into minerals", () => {
  const types = [{ typeID: 34, name: "Tritanium" }, { typeID: 35, name: "Pyerite" },
    { typeID: 36, name: "Mexallon" }, { typeID: 100, name: "Hull" },
    { typeID: 101, name: "Component" }, { typeID: 102, name: "Faction NET Resonator", basePrice: 5 }];
  const audit = createHullBillAudit({ types,
    definitions: [
      { blueprintTypeID: 200, activities: { manufacturing: { products: [{ typeID: 100, quantity: 1 }],
        materials: [{ typeID: 101, quantity: 6 }, { typeID: 34, quantity: 20 }, { typeID: 102, quantity: 2 }] } } },
      { blueprintTypeID: 201, activities: { manufacturing: { products: [{ typeID: 101, quantity: 3 }],
        materials: [{ typeID: 34, quantity: 10 }, { typeID: 35, quantity: 4 }] } } },
    ], getGood: typeID => ({ typeID, priceAnchor: [34, 35, 36].includes(typeID) ? 2 : 0 }),
    getRecipe: () => ({ factionRecipe: "funded-advanced", productQuantityPerRun: 1,
      materials: [{ typeID: 34, quantityPerRun: 100 }, { typeID: 102, quantityPerRun: 2 }] }),
  }).audit(100, 1);
  assert.equal(audit.eveValueISK, 106);
  assert.equal(audit.luValueISK, 210);
  assert.equal(audit.valueRatio, 210 / 106);
  assert.equal(audit.eveLeafValueISK, 106);
  assert.equal(audit.expandedValueRatio, 210 / 106);
  assert.deepEqual(audit.eveMineralBill.map(row => [row.typeID, row.quantity]), [[34, 40], [35, 8]]);
  assert.equal(audit.eveNonMineralLeaves[0].typeID, 102);
  assert.deepEqual(audit.eveLeaves.map(row => [row.typeID, row.quantity]), [[34, 40], [35, 8], [102, 2]]);
  assert.deepEqual(audit.eveValueMineralOption.map(row => [row.typeID, row.quantity]),
    [[34, 29], [35, 12], [36, 8], [102, 2]]);
});

test("an unpriced component leaf prevents a claimed full EVE value or a guessed mineral option", () => {
  const audit = createHullBillAudit({ types: [{ typeID: 100, name: "Hull" }, { typeID: 101, name: "Unknown" }],
    definitions: [{ activities: { manufacturing: { products: [{ typeID: 100, quantity: 1 }],
      materials: [{ typeID: 101, quantity: 2 }] } } }],
    getGood: () => null, getRecipe: () => ({ productQuantityPerRun: 1, materials: [] }),
  }).audit(100, 1);
  assert.equal(audit.eveValueISK, null);
  assert.equal(audit.valueRatio, null);
  assert.equal(audit.eveValueMineralOption, null);
  assert.equal(audit.eveLeafValueISK, null);
  assert.equal(audit.expandedValueRatio, null);
  assert.equal(audit.unpriced[0].name, "Unknown");
});

test("physical mineral expansion is separate from a component's published static price", () => {
  const result = createHullBillAudit({
    types: [{ typeID: 34, name: "Tritanium", basePrice: 2 },
      { typeID: 100, name: "Hull" }, { typeID: 101, name: "Component", basePrice: 100 }],
    definitions: [
      { activities: { manufacturing: { products: [{ typeID: 100, quantity: 1 }],
        materials: [{ typeID: 101, quantity: 3 }] } } },
      { activities: { manufacturing: { products: [{ typeID: 101, quantity: 2 }],
        materials: [{ typeID: 34, quantity: 10 }] } } },
    ], getGood: () => null,
    getRecipe: () => ({ productQuantityPerRun: 1, materials: [{ typeID: 34, quantityPerRun: 20 }] }),
  }).audit(100, 1);
  assert.equal(result.eveValueISK, 300);
  assert.equal(result.eveLeafValueISK, 30);
  assert.equal(result.eveMineralBill[0].quantity, 15);
  assert.equal(result.valueRatio, 40 / 300);
  assert.equal(result.expandedValueRatio, 40 / 30);
});
