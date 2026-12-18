"use strict";

const { buildWorkingNeeds, keyOf } = require("./workingMineralStock");
const mineralIDs = new Set(require("./mineralReserveConfig").MINERALS.map(mineral => mineral.typeID));

// Use cached policy addresses and the current input plan. The existing rotating
// shard still bounds emitted rows; every faction's working gaps gate its top-ups.
function addReserveInputs(plan, policy, d) {
  const working = buildWorkingNeeds(policy, { ...d, factoryBatches: d.factoryBatches || plan.factoryBatches });
  const bases = policy.factions.flatMap(faction => faction.bases.map(base => ({ ...base, factionID: faction.factionID })));
  const start = Math.floor(d.nowMs / 60_000) % Math.max(1, bases.length);
  const selected = bases.slice(start).concat(bases.slice(0, start)).slice(0, 16);
  for (const base of selected) {
    for (const [id, quantity] of Object.entries(base.quantities)) {
      const typeID = Number(id), need = working.byAddress.get(keyOf(base.factionID, base.stationID, typeID));
      const held = need?.available ?? d.available(base.factionID, typeID, base.stationID);
      const inbound = need?.inbound || 0;
      const buffer = base.working[typeID] || 0;
      const workingShortage = Math.min(buffer, need?.shortfall || 0);
      const stockpileShortage = working.uncoveredFactions.has(base.factionID) ? 0
        : Math.max(0, quantity + (need?.bills || 0) - held - inbound);
      const shortage = workingShortage || stockpileShortage;
      if (!shortage) continue;
      const purpose = workingShortage ? "working" : "stockpile";
      plan.rows.push({ demandID: `mineral-reserve:${base.stationID}:${typeID}`, corporationID: base.corporationID,
        stationID: base.stationID, systemID: base.systemID, typeID, remainingQuantity: workingShortage ? buffer : quantity,
        reservePurpose: purpose, inboundQuantity: inbound,
        missingQuantity: shortage, demandKind: "production_input", demandClass: "reserve",
        supplyStatus: "blocked_inputs", blockingReason: workingShortage ? "MINERAL_WORKING_BELOW_TARGET" : "MINERAL_RESERVE_BELOW_TARGET", demandCreatedAtMs: d.nowMs });
      if (!mineralIDs.has(typeID)) continue;
      const scope = `faction:${base.factionID}`;
      const field = workingShortage ? "workingShortfallsByScope" : "reserveShortfallsByScope";
      plan[field] ||= new Map();
      if (!plan[field].has(scope)) plan[field].set(scope, new Map());
      const gaps = plan[field].get(scope);
      gaps.set(typeID, (gaps.get(typeID) || 0) + shortage);
      gaps.stationShortfalls ||= new Map();
      if (!gaps.stationShortfalls.has(typeID)) gaps.stationShortfalls.set(typeID, new Map());
      gaps.stationShortfalls.get(typeID).set(base.stationID, shortage);
    }
  }
  return plan;
}
module.exports = { addReserveInputs };
