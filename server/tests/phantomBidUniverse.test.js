"use strict";

require("./helpers/isolatedGameStore");

// Phantom bid universe builder (b21, owner 7 Nov 2026; plan section 0.9 row 2; test contract
// internal-docs/reviewers/testing/CRITERIA-b21-phantom-bids-20261107.md, row P2):
//   coverage report (listed / priced / skipped with reasons), no invented price (manifest -> build cost ->
//   basePrice -> left out), unsellable and mission-objective items absent, every bid at or under the hard
//   ceiling (0.65 x LU anchor, 0.7 x lowest NPC ask, reprocess return) so no buy-low-sell-high loop exists,
//   deterministic output, and the committed file is exactly what the builder writes.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const builder = require(path.join(REPO_ROOT, "tools/phantom-bids/build-phantom-bid-universe.js"));
const config = builder.loadConfig();

// ---- synthetic inputs -------------------------------------------------------------------------------

function type(typeID, name, extra = {}) {
  return { typeID, name, groupID: extra.groupID || 100, groupName: extra.groupName || "Test Group",
    categoryID: extra.categoryID || 7, marketGroupID: "marketGroupID" in extra ? extra.marketGroupID : 1,
    published: extra.published !== false, volume: extra.volume ?? 1, metaGroupID: extra.metaGroupID ?? null };
}

function makeInputs(rows, options = {}) {
  const types = new Map();
  const sources = new Map();
  const prices = new Map();
  for (const row of rows) {
    types.set(row.typeID, row);
    sources.set(row.typeID, new Set(["rat:test"]));
    if (row.price !== undefined) prices.set(row.typeID, { price: row.price, source: row.priceSource || "V1" });
  }
  return {
    types, sources,
    priceFor: (typeID) => prices.get(typeID) || null,
    tq: new Map(Object.entries(options.tq || {}).map(([id, value]) => [Number(id), value])),
    anchors: new Map(Object.entries(options.anchors || {}).map(([id, value]) => [Number(id), value])),
    shopPrices: new Map(Object.entries(options.shop || {}).map(([id, value]) => [Number(id), value])),
    surplusAskTypeIDs: new Set(options.surplus || []),
    moonPrices: new Map(Object.entries(options.moon || {}).map(([id, value]) => [Number(id), value])),
    reprocess: new Map(Object.entries(options.reprocess || {}).map(([id, value]) => [Number(id), value])),
    portionSize: new Map(Object.entries(options.portion || {}).map(([id, value]) => [Number(id), value])),
    missionObjectiveTypeIDs: new Set(options.objectives || []),
    generatedAt: "2026-01-01T00:00:00Z",
  };
}

const itemOf = (universe, typeID) => universe.ranges.flatMap((range) => range.items).find((item) => item.typeID === typeID);
const round2 = (value) => Math.round(value * 100) / 100;
const row = (typeID, name, price, extra = {}) => ({ ...type(typeID, name, extra), price, priceSource: extra.priceSource });

// ---- tests ------------------------------------------------------------------------------------------

test("coverage report: every candidate is listed or skipped with one reason, and nothing is invented", () => {
  const inputs = makeInputs([
    row(1, "Priced Module", 1000),
    row(2, "Lonely Module", undefined, { groupID: 777, groupName: "Lonely Group" }),
    row(3, "Unsellable Thing", 500, { marketGroupID: null }),
    row(4, "Objective Parcel", 500, { marketGroupID: null }),
    row(5, "Gone Module", 500, { published: false }),
    row(6, "Some Blueprint", 500, { categoryID: 9 }),
    row(7, "Batch Compressed Veldspar", 500, { categoryID: 25, groupName: "Veldspar", groupID: 462 }),
    row(8, "Frigate", 500, { categoryID: 6 }),
  ], { objectives: [4] });
  const { universe, report } = builder.buildUniverse(inputs, config);
  assert.equal(report.candidates, 8);
  assert.equal(report.listed + report.skipped, report.candidates);
  assert.deepEqual(universe.ranges.flatMap((range) => range.items.map((item) => item.typeID)), [1]);
  const reasonOf = (typeID) => report.skippedItems.find((entry) => entry.typeID === typeID).reason;
  assert.equal(reasonOf(2), "no-price", "a type with no price and nothing in its group to estimate from is left out, not invented");
  assert.equal(reasonOf(3), "unsellable-no-market-group");
  assert.equal(reasonOf(4), "mission-objective");
  assert.equal(reasonOf(5), "unpublished");
  assert.equal(reasonOf(6), "excluded-category");
  assert.equal(reasonOf(7), "excluded-name");
  assert.equal(reasonOf(8), "excluded-category");
  assert.equal(Object.values(report.skippedByReason).reduce((a, b) => a + b, 0), report.skipped);
});

