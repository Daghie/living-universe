"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createOrePreference, scoreOre } = require("../src/_secondary/playerCorporations/jobs/orePreference");

// Ores (per 100-unit portion, 0.1 m3 a unit): 1230 Veldspar -> 400 Trit;
// 1228 Scordite -> 150 Trit, 90 Pye; 20 Kernite -> 60 Mex. Minerals 34, 35, 36.
const MATERIALS = {
  1230: [{ materialTypeID: 34, quantity: 400 }],
  1228: [{ materialTypeID: 34, quantity: 150 }, { materialTypeID: 35, quantity: 90 }],
  20: [{ materialTypeID: 36, quantity: 60 }],
};
const deps = { materialsOf: (typeID) => MATERIALS[typeID] || [], portionSize: () => 100, volume: () => 0.1 };
const roid = (entityID, yieldTypeID) => ({ entityID, yieldTypeID });
// LU's usual order: by value, here Kernite, Scordite, Veldspar.
const usual = (list) => [...list].sort((a, b) => [20, 1228, 1230].indexOf(a.yieldTypeID) - [20, 1228, 1230].indexOf(b.yieldTypeID));

test("an ore scores by the short minerals per m3 it gives, weighted by their share", () => {
  assert.equal(scoreOre(1230, { 34: 100 }, deps), 40);
  assert.equal(scoreOre(20, { 34: 100 }, deps), 0);
  // Half the shortfall each: Scordite gives 15 Trit + 9 Pye per m3, so (15 + 9) x 0.5.
  assert.equal(scoreOre(1228, { 34: 50, 35: 50 }, deps), 12);
  assert.equal(scoreOre(1230, {}, deps), 0);
});

test("miners at home take the ore their corp's plans lack first; elsewhere the usual order", () => {
  let short = { 35: 500 };
  const preference = createOrePreference({ ...deps, shortfallForSystem: (systemID) => (systemID === 30000142 ? short : {}) });
  const roids = [roid(1, 1230), roid(2, 20), roid(3, 1228)];
  const seen = [];
  const idle = {
    plan: (request) => {
      seen.push(preference.order(roids, usual).map((entry) => entry.yieldTypeID));
      return { success: true, homeSystemID: request.homeSystemID };
    },
    commit: () => "commit",
  };
  const wrapped = preference.wrapIdleMining(idle);
  assert.equal(wrapped.commit(), "commit");
  wrapped.plan({ homeSystemID: 30000142 });
  wrapped.plan({ homeSystemID: 30000144 });
  short = { 34: 1000 };
  wrapped.plan({ homeSystemID: 30000142 });
  short = {};
  wrapped.plan({ homeSystemID: 30000142 });
  assert.deepEqual(seen, [
    [1228, 20, 1230], // only Scordite gives Pye; the rest in the usual order
    [20, 1228, 1230],
    [1230, 1228, 20], // Veldspar gives more Trit per m3 than Scordite
    [20, 1228, 1230],
  ]);
  // Outside a plan() call there is no home system: the usual order.
  assert.deepEqual(preference.order(roids, usual).map((entry) => entry.yieldTypeID), [20, 1228, 1230]);
});

test("bought ore goes to the Industry division; nobody builds from seed stock", async () => {
  const { buybackToIndustry, corpJobsManufacturing } = require("../src/_secondary/playerCorporations/wiring");
  const programs = { buybackOffer: (request) => ({ take: request.value > 0, hangarDivision: 1 }), other: () => "other" };
  let divisions = null;
  const wrapped = buybackToIndustry(programs, () => divisions);
  assert.equal(wrapped.buybackOffer({ corporationID: 5, value: 1 }).hangarDivision, 1);
  divisions = { layoutOf: () => ({ industry: 6 }) };
  assert.equal(wrapped.buybackOffer({ corporationID: 5, value: 1 }).hangarDivision, 6);
  assert.deepEqual(wrapped.buybackOffer({ corporationID: 5, value: 0 }), { take: false, hangarDivision: 1 });
  assert.equal(wrapped.other(), "other");

  const manufacturing = corpJobsManufacturing({ plan: async () => ({ success: true, data: "seed" }), deliverOutput: () => "d" });
  assert.deepEqual(await manufacturing.plan({}), { success: false, errorMsg: "works the corp's job board" });
  assert.equal(manufacturing.deliverOutput(), "d");
});
