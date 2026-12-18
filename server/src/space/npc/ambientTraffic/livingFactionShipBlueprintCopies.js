"use strict";

// Engine adapter for the owner-approved copy issuer. It grants no production
// permission: selected fits, recipes, workers and factory gates remain native.
const { createFactionShipBlueprintCopies, FACTION_HULL_NAMES } = require("../../../_secondary/factionShipBlueprintCopies");
const owners = require("./factionProductionOwners");
const authority = require("./livingEconomyBlueprintAuthority");
const industry = require("./livingEconomyIndustry");
const catalog = require("./livingEconomyCatalog");
const log = require("../../../utils/logger");
const factionOf = corporationID => Number(owners.getEmployer(corporationID)?.factionID) || 0;
const originals = new Set();
for (const corporation of authority.listCorporations()) {
  const factionID = factionOf(corporation.corporationID) || owners.EMPLOYERS
    .find(owner => owner.factionName === corporation.factionName)?.factionID || 0;
  for (const row of corporation.blueprints) originals.add(`${factionID}:${row.productTypeID}`);
}
let resolvedHulls = null;
function hulls() {
  if (!resolvedHulls) {
    const authoring = require("../governance/doctrineAuthoring");
    // Tests require every listed hull to resolve. A broken runtime catalog
    // logs the gap once instead of stopping the rest of the world's startup.
    resolvedHulls = FACTION_HULL_NAMES.map(name => {
      let reason = "catalog hull or recipe unavailable";
      try {
        const good = catalog.getGood(authoring.itemTypeIDByName(name, "faction ship copies"));
        if (good && good.category === catalog.CATEGORY.SHIP && good.factionRecipe) return good;
      } catch (error) {
        reason = error.message;
      }
      log.error(`FACTION_SHIP_COPY_HULL_RECIPE_MISSING:${name}: ${reason}`);
      return null;
    }).filter(Boolean);
  }
  return resolvedHulls;
}

function createIssuer(checkpoint, changed) {
  return createFactionShipBlueprintCopies({
    hulls, factionIDs: [...new Set(owners.EMPLOYERS.map(owner => owner.factionID))].sort((a, b) => a - b),
    factionOf, recipeFor: (good, corporationID) => industry.getRecipe(good, corporationID),
    holdsOriginal: (factionID, good) => originals.has(`${factionID}:${good.typeID}`),
    mayBuild: (station, good) => catalog.getProducerCeiling(station, good) > 0,
    createAsset: (state, details, nowMs) => industry.createBlueprintAsset(state, details, nowMs),
    checkpoint, changed,
  });
}

module.exports = { createIssuer, hulls };
