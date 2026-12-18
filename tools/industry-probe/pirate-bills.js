"use strict";

// Compile once from static reference data. The runtime reads only the saved
// result, never reference tables or a market. Use the hull-bills audit's prices:
// catalog anchor, then SDE basePrice, then apportioned manufacturing/reaction
// ingredients. Any incomplete valuation keeps the existing faction bill.
function buildPirateBills({ types, definitions, goods, getGood, getFactionParts, source }) {
  const byID = new Map(types.map(type => [type.typeID, type]));
  const production = new Map();
  for (const definition of definitions) {
    for (const activityName of ["manufacturing", "reaction"]) {
      const activity = definition.activities?.[activityName];
      if (!activity?.materials?.length) continue;
      for (const product of activity.products || []) {
        production.set(product.typeID, { definition, activity, activityName, output: product.quantity });
      }
    }
  }
  const prices = {};
  function valueOf(typeID, ancestors = new Set()) {
    const type = byID.get(typeID);
    const anchor = Number(getGood(typeID)?.priceAnchor);
    const basePrice = Number(type?.basePrice);
    const price = anchor > 0 ? anchor : basePrice;
    const priceSource = anchor > 0 ? "LU static anchor" : "SDE basePrice";
    if (Number.isFinite(price) && price > 0) {
      prices[typeID] = { name: type?.name || String(typeID), valueISK: price, source: priceSource };
      return { valueISK: price, unpriced: [] };
    }
    const recipe = production.get(typeID);
    if (!recipe || ancestors.has(typeID) || !(recipe.output > 0)) return { valueISK: 0, unpriced: [typeID] };
    const next = new Set(ancestors).add(typeID);
    const inputs = recipe.activity.materials.map(input => ({ ...input, valuation: valueOf(input.typeID, next) }));
    const unpriced = [...new Set(inputs.flatMap(input => input.valuation.unpriced))].sort((a,b) => a-b);
    const valueISK = inputs.reduce((sum,input) => sum + input.quantity * input.valuation.valueISK / recipe.output, 0);
    if (!unpriced.length && Number.isFinite(valueISK) && valueISK > 0) {
      prices[typeID] = { name: type?.name || String(typeID), valueISK,
        source: "apportioned component/reaction inputs", blueprintTypeID: recipe.definition.blueprintTypeID,
        activity: recipe.activityName, output: recipe.output,
        inputs: inputs.map(({ typeID, quantity }) => ({ typeID, quantity })) };
    }
    return { valueISK, unpriced };
  }
  const mix = [{ typeID: 34, share: 0.6 }, { typeID: 35, share: 0.25 }, { typeID: 36, share: 0.15 }];
  const mineralPrices = mix.map(mineral => valueOf(mineral.typeID));
  const entries = {};
  for (const good of goods.filter(g => g.factionRecipe?.kind === "advanced").sort((a,b) => a.typeID-b.typeID)) {
    const native = production.get(good.typeID);
    const entry = { name: good.name, outputPerRun: good.factionRecipe.output,
      legacyPriceAnchorISK: good.priceAnchor,
      legacyValueISK: good.priceAnchor * good.factionRecipe.output * 0.82,
      legacyMaterials: good.factionRecipe.fundedMaterials.map(input => ({ ...input })) };
    entries[good.typeID] = entry;
    if (!native || native.activityName !== "manufacturing") {
      Object.assign(entry, { status: "fallback", reason: "EVE_RECIPE_MISSING" });
      continue;
    }
    const validRecipe = Number.isFinite(native.output) && native.output > 0 &&
      native.activity.materials.every(input => Number.isFinite(input.quantity) && input.quantity > 0);
    if (!validRecipe || !(entry.outputPerRun > 0)) {
      Object.assign(entry, { status: "fallback", reason: "EVE_RECIPE_UNUSABLE" });
      continue;
    }
    entry.blueprintTypeID = native.definition.blueprintTypeID;
    entry.eveOutputPerRun = native.output;
    entry.eveMaterials = native.activity.materials.map(input => {
      const valuation = valueOf(input.typeID);
      return { typeID: input.typeID, name: byID.get(input.typeID)?.name || String(input.typeID),
        quantity: input.quantity, unitValueISK: valuation.valueISK, unpriced: valuation.unpriced };
    });
    entry.factionParts = getFactionParts(good).map(input => {
      const valuation = valueOf(input.typeID);
      return { ...input, unitValueISK: valuation.valueISK, unpriced: valuation.unpriced };
    });
    const unpriced = [...new Set([...entry.eveMaterials, ...entry.factionParts]
      .flatMap(input => input.unpriced))].sort((a,b) => a-b);
    // Value the full native recipe, then subtract only the part actually
    // charged physically. The owner capped the remaining mineral budget at
    // the original #223 price-anchor budget; its saved materials stay intact.
    const valueISK = entry.eveMaterials.reduce((sum,input) => sum + input.quantity * input.unitValueISK, 0) *
      entry.outputPerRun / native.output;
    const factionPartValueISK = entry.factionParts.reduce((sum,input) => sum + input.quantityPerRun * input.unitValueISK, 0);
    if (unpriced.length || !Number.isFinite(valueISK) || valueISK <= 0 ||
        !Number.isFinite(factionPartValueISK) || factionPartValueISK < 0 ||
        entry.factionParts.some(input => !Number.isSafeInteger(input.quantityPerRun) || input.quantityPerRun <= 0) ||
        !Number.isFinite(entry.legacyValueISK) || entry.legacyValueISK <= 0 ||
        mineralPrices.some(price => price.unpriced.length || !(price.valueISK > 0))) {
      Object.assign(entry, { status: "fallback", reason: "EVE_VALUE_UNUSABLE", unpriced });
      continue;
    }
    const mineralValueISK = Math.max(0, valueISK - factionPartValueISK);
    const rule = mineralValueISK < entry.legacyValueISK ? "recipe-value" : "legacy-cap";
    const materials = rule === "legacy-cap" ? entry.legacyMaterials.map(input => ({ ...input })) :
      mix.map((mineral,index) => ({ typeID: mineral.typeID,
        typeName: byID.get(mineral.typeID)?.name,
        quantityPerRun: Math.ceil(mineralValueISK * mineral.share / mineralPrices[index].valueISK) }));
    if (materials.some(input => !Number.isSafeInteger(input.quantityPerRun))) {
      Object.assign(entry, { status: "fallback", reason: "EVE_VALUE_UNUSABLE", unpriced });
      continue;
    }
    Object.assign(entry, { status: "ready", eveValueISK: valueISK, factionPartValueISK,
      mineralValueISK, billedValueISK: Math.min(mineralValueISK, entry.legacyValueISK), rule, materials });
  }
  return { version: 1, source, valuation: "EVE ingredient value minus the saved value of the physical faction part, capped at the original #223 mineral budget",
    mix, prices, entries };
}

