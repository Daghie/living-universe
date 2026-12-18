"use strict";

// Starter vendor list: the committed JSON is exactly what the committed generator writes, every v2
// row survives into v3, and every price follows the build-cost rule of price revision 2 (owner,
// 28 Oct 2026), which replaced the v2 prices.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const LIST_PATH = path.join(REPO_ROOT, "server/src/_secondary/factionMarkets/starterVendorList.json");
const generator = require(path.join(REPO_ROOT, "tools/market-starter-vendor/buildStarterVendorList.js"));
const v2Base = require(path.join(REPO_ROOT, "tools/market-starter-vendor/v2Base.json"));
const LIST = require(LIST_PATH);

// The list is built from static data build 3396210; another build would legitimately differ.
const SDE_BUILD = "eve-online-static-data-3396210-jsonl";
const SDE_DIR = [process.env.STARTER_VENDOR_SDE_ROOT, path.join(REPO_ROOT, "_local", "sde"), path.join(REPO_ROOT, "data")]
  .filter(Boolean).map((root) => path.join(root, SDE_BUILD))
  .find((dir) => fs.existsSync(path.join(dir, "types.jsonl")) && fs.existsSync(path.join(dir, "blueprints.jsonl")));
const ITEM_TYPES = path.join(REPO_ROOT, "_local/gameStore/data/itemTypes/data.json");
const SKIP = !SDE_DIR ? `static data ${SDE_BUILD} not present (_local/sde or STARTER_VENDOR_SDE_ROOT)`
  : !fs.existsSync(ITEM_TYPES) ? "world itemTypes (_local/gameStore/data) not present" : false;

test("every v2 row and original is kept in v3, each shelf row priced by the build-cost rule", () => {
  const byID = new Map(LIST.items.map((row) => [row.typeID, row]));
  assert.equal(LIST.revision, generator.REVISION);
  assert.equal(LIST.revision, 2, "the shop is not made again in a world that has it");
  assert.equal(LIST.priceRevision, generator.PRICE_REVISION);
  assert.equal(generator.SHOP_MARKUP, 1.25);
  assert.equal(v2Base.items.length, 538);
  assert.equal(v2Base.blueprints.length, 519);
  for (const old of v2Base.items) {
    const row = byID.get(old.typeID);
    assert.ok(row && !row.blueprintOf, `${old.name} stays on the shelf`);
    assert.ok(["V1", "BP-materials", "S1-item"].includes(row.priceSource), `${old.name} has a build cost`);
    assert.equal(row.referencePriceISK, Math.max(0.01, Math.round(generator.SHOP_MARKUP * row.buildCostISK * 100) / 100),
      `${old.name}: shop price = 1.25 x build cost`);
  }
  for (const typeID of v2Base.blueprints) assert.ok(byID.get(typeID) && byID.get(typeID).blueprintOf, `original ${typeID} stays`);
});

test("the committed starterVendorList.json equals the generator output", { skip: SKIP }, () => {
  const { items } = generator.build(generator.loadStaticData(SDE_DIR, ITEM_TYPES));
  assert.equal(generator.render(items), fs.readFileSync(LIST_PATH, "utf8"),
    "re-run node tools/market-starter-vendor/buildStarterVendorList.js --sde <dir> --item-types <data.json>");
});

test("the generator reads no LU catalog anchors and has no copied or per-batch price path", () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, "tools/market-starter-vendor/buildStarterVendorList.js"), "utf8");
  for (const banned of ["factionProductionGoods", "livingEconomyCatalog", "COPY-T2", "S1/portion", "BP-base"]) {
    assert.ok(!source.includes(banned), `no ${banned}`);
  }
  assert.ok(LIST.items.every((row) => !["C2", "C1", "S1", "COPY-T2", "S1/portion", "BP-base"].includes(row.priceSource)));
});

test("generator sanity: no T1 at or above its T2, and the V1-vs-materials outliers are the known ones", { skip: SKIP }, () => {
  const { report } = generator.build(generator.loadStaticData(SDE_DIR, ITEM_TYPES));
  assert.deepEqual(report.sanity.t1NotCheaper, []);
  // Reported to the owner (28 Oct 2026), not fixed silently: a reaction formula's product whose V1
  // price and formula-material cost are more than 3x apart.
  assert.deepEqual(report.sanity.v1VsMaterials.map((row) => row.name), ["Tungsten Carbide"]);
  assert.deepEqual(report.leftOut.map((row) => row.name), ["Deactivated Station Key Pass Blueprint"]);
  assert.deepEqual(report.added.datacores.length, 23);
  assert.deepEqual(report.added.decryptors.length, 8);
});
