"use strict";

// Product policy is authored by name. IDs and SDE recipes are generated from
// the installed target-build data; no played balances are read or written.
// Existing production policy (recipes and all three quantities) is authoritative:
// re-pricing must never recalculate a synthetic bill from the new anchor.
// STARTER_VENDOR_SDE_ROOT points to the parent of CCP JSONL build 3396210.
// Optional: --sde <build dir> --out <file> --check (no write) --report <json file>.
const fs = require("node:fs");
const path = require("node:path");
const { loadBuildCosts, findSdeDirectory } = require("./market-build-cost");
const { loadStaticData } = require("./market-starter-vendor/buildStarterVendorList");
const root = path.join(__dirname, "..");
const dir = path.join(root, "server/src/space/npc/ambientTraffic");
const read = name => JSON.parse(fs.readFileSync(path.join(root, "_local/gameStore/data", name, "data.json")));
const args = {};
const argv = typeof process === "undefined" ? [] : process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--check") args.check = true;
  else if (argv[i] === "--dry-run") args.dryRun = true;
  else if (["--sde", "--out", "--report"].includes(argv[i]) && argv[i + 1]) args[argv[i].slice(2)] = argv[++i];
  else throw Error(`Unknown or incomplete argument: ${argv[i]}`);
}
const data = loadStaticData(args.sde || findSdeDirectory(root), path.join(root, "_local/gameStore/data/itemTypes/data.json"));
const pricing = loadBuildCosts(data);
const committed = require(path.join(dir, "factionProductionGoods.json"));
const previousByID = new Map(committed.map(row => [row.typeID, row]));
const protectedCategories = new Set(["low_mineral", "high_mineral", "ore", "raw_ice", "ice_product", "moon_material"]);
const report = { changes: [], noBuildCost: [], pairExceptions: [] };
const types = read("itemTypes").types;
const definitions = read("industryBlueprints").blueprintDefinitions;
const names = require(path.join(dir, "factionProductionProducts.json"));
const hullBills = require(path.join(root, "server/src/_secondary/factionHullBills.json"));
const base = require(path.join(dir, "livingEconomyCatalog"));
// Frozen owner choice B, 3 Nov 2026. Existing goods retain their reviewed
// policy and anchors; only these missing racial drones need new SDE recipes.
const COMBAT_DRONE_PRODUCTS = Object.freeze([
  "Acolyte I", "Acolyte II", "Infiltrator I", "Infiltrator II",
  "Valkyrie I", "Valkyrie II", "Vespa I", "Vespa II", "Hornet II",
]);
// #338 rebase: drones use the same shared build-cost table loaded above.
function combatDronePrice(typeID) {
  const cost = pricing.price(typeID);
  if (!(cost?.buildCostISK > 0)) throw Error(`No #338 build cost for drone ${typeID}`);
  return Math.max(1, Math.round(cost.buildCostISK));
}
const byName = new Map(types.filter(t => t.published).map(t => [t.name, t]));
const byID = new Map(types.map(t => [t.typeID, t]));
const blueprints = new Map(definitions.filter(d => d.activities?.manufacturing).map(d => [d.productTypeID, d]));
const invented = new Set(definitions.flatMap(d => d.activities?.invention?.products || []).map(p => p.typeID));
const minerals = new Set(["Tritanium", "Pyerite", "Mexallon", "Isogen", "Nocxium", "Zydrine", "Megacyte"]);
const rows = new Map();
function resolve(name) {
  const t = byName.get(name);
  if (!t || !t.published) throw Error(`Unknown or unpublished production product: ${name}`);
  return t;
}
function add(name, inputOnly = false) {
  const t = resolve(name);
  if (rows.has(t.typeID)) return rows.get(t.typeID);
  if (previousByID.has(t.typeID)) {
    const row = JSON.parse(JSON.stringify(previousByID.get(t.typeID)));
    rows.set(t.typeID, row);
    return row;
  }
  // b30.4 (coord Q1): the deep-core strip miner takes category, quantities, price and so the bill of the
  // Modulated Strip Miner II (its SDE base price alone would give a bill ~24x smaller).
  const BILL_LIKE = { "Modulated Deep Core Strip Miner II": "Modulated Strip Miner II" };
  const existing = base.getGood(t.typeID) || (BILL_LIKE[name] && base.getGood(byName.get(BILL_LIKE[name])?.typeID)) || undefined;
  const bp = blueprints.get(t.typeID);
  const ms = bp?.activities.manufacturing.materials || [];
  const pi = [42,43].includes(t.categoryID);
  const salvage = t.groupName === "Salvaged Materials";
  if (inputOnly && !pi && !salvage && existing) return existing;
  const miningEquipment = /^(Gas Cloud (Scoop|Harvester)|Ice Harvester( Upgrade)?) (I|II)$/.test(name);
  const category = pi ? "planetary" : salvage ? "salvage" : miningEquipment ? "mining_module" :
    existing?.category || ({ 6: "ship", 7: "combat_module", 8: "ammo", 18: "drone" }[t.categoryID]);
  if (!category) throw Error(`No production category: ${name}`);
  const price = COMBAT_DRONE_PRODUCTS.includes(name) ? combatDronePrice(t.typeID) :
    existing?.priceAnchor || Math.max(1000, Math.round(Number(t.basePrice) ||
      (t.categoryID === 6 ? 5000000 : t.categoryID === 8 ? 1000 : 250000)));
  const row = { typeID: t.typeID, name, category, priceAnchor: price,
    targetQuantity: existing?.targetQuantity || (category === "ship" ? 6 : category === "ammo" ? 6000 : 60),
    shipmentQuantity: existing?.shipmentQuantity || (category === "ship" ? 1 : category === "ammo" ? 2000 : 20),
    productionBatch: pi || salvage ? 0 : existing?.productionBatch || (category === "ammo" ? 1000 : category === "ship" ? 1 : 5),
    volume: Number(t.volume) || 0.01 };
  rows.set(t.typeID, row);
  if (minerals.has(name) || ["ice_product", "ore"].includes(category) || pi || salvage) return row;
  const hullBill = hullBills.entries[t.typeID];
  if (hullBill) {
    // Navy/pirate originals keep their reviewed substitutes, including the
    // paid corvette fallback, instead of reverting to the generic 82% bill.
    if (category !== "ship" || hullBill.name !== name || hullBill.blueprintTypeID !== bp?.blueprintTypeID) {
      throw Error(`FACTION_HULL_BILL_MISMATCH:${name}`);
    }
    row.factionRecipe = { kind: "materials", output: hullBill.outputPerRun, seconds: 1800,
      materials: hullBill.materials.map(input => ({ ...input })) };
    return row;
  }
  const advanced = invented.has(bp?.blueprintTypeID) || base.isPirateFactionHull(t.typeID);
  if (advanced) {
    // Delivered raw ore is the complete NPC advanced recipe. These are initial
    // pacing values, not live EVE prices. Both ingredient families are required.
    const volume = category === "ship" ? Math.max(1000, Math.min(30000, t.volume / 10)) : category === "ammo" ? 400 : 120;
    row.factionRecipe = { kind: "advanced", output: category === "ammo" ? 1000 : 1,
      seconds: category === "ship" ? 1800 : 300, advancedM3: volume, moonM3: Math.ceil(volume / 2),
      fundedMaterials: [["Tritanium",0.6],["Pyerite",0.25],["Mexallon",0.15]].map(([n,share])=>({typeID:resolve(n).typeID,typeName:n,
        quantityPerRun:Math.max(1,Math.ceil(price*(category === "ammo" ? 1000 : 1)*0.82*share/base.getGood(resolve(n).typeID).priceAnchor))})) };
  } else if (ms.length && ms.every(m => {
    const x = byID.get(m.typeID);
    return minerals.has(x.name) || x.groupName === "Salvaged Materials" || /Commodities - Tier/.test(x.groupName);
  })) {
    for (const m of ms) add(byID.get(m.typeID).name, true);
    row.factionRecipe = { kind: "materials", output: bp.activities.manufacturing.products.find(p=>p.typeID===t.typeID).quantity,
      seconds: bp.activities.manufacturing.time, materials: ms.map(m=>({typeID:m.typeID, typeName:byID.get(m.typeID).name, quantityPerRun:m.quantity})) };
  } else {
    // Faction fabrication also covers named/meta fittings with no SDE BPO.
    // It consumes a documented mineral budget; it does not create free stock.
    row.factionRecipe = { kind: "fabrication", output: 1, seconds: category === "ship" ? 1800 : 300,
      materials: [["Tritanium",0.6],["Pyerite",0.25],["Mexallon",0.15]].map(([n,share])=>({typeID:resolve(n).typeID,typeName:n,
        quantityPerRun:Math.max(1,Math.ceil(price*0.82*share/base.getGood(resolve(n).typeID).priceAnchor))})) };
  }
  return row;
}
for (const name of [...names, ...COMBAT_DRONE_PRODUCTS]) add(name);
// PI generation includes the real planetary materials referenced by fittings,
// even when the advanced NPC recipe deliberately bypasses their component chain.
for (const name of names) for (const m of blueprints.get(resolve(name).typeID)?.activities.manufacturing.materials || []) {
  const t = byID.get(m.typeID);
  if (/Commodities - Tier/.test(t.groupName)) add(t.name, true);
}
// All planetary tiers accrue directly; every normal salvage drop has a ledger good.
for (const t of types) if (t.published && ([42,43].includes(t.categoryID) || t.groupName === "Salvaged Materials")) add(t.name,true);
// Addendum 1 A2: keep every existing row in place; append the new goods.
const previousOrder = new Map(committed.map((row, index) => [row.typeID, index]));
const result = [...rows.values()].sort((a, b) =>
  (previousOrder.get(a.typeID) ?? committed.length) - (previousOrder.get(b.typeID) ?? committed.length) ||
  a.name.localeCompare(b.name));