// #338 (LU Market ruling, 3 Nov 2026): the saved bills are reviewed history.
// Rebuild them only from the frozen inputs they were built from, never from
// the live catalog anchors, which now follow build costs.
const FROZEN_ANCHORS = "server/tests/fixtures/pirateBillLegacyAnchors.json";
const LEGACY_RECIPES = "server/tests/fixtures/pirateOriginalLegacyRecipes.json";
const SAVED_BILLS = "server/src/_secondary/pirateAdvancedBills.json";
const GOODS_FILE = "server/src/space/npc/ambientTraffic/factionProductionGoods.json";

function staticInputs(root, blueprintsPath) {
  const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
  const read = name => JSON.parse(fs.readFileSync(path.join(root,"_local/gameStore/data",name,"data.json")));
  const raw = fs.readFileSync(blueprintsPath);
  const definitions = raw.toString("utf8").split("\n").filter(Boolean).map(line => {
    const blueprint = JSON.parse(line);
    return { blueprintTypeID: blueprint._key, activities: blueprint.activities };
  });
  const source = { ...read("industryBlueprints").source,
    blueprintsSHA256: crypto.createHash("sha256").update(raw).digest("hex"),
    prices: "LU livingEconomyCatalog anchors, then CCP itemTypes basePrice, then apportioned recipe inputs" };
  delete source.generatedAt;
  return { types: read("itemTypes").types, definitions, source };
}

// Product rows keep their reviewed advanced recipe: the 17 hulls that moved to
// permanent recipes use their saved legacy recipe, as the bill test does.
function frozenProducts(root, frozen, getGood) {
  const path = require("node:path");
  const legacy = require(path.join(root, LEGACY_RECIPES)).recipes;
  return frozen.products.map(typeID => {
    const good = getGood(typeID);
    if (!good) throw Error(`PIRATE_BILL_PRODUCT_MISSING:${typeID}`);
    return legacy[typeID] ? { ...good, factionRecipe: legacy[typeID] } : good;
  });
}

function rebuildPirateBills({ root, blueprintsPath }) {
  const path = require("node:path");
  const frozen = require(path.join(root, FROZEN_ANCHORS));
  const catalog = require(path.join(root, "server/src/space/npc/ambientTraffic/livingEconomyCatalog"));
  const exotic = require(path.join(root, "server/src/space/npc/ambientTraffic/livingExoticMaterials"));
  const frozenGood = typeID => {
    const key = String(typeID);
    if (!Object.hasOwn(frozen.anchors, key)) throw Error(`PIRATE_BILL_ANCHOR_NOT_FROZEN:${typeID}`);
    const anchor = frozen.anchors[key];
    return anchor > 0 && !Object.hasOwn(frozen.unanchoredInSavedBills, key) ? { priceAnchor: anchor } : null;
  };
  const goods = frozenProducts(root, frozen, typeID => catalog.getGood(typeID))
    .map(good => ({ ...good, priceAnchor: frozenGood(good.typeID).priceAnchor }));
  const { types, definitions, source } = staticInputs(root, blueprintsPath);
  const result = buildPirateBills({ types, definitions, goods, getGood: frozenGood,
    getFactionParts: good => exotic.industry.finiteRecipe({ materials: [] }, good).materials, source });
  return JSON.stringify(result, null, 2) + "\n";
}

