"use strict";
const engine = require("../modApi");
const { mayMineOre } = require("./rareOreStockTargets");
const sizing = require("./miningSupplySizing");

// Runs only at policy capture. An entire ore vector covers the gaps together;
// a million-unit faction floor is split into cargo-sized missions, not one
// impossible mission. Existing requests are promises, regardless of claimant.
function planMining(policy, state, d) {
  const resourcePolicy = engine.lowsecResourcePolicy;
  const requests = new Map();
  for (const row of Object.values(state.miningDemands || {})) {
    if (row.status !== "open") continue;
    const key = `${row.factionID}:${row.oreTypeID}`;
    requests.set(key, (requests.get(key) || 0) + row.requestedUnits);
  }
  const shortages = [], blockers = [];
  for (const faction of policy.factions) {
    const miner = faction.miners.find(row => faction.bases.some(base => base.stationID === row.stationID)) || faction.miners[0];
    if (!miner) { blockers.push({ factionID: faction.factionID, reason: "NO_REGISTERED_MINERS" }); continue; }
    const station = d.station(miner.stationID);
    if (!station) { blockers.push({ factionID: faction.factionID, corporationID: miner.corporationID, reason: "MINER_HOME_STATION_UNAVAILABLE" }); continue; }
    const needs = [...faction.minerals, ...(faction.materials || [])];
    const gaps = new Map(needs.map(row => [row.typeID, row.shortfall]));
    const ores = d.ores.filter(ore => (resourcePolicy.isSpawnableOre(ore.typeID) || resourcePolicy.MOON_TYPE_IDS.includes(ore.typeID)) && mayMineOre(resourcePolicy, faction.factionID, ore.typeID))
      .map(ore => ({ ore, portion: d.portion(ore.typeID, miner.stationID) })).filter(row => row.portion);
    for (const { ore, portion } of ores) {
      const portions = Math.floor((requests.get(`${faction.factionID}:${ore.typeID}`) || 0) / portion.portionSize);
      for (const [typeID, amount] of portion.perPortion) gaps.set(typeID, Math.max(0, (gaps.get(typeID) || 0) - Math.floor(amount * portions)));
    }
    for (const mineral of needs) {
      const gap = gaps.get(mineral.typeID) || 0;
      if (!gap) continue;
      const choices = ores.filter(row => row.portion.perPortion.get(mineral.typeID) > 0)
        .sort((a, b) => a.ore.priceAnchor * a.portion.portionSize / a.portion.perPortion.get(mineral.typeID) -
          b.ore.priceAnchor * b.portion.portionSize / b.portion.perPortion.get(mineral.typeID) || a.ore.typeID - b.ore.typeID);
      // b23: an ore whose order is cooling down after failures yields to the
      // next-cheapest legal ore; when every ore is cooling down, wait.
      const choice = d.inOreBackoff ? choices.find(row => !d.inOreBackoff(miner.corporationID, row.ore.typeID)) : choices[0];
      if (!choice && choices.length) continue;
      if (!choice) {
        if (faction.minerals.includes(mineral)) blockers.push({ factionID: faction.factionID, mineralTypeID: mineral.typeID, reason: "NO_LEGAL_MINERAL_ORE" });
        continue;
      }
      const { ore, portion } = choice;
      const units = sizing.orderUnits(policy, faction.factionID, mineral.typeID, ore, portion, gap);
      const previous = shortages.find(row => row.factionID === faction.factionID && row.oreTypeID === ore.typeID);
      const additional = previous ? Math.max(0, Math.min(units,
        sizing.maxOrderUnits(policy, faction.factionID, mineral.typeID, ore, portion) - previous.shortage)) : units;
      if (previous) previous.shortage += additional;
      else shortages.push({ factionID: faction.factionID, corporationID: miner.corporationID, stationID: miner.stationID,
        systemID: station.systemID, beneficiaryCorporationID: faction.bases.find(base => !base.reserveOnly)?.corporationID,
        resourceFamily: "ore", oreTypeID: ore.typeID, oreTypeName: ore.name,
        mineralTypeID: mineral.typeID, mineralTypeName: mineral.name, mineralShortfall: gap,
        shortage: units, reservePolicyRevision: policy.revision });
      for (const [typeID, amount] of portion.perPortion) gaps.set(typeID, Math.max(0, (gaps.get(typeID) || 0) - Math.floor(amount * additional / portion.portionSize)));
    }
  }
  return { shortages, blockers };
}

function minerForStation(policy, station) {
  const faction = policy?.factions.find(row => row.factionID === station.factionID);
  return faction?.miners.find(row => row.corporationID === station.corporationID) || faction?.miners[0] || null;
}
module.exports = { planMining, minerForStation };
