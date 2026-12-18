"use strict";

// #304: one synchronous reservation pass owns these disposable indexes. Cached
// input owners are checked even when finished output already covers their order.
function createPriorityInputEligibility({ getGood, getRecipe, factionOf, mayManufacture,
  getRuns, pickCopy }) {
  return function forPass({ economyState, requirements, stations, readQuantity }) {
    const bases = new Map(stations.map(station => [Number(station.stationID), station]));
    const products = new Map(), blueprints = new Map(), outputUnits = new Map();
    const add = (index, key, row) => {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    };
    for (const row of requirements) {
      if (row.demandKind === "production_input") continue;
      const key = `${factionOf(row.corporationID)}:${Number(row.typeID)}`;
      outputUnits.set(key, (outputUnits.get(key) || 0) + Math.max(0, Number(row.remainingQuantity) || 0));
    }
    for (const row of Object.values(economyState.industryBlueprints || {})) {
      if (row.original === true) continue;
      const factionID = Number(row.factionID) || factionOf(row.corporationID);
      add(products, `${factionID}:${Number(row.productTypeID)}`, row);
      add(blueprints, `${factionID ? `f${factionID}` : `s${Number(row.stationID)}`}:${Number(row.blueprintTypeID)}`, row);
    }
    const answers = new Map(), quantities = new Map();
    return (row, reservations) => {
      const key = `${Number(row.stationID)}:${Number(row.outputTypeID)}`;
      if (answers.has(key)) return answers.get(key);
      const station = bases.get(Number(row.stationID));
      const good = getGood(Number(row.outputTypeID));
      const recipe = station && good && getRecipe(good, station.corporationID);
      let allowed = Boolean(recipe && !recipe.exoticBlocked && mayManufacture(station, good));
      if (allowed && !recipe.permanentAccess) {
        const factionID = factionOf(station.corporationID);
        const runs = getRuns(station, good, recipe, outputUnits.get(`${factionID}:${good.typeID}`) || 1);
        allowed = recipe.finiteRuns === true
          ? Boolean(pickCopy(products.get(`${factionID}:${good.typeID}`) || [], runs))
          : (blueprints.get(`${factionID ? `f${factionID}` : `s${Number(station.stationID)}`}:${Number(recipe.blueprintTypeID)}`) || [])
            .some(copy => !String(copy.inUseByJobID || "").trim() && Number(copy.runsRemaining) >= runs);
      }
      if (allowed) {
        const held = reservations.get(Number(station.stationID));
        for (const material of recipe.materials) {
          const stockKey = `${station.stationID}:${station.corporationID}:${material.typeID}`;
          if (!quantities.has(stockKey)) quantities.set(stockKey,
            Math.max(0, Number(readQuantity(station, material.typeID)) || 0));
          const quantity = quantities.get(stockKey);
          const owner = held?.get(Number(material.typeID));
          const otherHeld = owner && Number(owner.outputTypeID) !== Number(good.typeID)
            ? Math.min(quantity, Number(owner.remainingQuantity) || 0) : 0;
          if (quantity - otherHeld <= 0) { allowed = false; break; }
        }
      }
      answers.set(key, allowed);
      return allowed;
    };
  };
}

module.exports = { createPriorityInputEligibility };
