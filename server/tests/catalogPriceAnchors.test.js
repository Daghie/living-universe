"use strict";

// #338: the frozen base is dedea637 (b19 install head, 691 goods; first frozen at an earlier commit, 682).
// b30.4 (owner order 23 / item 34): one reviewed addition appended, Modulated Deep Core Strip Miner II
// (24305, advanced = faction invention), so 692 goods; every older row is unchanged.
// It is production policy, never a world snapshot.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const rows = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const baseline = require("./fixtures/factionProductionGoods-338-baseline.json");
const shop = require("../src/_secondary/factionMarkets/starterVendorList.json");
const v1 = require("../../tools/market-seederv3/data/price-manifest.json").prices;
const byName = new Map(rows.map(row => [row.name, row]));
const voidExceptions = [[222, 12612, 18, 10], [230, 12789, 100, 48], [238, 12791, 194, 120]];
const noBuildCost = new Set(["Echo", "Immolator", "Taipan"]);
const reference = typeID => v1[typeID]?.price || shop.items.find(row => row.typeID === typeID)?.buildCostISK;
const ROOT = path.resolve(__dirname, "../..");
const { loadBuildCosts, SDE_BUILD } = require("../../tools/market-build-cost");
const starterGenerator = require("../../tools/market-starter-vendor/buildStarterVendorList");
const SDE_DIR = [process.env.STARTER_VENDOR_SDE_ROOT, path.join(ROOT, "_local/sde"), path.join(ROOT, "data")]
  .filter(Boolean).map(parent => path.join(parent, SDE_BUILD))
  .find(dir => fs.existsSync(path.join(dir, "types.jsonl")) && fs.existsSync(path.join(dir, "blueprints.jsonl")));
const ITEM_TYPES = path.join(ROOT, "_local/gameStore/data/itemTypes/data.json");
const STATIC_SKIP = !SDE_DIR ? "CCP JSONL " + SDE_BUILD + " missing; set STARTER_VENDOR_SDE_ROOT"
  : !fs.existsSync(ITEM_TYPES) ? "static itemTypes missing" : false;
let staticData;
const data = () => staticData ||= starterGenerator.loadStaticData(SDE_DIR, ITEM_TYPES);
const SHOP_HASH = "0390ce384a4ca6ddabac56063dd1f82ae7ebb5ae8c2373859514bf7316f07f7e";

test("no flat 250,000 anchor without a build cost that truly rounds there", () => {
  const bad = rows.filter(row => row.priceAnchor === 250000 && !noBuildCost.has(row.name)
    && Math.round(reference(row.typeID)) !== 250000);
  assert.deepEqual(bad.map(row => row.name), []);
});

test("eligible catalog examples use build cost without the shop markup", () => {
  for (const name of ["Gatling Pulse Laser I", "Nanofiber Internal Structure I", "Carbon Compounds",
    "Mechanical Parts", "Scourge Fury Heavy Missile", "Conflagration M", "Heron"]) {
    const row = byName.get(name);
    const cost = reference(row.typeID);
    assert.ok(cost > 0, name + " has a reference cost");
    assert.equal(row.priceAnchor, Math.round(cost), name);
  }
});

test("every catalog T1 is strictly cheaper than its matching T2", () => {
  const pairs = rows.filter(row => / I$/.test(row.name) && byName.has(row.name + "I"));
  assert.equal(pairs.length, 112);
  assert.deepEqual(pairs.filter(row => row.priceAnchor >= byName.get(row.name + "I").priceAnchor)
    .map(row => [row.name, row.priceAnchor, byName.get(row.name + "I").priceAnchor]), []);
});

test("authoritative SDE catalog pairs have 158 strict pairs and three exact cost exceptions",
  { skip: !SDE_DIR && STATIC_SKIP }, async t => {
    const byID = new Map(rows.map(row => [row.typeID, row]));
    const pairs = [];
    const input = fs.createReadStream(path.join(SDE_DIR, "types.jsonl"));
    const lines = require("node:readline").createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        const type = JSON.parse(line);
        if (type.metaGroupID !== 2) continue;
        const t1 = byID.get(type.variationParentTypeID), t2 = byID.get(type._key);
        if (t1 && t2) pairs.push([t1, t2]);
      }
    } finally {
      lines.close();
      input.destroy();
    }
    t.diagnostic(JSON.stringify({ sdePairs: pairs.length,
      strictPairs: pairs.filter(([t1, t2]) => t1.priceAnchor < t2.priceAnchor).length,
      inversions: pairs.filter(([t1, t2]) => t1.priceAnchor >= t2.priceAnchor)
        .map(([t1, t2]) => [t1.typeID, t2.typeID, t1.priceAnchor, t2.priceAnchor]) }));
    assert.equal(pairs.length, 161, "all SDE variation parents in the catalog, including differently named ammo and hulls (b30.4: + Strip Miner I -> Modulated Deep Core Strip Miner II)");
    assert.equal(pairs.filter(([t1, t2]) => t1.priceAnchor < t2.priceAnchor).length, 158);
    assert.deepEqual(pairs.filter(([t1, t2]) => t1.priceAnchor >= t2.priceAnchor)
      .map(([t1, t2]) => [t1.typeID, t2.typeID, t1.priceAnchor, t2.priceAnchor]), voidExceptions);
  });