const initialAnchors = new Map(result.map(row => [row.typeID, row.priceAnchor]));
const reasons = new Map();
function reprice(row, ref, reason) {
  // Existing generated anchors round to whole ISK; no shop markup or 1,000-ISK floor.
  const anchor = Math.round(ref.buildCostISK);
  if (!(anchor > 0)) throw Error(`BUILD_COST_ROUNDS_TO_ZERO:${row.name}`);
  row.priceAnchor = anchor;
  reasons.set(row.typeID, reason);
}
for (const row of result) {
  const ref = pricing.price(row.typeID);
  if (!ref) {
    report.noBuildCost.push({ typeID: row.typeID, name: row.name, priceAnchor: row.priceAnchor });
    continue;
  }
  if (protectedCategories.has(row.category)) continue;
  const t2Ammo = row.category === "ammo" && data.types.get(row.typeID)?.metaGroupID === 2 && data.portionSize(row.typeID) > 1;
  const old = row.priceAnchor;
  const reason = old === 250000 ? "placeholder" : t2Ammo ? "T2 ammo per unit"
    : old > ref.buildCostISK * 3 || old * 3 < ref.buildCostISK ? "more than 3x" : null;
  if (reason) reprice(row, ref, reason);
}
// LU Market, 3 Nov: T1 < T2 wins over the 3x retention rule. Reprice both
// members of a broken pair, never invent an extra premium to force the order.
const resultByName = new Map(result.map(row => [row.name, row]));
for (const t1 of result) {
  const t2 = / I$/.test(t1.name) && resultByName.get(t1.name + "I");
  if (!t2 || t1.priceAnchor < t2.priceAnchor) continue;
  const first = pricing.price(t1.typeID), second = pricing.price(t2.typeID);
  if (first && second && ![t1, t2].some(row => protectedCategories.has(row.category))) {
    reprice(t1, first, "T1/T2 ordering");
    reprice(t2, second, "T1/T2 ordering");
  }
  if (t1.priceAnchor >= t2.priceAnchor) report.pairExceptions.push({ t1: t1.name, t2: t2.name,
    t1Anchor: t1.priceAnchor, t2Anchor: t2.priceAnchor, reason: first && second ? "build-cost ordering" : "missing build cost" });
}
// Market, 5 Nov 2026: these three SDE ammo pairs keep their shared costs
// even though T1 >= T2. Both members are repriced; never invent a premium.
const resultByID = new Map(result.map(row => [row.typeID, row]));
for (const [firstID, secondID] of [[222, 12612], [230, 12789], [238, 12791]]) {
  const first = resultByID.get(firstID), second = resultByID.get(secondID);
  const firstCost = pricing.price(firstID), secondCost = pricing.price(secondID);
  if (!first || !second || !firstCost || !secondCost) throw Error("MISSING_NAMED_AMMO_PAIR_COST");
  reprice(first, firstCost, "named Antimatter/Void shared-cost pair");
  reprice(second, secondCost, "named Antimatter/Void shared-cost pair");
  if (first.priceAnchor >= second.priceAnchor) report.pairExceptions.push({
    t1: first.name, t2: second.name, t1Anchor: first.priceAnchor, t2Anchor: second.priceAnchor,
    reason: "Market-approved named build-cost ordering exception" });
}
for (const row of result) {
  const old = initialAnchors.get(row.typeID);
  if (old === row.priceAnchor) continue;
  const ref = pricing.price(row.typeID);
  report.changes.push({ typeID: row.typeID, name: row.name, category: row.category,
    old, new: row.priceAnchor, buildCostISK: ref.buildCostISK, source: ref.source, reason: reasons.get(row.typeID) });
}
const additions = result.filter(row => !previousByID.has(row.typeID));
const changed = result.filter(row => previousByID.has(row.typeID) &&
  JSON.stringify(row) !== JSON.stringify(previousByID.get(row.typeID)));
console.log(JSON.stringify({ total: result.length, additions, changed }, null, 2));
const output = JSON.stringify(result, null, 2)+"\n";
if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2)+"\n");
if (args.check) {
  const same = fs.readFileSync(path.join(dir, "factionProductionGoods.json"), "utf8") === output;
  console.log(same ? "factionProductionGoods.json matches the generator" : "factionProductionGoods.json DIFFERS from the generator");
  process.exitCode = same ? 0 : 1;
} else if (args.dryRun) console.log("dry run: nothing written (omit --dry-run to write)");
else {
  fs.writeFileSync(args.out || path.join(dir, "factionProductionGoods.json"), output);
  console.log(`Generated ${result.length} faction goods; ${report.changes.length} anchors changed; ${report.noBuildCost.length} without build cost.`);
}
