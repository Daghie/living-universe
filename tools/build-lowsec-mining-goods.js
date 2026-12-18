"use strict";
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const policy = require("../server/src/services/mining/lowsecResourcePolicy");
const targets = require("../server/src/_secondary/rareOreStockTargets");
const moon = require("../server/src/_secondary/factionMarkets/moonMaterials");
const catalog = require("../server/src/space/npc/ambientTraffic/livingEconomyCatalog");
const read = name => JSON.parse(fs.readFileSync(path.join(root, "_local/gameStore/data", name, "data.json"), "utf8"));
const types = new Map(read("itemTypes").types.map(t => [t.typeID, t]));
const profiles = new Map(read("reprocessingStatic").reprocessingTypes.map(t => [t.typeID, t]));
const ores = [...Object.values(policy.FAMILIES).flatMap(family => family.typeIDs), ...policy.MOON_TYPE_IDS];
const moonOreIDs = new Set(policy.MOON_TYPE_IDS);
const priceOf = name => moon.referencePrice(name) ?? catalog.TRADE_GOODS.find(good => good.name === name)?.priceAnchor;
const materials = new Set();
const records = ores.map(typeID => {
  const type = types.get(typeID), profile = profiles.get(typeID);
  if (!type || !profile?.materials.length) throw new Error(`Missing ore or refine data: ${typeID}`);
  profile.materials.forEach(m => materials.add(m.materialTypeID));
  const moonValue = moonOreIDs.has(typeID) ? moon.moonOreValue({ batchUnits: profile.portionSize,
    outputs: profile.materials.map(m => ({ name: types.get(m.materialTypeID)?.name, quantity: m.quantity })),
    priceOf, yieldRate: 0.5 }) : null;
  if (moonOreIDs.has(typeID) && !(moonValue > 0)) throw Error(`Unpriced moon ore output: ${type.name}; import reviewed moon prices first`);
  return { typeID, name: type.name, category: "ore", volume: type.volume,
    priceAnchor: moonValue ?? Math.max(1, Number(type.basePrice || profile.basePrice || 100) / profile.portionSize),
    targetQuantity: 0, shipmentQuantity: profile.portionSize, productionBatch: 0,
    ...(targets.hasYieldTarget(policy, typeID) ? { oreReserveYield: {
      portionSize: profile.portionSize,
      materials: profile.materials.filter(m => {
        const name = types.get(m.materialTypeID)?.name;
        return ["Isogen", "Nocxium", "Zydrine", "Megacyte", "Morphite"].includes(name);
      }),
    } } : {}) };
});
for (const typeID of [...materials].filter(id => id < 34 || id > 40)) {
  const type = types.get(typeID);
  if (!type) throw new Error(`Missing refined material: ${typeID}`);
  // Morphite is the eighth ordinary mineral. A 200-unit floor is a quarter
  // of Megacyte's shelf; current LU industry has very little demand for it.
  const mineral = type.name === "Morphite";
  if (!mineral && !(moon.referencePrice(type.name) > 0)) throw Error(`Unpriced moon material: ${type.name}`);
  records.push({ typeID, name: type.name, category: mineral ? "high_mineral" : "moon_material", volume: type.volume,
    priceAnchor: mineral ? Math.max(1, Number(type.basePrice) || 100) : moon.referencePrice(type.name), targetQuantity: mineral ? 200 : 0,
    shipmentQuantity: 100, productionBatch: 0 });
}
const output = JSON.stringify(records.sort((a, b) => a.typeID - b.typeID), null, 2) + "\n";
fs.writeFileSync(path.join(root, "server/src/space/npc/ambientTraffic/lowsecMiningGoods.json"), output);
console.log(`${ores.length} supported ores, ${materials.size} material outputs`);
