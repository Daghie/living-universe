"use strict";

// b29 value check for the special mission loot tables. The b23 rule (Market, 9 Nov): re-rule if
// mission loot passes 10 M ISK per L4 mission at reference prices.
//
// Paper value = item basePrice / portionSize from the static item data, except the rare
// Khanid Navy / Thukker items, which carry generous paper prices in tools/lu-mission-loot/rules.js
// (the static data prices them at 0). Spawn counts per stock security mission template come from
// tools/lu-mission-loot/generated/spawns.json (tools/lu-mission-loot/buildSpawns.js).
//
// Ruling (coordinator 8ad1c6cf, 18 Nov): a RELATIVE cap, no new price source. Static prices inflate
// everything about 7-10x against the market (a belt-large wreck is ~1.0-1.5 M static against
// Market's 150-200 k), so the absolute 10 M per L4 line is the wrong yardstick at static prices.
// Measured at the same static price as belt loot and expressed as ratios to belt_large per wreck:
//   (a) every special table's expected value per wreck is at most 1.6x belt_large;
//   (b) the per-level mean of the value these tables add per stock mission stays within +10% of the
//       table recorded at the ruling (a regression guard, a ceiling not a target).
// Also asserted: the rare part (Khanid Navy / Thukker items) adds at most 10 M expected per mission
// and a cargo wreck is worth at most 1.5 M. The table is printed (SLV_TABLE / SLV_LEVEL lines) and
// goes into the commit message and technical/80-other-features.md. "market scale" = static / 8.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = { skip: reference.available ? false : reference.reason };

const SEEDS = 6000;
const RARE_CAP_PER_MISSION_ISK = 10000000;
const BELT_SEEDS = 20000; // the baseline is a heavy-tailed average; sample it harder
const RELATIVE_CAP = 1.6;
const MARKET_SCALE_DIVISOR = 8;
// Per-level mean added value per stock mission at the ruling (static ISK), +10% allowed.
const LEVEL_MEAN_AT_RULING = Object.freeze({ 1: 360000, 2: 640000, 3: 2500000, 4: 17000000, 5: 103000000 });
const LEVEL_TOLERANCE = 1.1;
const CARGO_CAP_PER_WRECK_ISK = 1500000;

function tableValue(tableID, paperPrices, seeds = SEEDS) {
  const npcData = require("../src/space/npc/npcData");
  const { rollNpcLootEntries } = require("../src/space/npc/npcLoot");
  require("../src/_secondary/missionLoot").ensureRowSource();
  const table = npcData.getNpcLootTable(tableID);
  assert.ok(table, tableID);
  let total = 0;
  let rare = 0;
  if (!/pending_loot$/.test(tableID)) {
    for (let seed = 1; seed <= seeds; seed += 1) {
      // rule tables draw from the process-wide source: reseed so the figure is repeatable
      require("../src/common/random").setRandomSeed(`slv:${tableID}:${seed}`);
      for (const entry of rollNpcLootEntries(table, { source: { seed } })) {
        const rareItem = paperPrices[entry.typeID];
        const unit = rareItem
          ? rareItem.priceISK
          : (Number(entry.itemType.basePrice) || 0) / Math.max(1, Number(entry.itemType.portionSize) || 1);
        const value = unit * entry.quantity;
        total += value;
        if (rareItem) rare += value;
      }
    }
  }
  return { total: total / seeds, rare: rare / seeds, t1: (total - rare) / seeds };
}

test("SLV-1: relative value cap vs belt_large, per-level regression guard, rare and cargo caps", needsReference, () => {
  const missionLoot = require("../src/_secondary/missionLoot");
  const spawns = require("../../tools/lu-mission-loot/generated/spawns.json");
  const paperPrices = missionLoot.getPaperPrices();
  const cache = new Map();
  const value = (tableID) => {
    if (!cache.has(tableID)) cache.set(tableID, tableValue(tableID, paperPrices));
    return cache.get(tableID);
  };

  const beltLarge = tableValue("loot_belt_normal_large", paperPrices, BELT_SEEDS);
  console.log(`SLV_BELT loot_belt_normal_large static=${Math.round(beltLarge.total)} market~${Math.round(beltLarge.total / MARKET_SCALE_DIVISOR)}`);
  for (const table of missionLoot.TABLES) {
    const id = table.lootTableID;
    const v = value(id);
    const ratio = v.total / beltLarge.total;
    console.log(`SLV_TABLE ${id} static=${Math.round(v.total)} (t1=${Math.round(v.t1)} rare=${Math.round(v.rare)}) ` +
      `ratio=${ratio.toFixed(2)} market~${Math.round(v.total / MARKET_SCALE_DIVISOR)}`);
    assert.ok(ratio <= RELATIVE_CAP, `${id}: ${ratio.toFixed(2)}x belt_large per wreck (cap ${RELATIVE_CAP}x)`);
    if (/cargo$/.test(id)) {
      assert.ok(v.total <= CARGO_CAP_PER_WRECK_ISK, `${id}: ${Math.round(v.total)} ISK per wreck`);
    }
  }

  const byLevel = new Map();
  for (const template of spawns.templates) {
    let total = 0;
    let added = 0;
    let rare = 0;
    for (const [tableID, count] of Object.entries(template.rats)) {
      const v = value(tableID);
      total += v.total * count;
      if (tableID.startsWith("loot_lu_mission_")) {
        added += v.total * count;
        rare += v.rare * count;
      }
    }
    assert.ok(rare <= RARE_CAP_PER_MISSION_ISK,
      `${template.templateID} (L${template.level}): rare drops add ${Math.round(rare)} ISK expected`);
    if (!byLevel.has(template.level)) byLevel.set(template.level, []);
    byLevel.get(template.level).push({ total, added, rare });
  }
  assert.equal(spawns.templates.length, 57);
  for (const level of [...byLevel.keys()].sort()) {
    const rows = byLevel.get(level);
    const mean = (key) => Math.round(rows.reduce((s, r) => s + r[key], 0) / rows.length);
    const max = (key) => Math.round(Math.max(...rows.map((r) => r[key])));
    console.log(`SLV_LEVEL L${level} templates=${rows.length} addedMean=${mean("added")} addedMax=${max("added")} ` +
      `rareMean=${mean("rare")} rareMax=${max("rare")} wholeMissionMax=${max("total")} ` +
      `marketMean~${Math.round(mean("added") / MARKET_SCALE_DIVISOR)}`);
    assert.ok(mean("added") <= LEVEL_MEAN_AT_RULING[level] * LEVEL_TOLERANCE,
      `L${level}: mean added ${mean("added")} over ${LEVEL_MEAN_AT_RULING[level]} +10%`);
  }
});