test("an unpriced type is estimated from its group's T1 median x meta factor, flagged, with the lower row cap", () => {
  const inputs = makeInputs([
    row(100, "T1 A", 1000), row(101, "T1 B", 3000), row(102, "T1 C", 2000),
    row(103, "Tech Two Priced", 99999, { metaGroupID: 2 }),
    row(104, "Unpriced Plain", undefined),
    row(105, "Unpriced Faction", undefined, { metaGroupID: 4 }),
    row(106, "Unpriced Elsewhere", undefined, { groupID: 888, groupName: "Group With TQ Only" }),
    row(107, "T1 Elsewhere", undefined, { groupID: 888, groupName: "Group With TQ Only" }),
  ], { tq: { 106: { sell: 400, buy: 300 }, 107: { sell: 800, buy: 700 } } });
  const { universe, report } = builder.buildUniverse(inputs, config);
  const plain = itemOf(universe, 104);
  const faction = itemOf(universe, 105);
  assert.equal(plain.estimated, true);
  assert.equal(plain.rowCapISK, config.estimate.rowCapISK.common);
  assert.equal(faction.estimated, true);
  assert.equal(faction.class, "special");
  assert.equal(faction.rowCapISK, config.estimate.rowCapISK.special);
  assert.ok(config.estimate.rowCapISK.common < config.runtime.valueCapPerRowISK.common, "lower than the normal row cap");
  // Median of the priced T1 items is 2000 (the T2 item is not in the median); the plain bid fraction is 0.30.
  assert.equal(plain.base, round2(config.fractions.module * 2000));
  // Faction (meta group 4): 2000 x factor 3 = 6000, special bid fraction 0.15 -> 900 (under its 0.65 x 6000 ceiling).
  assert.equal(config.estimate.metaFactor["4"], 3);
  assert.equal(faction.base, round2(config.fractions.special * 2000 * config.estimate.metaFactor["4"]), "the meta factor is applied");
  assert.equal(itemOf(universe, 100).estimated, undefined, "priced items are not flagged");
  // A group with no priced item falls back to the real TQ Jita sell price of its T1 items (median of 400 and 800).
  const tqOnly = itemOf(universe, 106);
  assert.equal(tqOnly.estimated, true);
  assert.equal(tqOnly.base, round2(config.fractions.module * 800), "median of the two T1 TQ sell prices is the upper-middle one: 800");
  assert.equal(report.listedByPriceSource.ESTIMATE, 4);
  assert.deepEqual(builder.auditUniverse(universe, inputs, config), []);
});

test("price chain order is the caller's (manifest, then build cost, then basePrice) and its source is reported", () => {
  const inputs = makeInputs([
    row(10, "A", 100, { priceSource: "V1" }),
    row(11, "B", 100, { priceSource: "BP-materials" }),
    row(12, "C", 100, { priceSource: "S1-item" }),
  ]);
  const { report } = builder.buildUniverse(inputs, config);
  assert.deepEqual(report.listedByPriceSource, { "BP-materials": 1, "S1-item": 1, V1: 1 });
});

test("a price far above real TQ is capped down to TQ; a price below TQ is never raised", () => {
  const inputs = makeInputs([row(20, "Too High", 9000), row(21, "Low", 100), row(22, "Same", 1000)],
    { tq: { 20: { sell: 1000, buy: 900 }, 21: { sell: 5000, buy: null }, 22: { sell: 900, buy: null } } });
  const { universe, report } = builder.buildUniverse(inputs, config);
  const high = itemOf(universe, 20);
  assert.ok(high.ceiling <= config.ceiling.genericReferenceFactor * 1000 + 0.01, `capped near TQ, got ${high.ceiling}`);
  assert.ok(itemOf(universe, 21).ceiling <= config.ceiling.genericReferenceFactor * 100 + 0.01, "never raised toward TQ");
  assert.equal(report.listedByNote["tq-cap"], 1);
});

test("a group median cap stops one outlier from setting a bid", () => {
  const rows = [1, 2, 3, 4, 5].map((n) => row(30 + n, `Mod ${n}`, 100));
  rows.push(row(40, "Outlier", 1000000));
  const { universe } = builder.buildUniverse(makeInputs(rows), config);
  assert.ok(itemOf(universe, 40).ceiling <= config.ceiling.genericReferenceFactor * config.price.groupMedianFactor * 100 + 0.01);
});