// Market's named exceptions preserve costs, never invent an ordering premium.
test("the six named Antimatter/Void prices are exact without raw SDE", () => {
  const byID = new Map(rows.map(row => [row.typeID, row]));
  assert.deepEqual(voidExceptions.map(([t1, t2]) => [t1, t2, byID.get(t1).priceAnchor, byID.get(t2).priceAnchor]),
    voidExceptions);
});

test("all six named exception prices equal shared rounded per-unit cost", { skip: STATIC_SKIP }, () => {
  const costs = loadBuildCosts(data()), byID = new Map(rows.map(row => [row.typeID, row]));
  for (const [t1, t2] of voidExceptions) for (const id of [t1, t2]) {
    assert.equal(byID.get(id).priceAnchor, Math.round(costs.price(id).buildCostISK), byID.get(id).name);
  }
});

test("T2 ammo is priced per round or crystal instead of per blueprint batch", () => {
  for (const name of ["Scourge Fury Heavy Missile", "Conflagration M", "Hail M", "Void M"]) {
    const row = byName.get(name);
    const shelf = shop.items.find(item => item.typeID === row.typeID);
    assert.equal(row.priceAnchor, Math.round(shelf.buildCostISK), name);
  }
});

test("every recipe and quantity stays identical to dedea637", () => {
  assert.equal(rows.length, baseline.length);
  assert.deepEqual(rows.map(row => row.typeID), baseline.map(row => row.typeID), "reviewed row order stays fixed");
  const before = new Map(baseline.map(row => [row.typeID, row]));
  for (const row of rows) {
    const { priceAnchor: oldAnchor, ...oldPolicy } = before.get(row.typeID);
    const { priceAnchor: newAnchor, ...newPolicy } = row;
    assert.deepEqual(newPolicy, oldPolicy, row.name);
    for (const field of ["factionRecipe", "targetQuantity", "shipmentQuantity", "productionBatch"]) {
      assert.equal(JSON.stringify(row[field]), JSON.stringify(before.get(row.typeID)[field]), row.name + ": " + field);
    }
  }
});

test("starter shop list stays byte-identical to bc75fb80", () => {
  const bytes = fs.readFileSync(path.join(__dirname, "../src/_secondary/factionMarkets/starterVendorList.json"));
  assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), SHOP_HASH);
});

// Exercise every branch of the shared cost rule independently of the real catalog.
test("shared cost rule: V1, manufacturing/formula, one extra material level, per-unit static fallback", () => {
  const recipe = (blueprintTypeID, productTypeID, materials, outputQuantity = 1, reaction = false) =>
    ({ blueprintTypeID, productTypeID, materials: materials.map(([typeID, quantity]) => ({ typeID, quantity })), outputQuantity, reaction });
  const input = { blueprints: [recipe(30, 100, [[10, 3]], 5), recipe(20, 101, [[100, 5]]),
    recipe(10, 102, [[101, 1]]), recipe(15, 103, [[10, 9]], 3, true),
    recipe(2, 104, [[10, 100]], 1, true), recipe(8, 104, [[10, 7]]), recipe(7, 104, [[10, 4]])],
    basePrice: id => id === 102 ? 100 : id === 105 ? 320000 : 0,
    portionSize: id => id === 105 ? 4 : 1 };
  const cost = loadBuildCosts(input, { 10: { price: 2 }, 106: { price: 0.123456 } });
  assert.deepEqual(cost.price(100), { buildCostISK: 1.2, source: "BP-materials" });
  assert.deepEqual(cost.price(101), { buildCostISK: 6, source: "BP-materials" });
  assert.deepEqual(cost.price(102), { buildCostISK: 100, source: "S1-item" }, "a second missing-material level must fall back");
  assert.deepEqual(cost.price(103), { buildCostISK: 6, source: "BP-materials" }, "reaction formula uses its actual output");
  assert.deepEqual(cost.price(104), { buildCostISK: 8, source: "BP-materials" }, "manufacturing then lowest blueprint ID wins");
  assert.deepEqual(cost.price(105), { buildCostISK: 80000, source: "S1-item" });
  assert.deepEqual(cost.price(106), { buildCostISK: 0.1235, source: "V1" });
  assert.equal(cost.price(107), null);
  assert.deepEqual(loadBuildCosts(input, { 100: { price: 9 } }).price(100), { buildCostISK: 9, source: "V1" }, "V1 wins over a blueprint");
});

