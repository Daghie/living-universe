"use strict";

const REVISION = 1;

// Freeze the owner's one-time access grant from the faction's existing factory
// permissions. Access is a design right, never a stock item or a T2 original.
function createT1AccessGrant({ goods, recipeFor, factionOf, mayBuild, holdsOriginal, factionIDs = [] }) {
  const expectedFactions = [...new Set(factionIDs)];
  // Nine receipt reads after startup; no factory, blueprint or recipe scans.
  function complete(state) {
    return expectedFactions.length > 0 && expectedFactions.every(factionID => {
      const receipt = state.industryT1AccessGrants?.[factionID];
      return receipt?.revision === REVISION && receipt.factionID === factionID;
    });
  }
  function grant(state, stations, nowMs) {
    state.industryT1AccessGrants ||= {};
    const factories = new Map();
    for (const station of stations) {
      const factionID = factionOf(station.corporationID);
      if (!(factionID > 0) || station.factionResourceAccess !== true) continue;
      if (!factories.has(factionID)) factories.set(factionID, []);
      factories.get(factionID).push(station);
    }
    let granted = 0;
    const missing = [...factories.keys()].some(id => !state.industryT1AccessGrants[id]);
    const originals = new Map();
    if (missing) for (const bp of Object.values(state.industryBlueprints || {})) {
      if (bp.original !== true) continue;
      const factionID = factionOf(bp.corporationID);
      if (!originals.has(factionID)) originals.set(factionID, new Set());
      originals.get(factionID).add(Number(bp.blueprintTypeID));
    }
    // An existing receipt does no recipe or authority reads on later calls.
    for (const [factionID, bases] of factories) {
      const prior = state.industryT1AccessGrants[factionID];
      if (prior) {
        if (prior.revision !== REVISION || prior.factionID !== factionID) throw Error("T1_ACCESS_GRANT_COLLISION");
        continue;
      }
      const products = [];
      for (const good of goods) {
        if (good.factionRecipe?.kind !== "advanced" || !bases.some(station => mayBuild(station, good))) continue;
        const recipe = recipeFor(good);
        if (!recipe?.requiresSourceCopy || !(recipe.sourceBlueprintTypeID > 0) || !(recipe.sourceProductTypeID > 0)) continue;
        products.push({ productTypeID: Number(good.typeID), sourceProductTypeID: recipe.sourceProductTypeID,
          sourceBlueprintTypeID: recipe.sourceBlueprintTypeID,
          previouslyAvailable: Boolean(originals.get(factionID)?.has(recipe.sourceBlueprintTypeID) ||
            holdsOriginal(state, factionID, recipe, bases)) });
      }
      products.sort((a, b) => a.productTypeID - b.productTypeID);
      state.industryT1AccessGrants[factionID] = { revision: REVISION, factionID,
        receiptID: `faction-invention-t1-access:v1:${factionID}`, grantedAtMs: nowMs,
        products, sources: Object.fromEntries(products.map(row => [row.sourceBlueprintTypeID, row.sourceProductTypeID])),
        waitingBefore: products.filter(row => !row.previouslyAvailable).length, waitingAfter: 0 };
      granted++;
    }
    return granted;
  }
  function permits(state, corporationID, recipe) {
    const receipt = state.industryT1AccessGrants?.[factionOf(corporationID)];
    return receipt?.revision === REVISION &&
      receipt.sources?.[recipe.sourceBlueprintTypeID] === recipe.sourceProductTypeID;
  }
  return { grant, permits, complete };
}

module.exports = { REVISION, createT1AccessGrant };