test("anti-loop ceiling: at most 0.65 x anchor and 0.7 x the cheapest NPC ask (local floor 0.8 x anchor, shop price)", () => {
  const inputs = makeInputs([
    row(50, "Mineral X", 100, { categoryID: 4, groupName: "Mineral", groupID: 18 }),
    row(51, "Shop Module", 200),
    row(52, "Anchor And Shop", 1000),
  ], { anchors: { 50: 100, 52: 1000 }, shop: { 51: 100, 52: 700 } });
  const { universe } = builder.buildUniverse(inputs, config);
  const mineral = itemOf(universe, 50);
  assert.ok(mineral.ceiling <= 0.65 * 100 && mineral.ceiling <= 0.7 * 0.8 * 100 + 0.005, `mineral ceiling ${mineral.ceiling}`);
  assert.ok(itemOf(universe, 51).ceiling <= 0.7 * 100 + 0.005, "below the shop price");
  const both = itemOf(universe, 52);
  assert.ok(both.ceiling <= 0.7 * 700 + 0.005 && both.ceiling <= 0.65 * 1000, `both limits, got ${both.ceiling}`);
  for (const range of universe.ranges) for (const item of range.items) assert.ok(item.base <= item.ceiling);
  assert.deepEqual(builder.auditUniverse(universe, inputs, config), []);
});

test("every live NPC ask bounds the ceiling: faction surplus ask, reviewed moon price, v3 seed ask", () => {
  const inputs = makeInputs([
    row(110, "Mineral Y", 100, { categoryID: 4, groupName: "Mineral", groupID: 18 }),
    row(111, "Moon Stuff", 1000, { categoryID: 4, groupName: "Moon Materials", groupID: 427 }),
    row(112, "Seeded Thing", 1000),
  ], { anchors: { 110: 100 }, surplus: [110], moon: { 111: 300 } });
  // The surplus floor is below the local floor (0.8) only while the runtime floor is off; test it at 0.5 so the term binds.
  const surplusCfg = { ...config, ceiling: { ...config.ceiling, surplusAskFloorFactor: 0.5 } };
  const { universe } = builder.buildUniverse(inputs, surplusCfg);
  assert.ok(itemOf(universe, 110).ceiling <= 0.7 * 0.5 * 100 + 0.005, "surplus ask can sit at 0.5 x anchor");
  assert.ok(itemOf(universe, 111).ceiling <= 0.7 * 300 + 0.005, "below the reviewed moon price");
  assert.deepEqual(builder.auditUniverse(universe, inputs, surplusCfg), []);
  // The v3 seed ask is sell_multiplier x cost; with a multiplier under 1 it would be the binding ask.
  const lowSeed = { ...surplusCfg, ceiling: { ...surplusCfg.ceiling, seedSellMultiplier: 0.4 } };
  const low = builder.buildUniverse(inputs, lowSeed);
  assert.ok(itemOf(low.universe, 112).ceiling <= 0.7 * 0.4 * 1000 + 0.005, "seed ask bounds the ceiling");
  assert.deepEqual(builder.auditUniverse(low.universe, inputs, lowSeed), []);
  // A tampered ceiling above the surplus bound is found by the audit.
  const tampered = JSON.parse(JSON.stringify(universe));
  const mineral = tampered.ranges.flatMap((range) => range.items).find((item) => item.typeID === 110);
  mineral.ceiling = 60; mineral.base = 50;
  assert.ok(builder.auditUniverse(tampered, inputs, surplusCfg).some((v) => v.what === "ceiling-above-0.7-lowest-ask"));
});

test("the audit finds a bid above the ceiling rules (a universe built without the ceiling fails it)", () => {
  const inputs = makeInputs([row(60, "Anchored", 1000)], { anchors: { 60: 1000 }, shop: { 60: 800 } });
  const { universe } = builder.buildUniverse(inputs, config);
  assert.deepEqual(builder.auditUniverse(universe, inputs, config), []);
  const tampered = JSON.parse(JSON.stringify(universe));
  tampered.ranges[0].items[0].ceiling = 1000;
  tampered.ranges[0].items[0].base = 900;
  const what = builder.auditUniverse(tampered, inputs, config).map((v) => v.what);
  assert.ok(what.includes("ceiling-above-0.65-anchor") && what.includes("ceiling-above-0.7-lowest-ask"), what.join());
});