test("every eligible change equals the shared cost; all other anchors stay fixed", { skip: STATIC_SKIP }, () => {
  const costs = loadBuildCosts(data());
  const oldRows = new Map(baseline.map(row => [row.typeID, row]));
  const protectedCategories = new Set(["low_mineral", "high_mineral", "ore", "raw_ice", "ice_product", "moon_material"]);
  // LU Market, 3 Nov: correct both members of a pair that would violate T1 < T2.
  const pairRepricing = new Set(["Small Tractor Beam I", "Small Tractor Beam II",
    "Simple Asteroid Mining Crystal Type A I", "Simple Asteroid Mining Crystal Type A II",
    "Antimatter Charge S", "Antimatter Charge M", "Antimatter Charge L"]);
  const missing = [];
  let changed = 0;
  for (const row of rows) {
    const old = oldRows.get(row.typeID);
    const ref = costs.price(row.typeID);
    if (!ref) missing.push(row.name);
    const t2Ammo = row.category === "ammo" && data().types.get(row.typeID)?.metaGroupID === 2 && data().portionSize(row.typeID) > 1;
    const eligible = ref && !protectedCategories.has(row.category) && (old.priceAnchor === 250000 || t2Ammo || pairRepricing.has(row.name)
      || old.priceAnchor > ref.buildCostISK * 3 || old.priceAnchor * 3 < ref.buildCostISK);
    assert.equal(row.priceAnchor, eligible ? Math.round(ref.buildCostISK) : old.priceAnchor, row.name);
    assert.ok(row.priceAnchor > 0, row.name + " positive price");
    if (row.priceAnchor !== old.priceAnchor) changed++;
  }
  assert.equal(changed, 378);
  assert.deepEqual(missing.sort(), [...noBuildCost].sort());
});

test("all T2 catalog ammo uses per-unit cost, including rounds outside the shop", { skip: STATIC_SKIP }, () => {
  const costs = loadBuildCosts(data());
  const ammo = rows.filter(row => row.category === "ammo" && data().types.get(row.typeID)?.metaGroupID === 2
    && data().portionSize(row.typeID) > 1);
  assert.ok(ammo.length >= 13, "the old batch-price examples are included");
  for (const row of ammo) assert.equal(row.priceAnchor, Math.round(costs.price(row.typeID).buildCostISK), row.name);
});

test("generator rebuild is byte-identical to the committed catalog", { skip: STATIC_SKIP }, () => {
  const Module = require("node:module");
  const file = path.join(ROOT, "tools/build-faction-production-goods.js");
  const output = path.join(ROOT, "server/src/space/npc/ambientTraffic/factionProductionGoods.json");
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  const nativeRequire = loaded.require.bind(loaded);
  let written = null, count = 0;
  loaded.require = id => id === "node:fs" ? { ...fs, writeFileSync(destination, bytes) {
    assert.equal(destination, output);
    written = bytes;
    count++;
  } } : nativeRequire(id);
  loaded._compile(fs.readFileSync(file, "utf8"), file);
  assert.equal(count, 1);
  assert.equal(written, fs.readFileSync(output, "utf8"));
});

// b30.4 (order 23): re-pinned on purpose - the only non-anchor change since dedea637's pin is the one new good,
// 24305 Modulated Deep Core Strip Miner II (a hand-checked 34-line row, bill = Modulated Strip Miner II's).
test("only priceAnchor numeric bytes differ from dedea637 (plus the b30.4 good 24305)", () => {
  const bytes = fs.readFileSync(path.join(ROOT, "server/src/space/npc/ambientTraffic/factionProductionGoods.json"), "utf8");
  const withoutAnchors = bytes.replace(/("priceAnchor": )[-+0-9.eE]+/g, "$1<anchor>");
  assert.equal(crypto.createHash("sha256").update(withoutAnchors).digest("hex"),
    "7e8b3b38d08adf853c99f42d1adc0c4a76fe4b72282e48c3d60591df16a27d05");
});
