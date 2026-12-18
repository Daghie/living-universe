"use strict";

// Assembly-input tests assume their faction has already prepared the source
// blueprints. Missing copies now start before datacores arrive (#270); that
// behavior is covered by livingEconomyIndustryStarts.test.js.
module.exports = function holdSourceCopies(state, station, pilot, nowMs) {
  const root = "../../src/space/npc/ambientTraffic/";
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const exoticIndustry = require(root + "livingExoticMaterials").industry;
  const sources = new Set();
  for (const good of catalog.GOODS) {
    const recipe = industry.getRecipe(good, station.corporationID);
    if (recipe?.finiteRuns !== true) continue;
    const { recipe: inventionRecipe } = exoticIndustry.planInvention({
      candidate: { station, good, recipe }, pilot, available: () => 0,
    });
    if (!inventionRecipe?.supported || !inventionRecipe.requiresSourceCopy ||
        sources.has(inventionRecipe.sourceBlueprintTypeID)) continue;
    sources.add(inventionRecipe.sourceBlueprintTypeID);
    industry._testing.createBlueprintAsset(state, { corporationID: station.corporationID,
      stationID: station.stationID, blueprintTypeID: inventionRecipe.sourceBlueprintTypeID,
      productTypeID: inventionRecipe.sourceProductTypeID, original: false, runsRemaining: 10 }, nowMs);
  }
  return sources.size;
};