test("an ore bid never exceeds its reprocess return at the mineral ceilings", () => {
  const inputs = makeInputs([
    row(70, "Mineral M", 10, { categoryID: 4, groupName: "Mineral", groupID: 18 }),
    row(71, "Ore O", 100, { categoryID: 25, groupName: "Ore", groupID: 462 }),
  ], { anchors: { 70: 10 }, reprocess: { 71: [{ typeID: 70, quantity: 200 }] }, portion: { 71: 100 } });
  const { universe, report } = builder.buildUniverse(inputs, config);
  const mineralCeiling = itemOf(universe, 70).ceiling;
  const ore = itemOf(universe, 71);
  const limit = config.ceiling.reprocessMargin * config.ceiling.reprocessYield * (200 / 100) * mineralCeiling;
  assert.ok(ore.ceiling <= limit + 0.01, `ore ceiling ${ore.ceiling} must be <= ${limit}`);
  assert.ok(report.listedByNote["reprocess-ceiling"] >= 1);
  assert.deepEqual(builder.auditUniverse(universe, inputs, config), []);
});

test("special-grade items are class 'special' with the lower bid fraction; salvage without an anchor is capped", () => {
  const inputs = makeInputs([
    row(80, "Plain Module", 10000),
    row(81, "Faction Module", 10000, { metaGroupID: 4 }),
    row(82, "Officer Thing", 10000, { name: "Officer Thing" }),
    row(83, "Logic Circuit", 2500000, { categoryID: 17, groupName: "Salvaged Materials", groupID: 754 }),
  ]);
  const { universe } = builder.buildUniverse(inputs, config);
  assert.equal(itemOf(universe, 80).class, "common");
  assert.equal(itemOf(universe, 81).class, "special");
  assert.equal(itemOf(universe, 82).class, "special");
  assert.ok(itemOf(universe, 81).base < itemOf(universe, 80).base);
  const salvage = itemOf(universe, 83);
  assert.ok(salvage.ceiling <= config.price.salvageNoAnchorCap * config.ceiling.genericReferenceFactor + 0.01, `salvage ${salvage.ceiling}`);
  assert.equal(universe.ranges.find((range) => range.rangeID === 754).kind, "salvage");
});

test("the builder is deterministic and orders ranges and items", () => {
  const rows = [row(93, "C", 30), row(91, "A", 10), row(92, "B", 20, { groupID: 5, groupName: "G5" }),
    row(94, "D", 40, { groupID: 50, groupName: "G50" })];
  const a = builder.buildUniverse(makeInputs(rows), config);
  const b = builder.buildUniverse(makeInputs([...rows].reverse()), config);
  assert.equal(builder.render(a.universe), builder.render(b.universe));
  assert.deepEqual(a.universe.ranges.map((range) => range.rangeID), [5, 50, 100]);
  assert.deepEqual(a.universe.ranges[2].items.map((item) => item.typeID), [91, 93]);
});

// ---- real data --------------------------------------------------------------------------------------

const SDE_BUILD = "eve-online-static-data-3396210-jsonl";
const SDE_DIR = [process.env.STARTER_VENDOR_SDE_ROOT, path.join(REPO_ROOT, "_local", "sde"), path.join(REPO_ROOT, "data")]
  .filter(Boolean).map((root) => path.join(root, SDE_BUILD))
  .find((dir) => fs.existsSync(path.join(dir, "types.jsonl")) && fs.existsSync(path.join(dir, "typeMaterials.jsonl")));
const ITEM_TYPES = path.join(REPO_ROOT, "_local/gameStore/data/itemTypes/data.json");
const SKIP = !SDE_DIR ? `static data ${SDE_BUILD} not present (_local/sde or STARTER_VENDOR_SDE_ROOT)`
  : !fs.existsSync(ITEM_TYPES) ? "world itemTypes (_local/gameStore/data) not present" : false;

// The scratch store the isolation helper makes has no static reference tables. Link the two read-only
// ones the loot code reads (never the store itself), so the enumeration sees the same items as the CLI.
function linkStaticTables() {
  const source = path.join(REPO_ROOT, "_local/gameStore/data");
  const target = process.env.EVEJS_GAMESTORE_DATA_DIR;
  const linkType = process.platform === "win32" ? "junction" : "dir";
  for (const table of ["itemTypes", "typeDogma"]) {
    if (fs.existsSync(path.join(source, table)) && !fs.existsSync(path.join(target, table))) {
      fs.symlinkSync(path.join(source, table), path.join(target, table), linkType);
    }
  }
}

