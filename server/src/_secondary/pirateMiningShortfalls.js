"use strict";

// Read the captured policy, not the cargo-sized request projection. A request's
// hypothetical ore vector must not hide another actual mineral shortage.
function fromPolicy(policy) {
  return policy.factions.filter(faction => faction.factionID > 500005).flatMap(faction =>
    faction.minerals.filter(mineral => mineral.shortfall > 0).map(mineral => ({
      factionID: faction.factionID, mineralTypeID: mineral.typeID, mineralTypeName: mineral.name,
      shortfall: mineral.shortfall, mineralShortfall: mineral.shortfall, reservePolicyRevision: policy.revision,
      factoryShortfall: Math.max(0, mineral.bases.reduce((sum, base) => sum + Math.max(0, base.working - base.ready), 0) -
        (mineral.orePotential || 0) - (mineral.promised || 0) - (mineral.inbound || 0)),
      measuredSupplyBehindUse: Boolean(mineral.sampleOnlineMs > 0 && mineral.burnPerDay > mineral.refinedPerDay),
    })));
}
module.exports = { fromPolicy };
