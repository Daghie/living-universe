"use strict";
require("./helpers/testEnv")();
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const test = require("node:test");
const assert = require("node:assert/strict");
const targets = require("../src/_secondary/rareOreStockTargets");
const policy = require("../src/services/mining/lowsecResourcePolicy");
const goods = require("../src/space/npc/ambientTraffic/lowsecMiningGoods.json");
const floors = new Map([[34, 200000], [35, 100000], [36, 40000], [37, 16000], [38, 4000], [39, 1600], [40, 800], [11399, 200]]);

test("each rare ore grade covers its rare mineral floors in the minimum whole portions at normal yield", () => {
  const selected = goods.filter(g => g.oreReserveYield);
  assert.equal(selected.length, 39, "nine four-grade families plus three Mercoxit grades; owner request 2026-10-02");
  for (const efficiency of [0.3, 0.5, 0.6, 0.9]) for (const good of selected) {
    const yieldProfile = good.oreReserveYield;
    const quantity = targets.quantityForYield(yieldProfile, id => floors.get(id), efficiency);
    assert.ok(quantity > 0, good.name);
    assert.equal(quantity % yieldProfile.portionSize, 0);
    const portions = quantity / yieldProfile.portionSize;
    let previousFallsShort = false;
    for (const material of yieldProfile.materials) {
      assert.ok(Math.floor(portions * material.quantity * efficiency) >= floors.get(material.materialTypeID), good.name);
      if (Math.floor((portions - 1) * material.quantity * efficiency) < floors.get(material.materialTypeID)) previousFallsShort = true;
    }
    assert.ok(previousFallsShort, `${good.name}: no excess portion in the target`);
  }
});

test("only mineable grades get family targets; empire deep-ore restrictions remain", () => {
  const target = targets.createOreStockTargets({ policy, mineralTarget: id => floors.get(id),
    normalEfficiency: station => station.efficiency });
  for (const factionID of [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020]) {
    for (const good of goods.filter(g => g.oreReserveYield)) {
      // Decision A grants targets only for ores the faction may mine; IV-Grade
      // never spawns (packaging/docs/PIRATE-MINING.md#stock-targets).
      const excluded = !policy.isSpawnableOre(good.typeID) ||
        factionID <= 500004 && ["Arkonor", "Bistot", "Crokite"].includes(policy.familyForTypeID(good.typeID));
      assert.equal(target({ factionID, efficiency: 0.5 }, good) > 0, !excluded, `${factionID}:${good.name}`);
    }
  }
  assert.equal(target({ factionID: 500001, efficiency: 0.5 }, goods.find(g => g.typeID === 19)), 5000);
  assert.equal(target({ factionID: 500001, efficiency: 0.6 }, goods.find(g => g.typeID === 19)), 4200);
});

test("legacy ore and moon targets retain their own rules and catalog targets observe changes in normal yield", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const station = { factionID: 500001, factionResourceAccess: true, reprocessingEfficiency: 0.5, demand: {} };
  for (const [typeID, floor] of [[1230, 2000000], [1228, 1000000], [1224, 500000], [18, 400000], [1227, 250000], [20, 150000]]) {
    assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(typeID)), floor);
    assert.equal(catalog.getGood(typeID).oreReserveYield, undefined);
  }
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(19)), 5000);
  station.reprocessingEfficiency = 0.6;
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(19)), 4200);
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(1225)), 0);
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(22)), 0);
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(1223)), 0);
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(11396)), 300, "#254/#264 owner: every mineral must be minable, 3 Oct 2026: empire Mercoxit is admitted");
  assert.equal(catalog.getReserveTargetQuantity({ ...station, factionID: 500020, reprocessingEfficiency: 0.5 }, catalog.getGood(11396)), 300);
  assert.equal(catalog.getReserveTargetQuantity(station, catalog.getGood(11399)), 200);
  assert.ok(policy.MOON_TYPE_IDS.every(id => !catalog.getGood(id).oreReserveYield));
  const refining = require("../src/space/npc/ambientTraffic/livingEconomyReprocessing");
  assert.equal(refining.isFactoryRefinableOre(19), true, "#254/#264 owner: refine all ore, including advanced and moon ore: all advanced ore is refined");
  assert.equal(refining.isFactoryRefinableOre(19, true), true);
});

test("a reserve lookup computes the ore stock target once, not once for itself and once for the default target", t => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const station = { factionID: 500001, factionResourceAccess: true, reprocessingEfficiency: 0.5, demand: {} };
  const spodumain = catalog.getGood(19);
  assert.ok(spodumain.oreReserveYield);
  const spy = t.mock.method(policy, "isSpawnableOre");
  assert.equal(catalog.getReserveTargetQuantity(station, spodumain), 5000);
  assert.equal(spy.mock.callCount(), 1);
  // An explicit target is still honoured and never recomputed.
  assert.equal(catalog.getReserveTargetQuantity(station, spodumain, 9000), 9000);
  assert.equal(catalog.getReserveTargetQuantity(station, spodumain, 100), 5000);
  assert.equal(spy.mock.callCount(), 3);
});

// Draft (owner decides): empire miners may take Arkonor and Bistot when
// livingEconomyEmpireDeepOresEnabled is on. Off by default; Crokite stays barred either way.
test("empire deep ores: default on; off bars them, on, empires may mine Arkonor and Bistot but still not Crokite", (t) => {
  const config = require("../src/config");
  const before = config.livingEconomyEmpireDeepOresEnabled;
  t.after(() => { config.livingEconomyEmpireDeepOresEnabled = before; });
  const ARKONOR = 22, BISTOT = 1223, CROKITE = 1225, SPODUMAIN = 19;
  config.livingEconomyEmpireDeepOresEnabled = false;
  for (const id of [ARKONOR, BISTOT, CROKITE]) assert.equal(targets.mayMineOre(policy, 500001, id), false, `off: ${id}`);
  assert.equal(targets.mayMineOre(policy, 500001, SPODUMAIN), true);
  config.livingEconomyEmpireDeepOresEnabled = undefined;
  assert.equal(targets.mayMineOre(policy, 500001, ARKONOR), true, "unset is on since b35: Arkonor");
  assert.equal(targets.mayMineOre(policy, 500001, BISTOT), true, "unset is on since b35: Bistot");
  assert.equal(targets.mayMineOre(policy, 500001, CROKITE), false, "unset: Crokite still barred");
  config.livingEconomyEmpireDeepOresEnabled = true;
  for (const factionID of [500001, 500002, 500003, 500004]) {
    assert.equal(targets.mayMineOre(policy, factionID, ARKONOR), true, `on: Arkonor ${factionID}`);
    assert.equal(targets.mayMineOre(policy, factionID, BISTOT), true, `on: Bistot ${factionID}`);
    assert.equal(targets.mayMineOre(policy, factionID, CROKITE), false, `on: Crokite still barred ${factionID}`);
  }
  assert.equal(targets.mayMineOre(policy, 500010, ARKONOR), true, "pirates unchanged");
});
