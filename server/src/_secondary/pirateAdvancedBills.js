"use strict";

// One immutable code snapshot, indexed by product. Missing/unusable entries
// keep the original bill; capped entries also use that unchanged saved path.
// No reference table or world balance is consulted.
function createPirateAdvancedBills({ source }) {
  function materials(good) {
    const entry = source.entries[good.typeID];
    if (entry?.status !== "ready" || entry.outputPerRun !== good.factionRecipe.output ||
        entry.rule !== "recipe-value") {
      return good.factionRecipe.fundedMaterials;
    }
    return entry.materials.map(input => ({ ...input }));
  }
  return { materials };
}

module.exports = { createPirateAdvancedBills };