let realCache = null;
function real() {
  if (!realCache) {
    linkStaticTables();
    const inputs = builder.loadInputs(REPO_ROOT);
    realCache = { inputs, ...builder.buildUniverse(inputs, config) };
  }
  return realCache;
}

test("the committed universe and coverage report are exactly what the builder writes", { skip: SKIP }, () => {
  const { universe, report } = real();
  report.lootTables = real().inputs.lootTableSummary;
  assert.equal(fs.readFileSync(builder.UNIVERSE_PATH, "utf8"), builder.render(universe),
    "re-run node tools/phantom-bids/build-phantom-bid-universe.js");
  assert.equal(fs.readFileSync(builder.REPORT_PATH, "utf8"), builder.render(report));
});

test("real data: format contract with the runtime (version, ranges, items, kinds, 2-decimal ISK)", { skip: SKIP }, () => {
  const { universe } = real();
  assert.equal(universe.version, builder.UNIVERSE_VERSION);
  assert.match(universe.generatedAt, /^\d{4}-\d\d-\d\dT/);
  const kinds = new Set(["ore", "ice", "gas", "mineral", "salvage", "ammo", "module", "drone", "commodity"]);
  const seen = new Set();
  assert.ok(universe.ranges.length >= 90, `ranges ${universe.ranges.length}`);
  for (const range of universe.ranges) {
    assert.ok(Number.isInteger(range.rangeID) && range.name && kinds.has(range.kind), JSON.stringify(range).slice(0, 80));
    assert.ok(range.items.length > 0);
    for (const item of range.items) {
      assert.ok(Number.isInteger(item.typeID) && !seen.has(item.typeID), `unique ${item.typeID}`);
      seen.add(item.typeID);
      assert.ok(["common", "special"].includes(item.class));
      for (const key of ["base", "ceiling"]) {
        assert.ok(item[key] >= 0.01 && Math.abs(item[key] * 100 - Math.round(item[key] * 100)) < 1e-6, `${item.typeID} ${key} ${item[key]}`);
      }
      assert.ok(item.base <= item.ceiling);
      assert.equal(item.estimated === true, item.rowCapISK !== undefined, "estimated items carry a row cap, others do not");
      if (item.estimated) {
        assert.ok(item.rowCapISK === config.estimate.rowCapISK[item.class], `${item.typeID} estimated row cap`);
      }
    }
  }
});

test("real data: no loop. Every bid obeys the ceiling rules; no item is bid above its NPC asks", { skip: SKIP }, () => {
  const { universe, inputs } = real();
  assert.deepEqual(builder.auditUniverse(universe, inputs, config), []);
  // Beyond the audit's own arithmetic: look at the named worst cases directly.
  for (const range of universe.ranges) {
    for (const item of range.items) {
      const anchor = inputs.anchors.get(item.typeID);
      const shop = inputs.shopPrices.get(item.typeID);
      if (anchor) assert.ok(item.ceiling <= 0.65 * anchor + 0.005, `${item.typeID} anchor`);
      if (shop) assert.ok(item.ceiling < shop, `${item.typeID} below the starter shop price`);
      if (anchor) assert.ok(item.ceiling < 0.8 * anchor, `${item.typeID} below the local price floor`);
    }
  }
});

test("real data: coverage report adds up, the universe is what the research found, and bad items are absent", { skip: SKIP }, () => {
  const { universe, report, inputs } = real();
  assert.equal(report.listed + report.skipped, report.candidates);
  assert.equal(report.candidates, inputs.sources.size);
  assert.equal(universe.ranges.reduce((n, range) => n + range.items.length, 0), report.listed);
  assert.ok(report.candidates > 2200 && report.listed > 1900 && report.listed < report.candidates, `${report.listed}/${report.candidates}`);
  const reasons = Object.keys(report.skippedByReason);
  for (const reason of reasons) {
    assert.ok(["unpublished", "excluded-category", "excluded-name", "unsellable-no-market-group", "mission-objective", "no-price",
      "below-minimum-bid", "unknown-type"].includes(reason), `reason ${reason}`);
  }
  assert.ok(report.listedByNote.estimated > 600, "the types with no price of their own are listed as estimates");
  assert.equal(report.listedByPriceSource.ESTIMATE, report.listedByNote.estimated);
  const ids = new Set(universe.ranges.flatMap((range) => range.items.map((item) => item.typeID)));
  for (const entry of report.skippedItems) assert.ok(!ids.has(entry.typeID), `${entry.name} is both listed and skipped`);
  for (const typeID of ids) {
    const t = inputs.types.get(typeID);
    assert.ok(t.published && t.marketGroupID, `${t.name} is sellable`);
    assert.ok(![6, 9, 16].includes(t.categoryID), `${t.name} is not a ship, blueprint or skill`);
    assert.ok(!/^(Batch )?Compressed |blueprint/i.test(t.name), t.name);
  }
  const kindsListed = report.listedByKind;
  for (const kind of ["ore", "ice", "gas", "mineral", "salvage", "ammo", "module"]) assert.ok(kindsListed[kind] > 0, `${kind} present`);
  assert.equal(kindsListed.mineral, 15, "all 15 minerals");
  assert.equal(kindsListed.gas, 26, "all 26 gas clouds");
  assert.equal(report.listedBySource.rat > 0 && report.listedBySource.can > 0 && report.listedBySource["mining-site"] > 0, true);
  assert.ok(report.listedBySource["mission-reward"] >= 0);
});