// One-time freeze: record the pre-#338 anchor of every type the tool reads, on
// the catalog of <rev>. Types the saved file valued without an anchor (they
// joined the catalog after it was built) are listed, so a rebuild stays exact.
function freezeLegacyAnchors({ root, rev, blueprintsPath }) {
  const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process"), Module = require("node:module");
  const show = file => cp.execFileSync("git", ["show", `${rev}:${file}`], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  const goodsFile = path.join(root, GOODS_FILE);
  if (require.cache[goodsFile]) throw Error("FREEZE_NEEDS_A_FRESH_PROCESS");
  require.cache[goodsFile] = Object.assign(new Module(goodsFile), { filename: goodsFile, loaded: true, exports: JSON.parse(show(GOODS_FILE)) });
  const catalog = require(path.join(root, "server/src/space/npc/ambientTraffic/livingEconomyCatalog"));
  const exotic = require(path.join(root, "server/src/space/npc/ambientTraffic/livingExoticMaterials"));
  const saved = JSON.parse(show(SAVED_BILLS));
  const products = Object.keys(saved.entries).map(Number).sort((a,b) => a-b);
  const goods = frozenProducts(root, { products }, typeID => catalog.getGood(typeID));
  const read = new Set(goods.map(good => good.typeID));
  const { types, definitions, source } = staticInputs(root, blueprintsPath);
  buildPirateBills({ types, definitions, goods, source,
    getGood: typeID => { read.add(Number(typeID)); return catalog.getGood(typeID); },
    getFactionParts: good => exotic.industry.finiteRecipe({ materials: [] }, good).materials });
  const anchors = {}, unanchoredInSavedBills = {};
  for (const typeID of [...read].sort((a,b) => a-b)) {
    const anchor = Number(catalog.getGood(typeID)?.priceAnchor);
    anchors[typeID] = anchor > 0 ? anchor : null;
    const valued = saved.prices[typeID];
    if (anchor > 0 && valued && valued.source !== "LU static anchor") {
      unanchoredInSavedBills[typeID] = { name: valued.name, savedSource: valued.source };
    }
  }
  return { note: "Pre-#338 catalog anchors of every type tools/industry-probe/pirate-bills.js reads. " +
    "Frozen: the saved pirate bills are history and must not follow repriced catalog anchors.",
  command: `node tools/industry-probe/pirate-bills.js --freeze ${rev} <CCP blueprints.jsonl>`,
  catalogRevision: cp.execFileSync("git", ["rev-parse", rev], { cwd: root, encoding: "utf8" }).trim(),
  products, anchors, unanchoredInSavedBills };
}

if (require.main === module) {
  const fs = require("node:fs"), path = require("node:path");
  const root = path.join(__dirname,"../..");
  const args = process.argv.slice(2);
  if (args[0] === "--freeze" && args.length === 3) {
    const frozen = freezeLegacyAnchors({ root, rev: args[1], blueprintsPath: args[2] });
    fs.writeFileSync(path.join(root, FROZEN_ANCHORS), JSON.stringify(frozen, null, 2) + "\n");
    console.log(JSON.stringify({ output: FROZEN_ANCHORS, products: frozen.products.length,
      anchors: Object.keys(frozen.anchors).length, unanchoredInSavedBills: frozen.unanchoredInSavedBills }));
  } else if (args.length === 1 || (args[0] === "--check" && args.length === 2)) {
    const check = args[0] === "--check";
    const output = path.join(root, SAVED_BILLS);
    const bytes = rebuildPirateBills({ root, blueprintsPath: args[check ? 1 : 0] });
    if (check) {
      const same = fs.readFileSync(output, "utf8") === bytes;
      console.log(same ? "pirateAdvancedBills.json matches the frozen rebuild" : "pirateAdvancedBills.json DIFFERS from the frozen rebuild");
      process.exitCode = same ? 0 : 1;
    } else {
      fs.writeFileSync(output, bytes);
      const result = JSON.parse(bytes);
      console.log(JSON.stringify({ output, products: Object.keys(result.entries).length,
        fallbacks: Object.entries(result.entries).filter(([,entry])=>entry.status!=="ready") }));
    }
  } else {
    throw Error("Usage: node tools/industry-probe/pirate-bills.js [--check] <CCP blueprints.jsonl> | --freeze <rev> <CCP blueprints.jsonl>");
  }
}

module.exports = { buildPirateBills, rebuildPirateBills, freezeLegacyAnchors };
