"use strict";
const path = require("node:path");
const policy = require(path.join(__dirname, "../../../services/mining/lowsecResourcePolicy"));
const refinedBills = new WeakMap();
const pirateBills = require("../../../_secondary/pirateAdvancedBills").createPirateAdvancedBills({
  source: require("../../../_secondary/pirateAdvancedBills.json"),
});

function oreMaterials(spec, catalog, available, runs = 1) {
  const families = [
    { ids: Object.values(policy.FAMILIES).filter(f => f.tier === "advanced").flatMap(f => f.typeIDs), m3: spec.advancedM3 },
    { ids: policy.MOON_TYPE_IDS, m3: spec.moonM3 },
  ];
  return families.map(family => {
    let first = null;
    let selected = null;
    for (const id of family.ids) {
      const good = catalog.getGood(id);
      if (!good) continue;
      first ||= good;
      // The initial recipe has no stock reader and needs only the default
      // material. Stock-aware planning still checks alternatives in order.
      if (available === undefined || available(good.typeID) >= Math.ceil(family.m3 / good.volume) * runs) {
        selected = good;
        break;
      }
    }
    const good = selected || first;
    if (!good) throw Error("FACTION_ORE_RECIPE_INPUT_MISSING");
    return { typeID: good.typeID, typeName: good.name, quantityPerRun: Math.ceil(family.m3 / good.volume) };
  });
}

function recipe(good, catalog, available, runs, corporationID) {
  const spec = good && good.factionRecipe;
  if (!spec) return null;
  const funded = spec.kind === "advanced" && require("./factionProductionOwners").getEmployer(corporationID)?.pirate;
  // The old advanced volume bill is expressed as the refined output of its
  // default ingredients at normal 50% yield. It retains the authored ore cost;
  // factories consume minerals/moon materials while all incoming ore is refined.
  const refined = () => {
    if (refinedBills.has(spec)) return refinedBills.get(spec);
    const service = require("../../../services/reprocessing");
    const totals = new Map();
    for (const input of oreMaterials(spec, catalog, undefined, 1)) {
      const profile = service.getReprocessingProfile(input.typeID);
      if (!profile) throw Error(`FACTION_REFINING_PROFILE_MISSING:${input.typeID}`);
      for (const material of service.getTypeMaterials(input.typeID)) {
        const typeID = Number(material.materialTypeID);
        const quantity = Math.ceil(input.quantityPerRun * material.quantity * 0.5 / profile.portionSize);
        totals.set(typeID, (totals.get(typeID) || 0) + quantity);
      }
    }
    const materials = [...totals].map(([typeID, quantityPerRun]) => ({ typeID, typeName: catalog.getGood(typeID)?.name, quantityPerRun }));
    refinedBills.set(spec, materials);
    return materials;
  };
  // #261 X7: advanced (T2 and pirate) products build only from finite copies,
  // and pirate hulls add their own NET Resonator to the bill.
  return require("./livingExoticMaterials").industry.finiteRecipe({
    blueprintTypeID: good.typeID, blueprintName: `${good.name} Faction Manufacturing Authority`,
    productTypeID: good.typeID, productTypeName: good.name, productQuantityPerRun: spec.output,
    timePerRunSeconds: spec.seconds, maxProductionLimit: 1000, copyingTimeSeconds: 1,
    materialResearchTimeSeconds: 1, timeResearchTimeSeconds: 1, permanentAccess: true,
    factionRecipe: funded ? "funded-advanced" : spec.kind, materials: funded ? pirateBills.materials(good) : spec.kind === "advanced" ? refined() : spec.materials }, good);
}
module.exports = { recipe, oreMaterials };
