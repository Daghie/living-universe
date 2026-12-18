"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createExoticIndustry } = require("../src/_secondary/exoticMaterials/exoticIndustry");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");

// Captured from 4b8cf5f8's advanced ship goods, before the 17 recipe changes.
const baselinePremiumIDs = [
  11176, 11178, 11182, 11184, 11186, 11188, 11196, 11198, 11200, 11202,
  11978, 11985, 11987, 11989, 11993, 11999, 12003, 12023, 12731, 12735,
  12745, 12753, 17715, 17718, 17720, 17722, 17736, 17738, 17740, 17918,
  17920, 17922, 17924, 17926, 17928, 17930, 17932, 22544, 22546, 22548,
  28659, 28661, 28665, 28710, 37457, 37458, 37459, 37460, 78366, 78369,
];

test("permanent pirate hulls keep exactly the premium set from 4b8cf5f8", () => {
  const industry = createExoticIndustry({ goods });
  const ids = industry.premiumIDs();
  assert.deepEqual([...ids].sort((a, b) => a - b), baselinePremiumIDs);
  for (const name of ["Mamba", "Mekubal"]) {
    const good = goods.find(row => row.name === name);
    assert.ok(good, name);
    assert.equal(ids.has(good.typeID), false, `${name} remains outside the premium set`);
  }
});