test("real data: T2 salvage follows the LU anchor, not the TQ price (2.5 M)", { skip: SKIP }, () => {
  const { universe, inputs } = real();
  const logic = [...inputs.types.values()].find((t) => t.name === "Logic Circuit" && t.groupName === "Salvaged Materials");
  assert.ok(inputs.anchors.get(logic.typeID) > 1000000, "the catalog trade goods really do carry the TQ price for it");
  const item = itemOf(universe, logic.typeID);
  assert.ok(item, "Logic Circuit is listed");
  assert.ok(item.ceiling <= 0.65 * config.price.salvageNoAnchorCap + 0.01, `Logic Circuit ceiling ${item.ceiling}`);
});

test("real data: a rat-loot table's items, a hack-can item and a mission reward all reach the universe or the skipped list", { skip: SKIP }, () => {
  const { report, inputs } = real();
  const covered = new Set([...report.listedItems, ...report.skippedItems].map((entry) => entry.typeID));
  assert.equal(covered.size, inputs.sources.size, "every candidate is accounted for");
  const byName = (name) => [...inputs.types.values()].find((t) => t.name === name).typeID;
  for (const name of ["Tritanium", "Veldspar", "Logic Circuit", "Symmetry Decryptor", "Multifrequency S", "Nano Regulation Gate"]) {
    assert.ok(covered.has(byName(name)), `${name} is a candidate`);
  }
  assert.ok(report.lootTables === undefined || Array.isArray(report.lootTables));
  assert.ok(inputs.lootTableSummary.length >= 61, "all 61 loot tables enumerated");
});

test("real data: P3 contract extras (grade equals class, coverage block) and the surplus/moon asks are in force", { skip: SKIP }, () => {
  const { universe, inputs, report } = real();
  assert.deepEqual(Object.keys(universe.coverage).sort(), ["candidates", "estimated", "listed", "skipped", "skippedUnpriced"]);
  assert.equal(universe.coverage.listed, report.listed);
  assert.equal(universe.coverage.estimated, report.listedByNote.estimated);
  for (const range of universe.ranges) for (const item of range.items) assert.equal(item.grade, item.class);
  assert.ok(inputs.surplusAskTypeIDs.size > 20 && inputs.moonPrices.size > 10, "surplus and moon sets are loaded");
  for (const typeID of inputs.surplusAskTypeIDs) {
    const anchor = inputs.anchors.get(typeID);
    const item = itemOf(universe, typeID);
    if (anchor && item) assert.ok(item.ceiling <= 0.7 * config.ceiling.surplusAskFloorFactor * anchor + 0.005, `${typeID} surplus bound`);
  }
  for (const [typeID, price] of inputs.moonPrices) {
    const item = itemOf(universe, typeID);
    if (item) assert.ok(item.ceiling <= 0.7 * price + 0.005, `${typeID} moon bound`);
  }
  // Salvage held at 25,000 stays under 0.7 x every ask a player could pay for the same type.
  for (const range of universe.ranges.filter((r) => r.kind === "salvage")) {
    for (const item of range.items) {
      const shop = inputs.shopPrices.get(item.typeID);
      if (shop) assert.ok(item.ceiling <= 0.7 * shop + 0.005, `salvage ${item.typeID} vs shop`);
      assert.ok(item.ceiling <= config.ceiling.genericReferenceFactor * config.price.salvageNoAnchorCap + 0.005);
    }
  }
});
