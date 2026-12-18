"use strict";

const EMPIRE = id => Number(id) >= 500001 && Number(id) <= 500004;

function orderUnits(policy, factionID, mineralTypeID, ore, portion, shortfall, factoryShortfall = 0) {
  const faction = policy?.factions?.find(row => row.factionID === Number(factionID));
  const mineral = faction?.minerals?.find(row => row.typeID === Number(mineralTypeID));
  const capacity = Math.max(0, ...(faction?.miners || []).map(row => Number(row.capacityM3) || 0));
  const measured = EMPIRE(factionID) && Number(mineralTypeID) >= 37 && capacity > 0;
  const perPortion = portion.perPortion.get(Number(mineralTypeID)) || 0;
  if (!(perPortion > 0)) return 0;
  const daily = Number(mineral?.burnPerDay) || 0;
  const wanted = measured && daily > 0
    ? Math.min(shortfall, Math.max(2 * daily, factoryShortfall)) : shortfall;
  return Math.min(Math.ceil(wanted / perPortion) * portion.portionSize,
    maxOrderUnits(policy, factionID, mineralTypeID, ore, portion));
}

function maxOrderUnits(policy, factionID, mineralTypeID, ore, portion) {
  const faction = policy?.factions?.find(row => row.factionID === Number(factionID));
  const capacity = Math.max(0, ...(faction?.miners || []).map(row => Number(row.capacityM3) || 0));
  const capM3 = EMPIRE(factionID) && Number(mineralTypeID) >= 37 && capacity > 0 ? 3 * capacity : 6000;
  return Math.max(1, Math.floor(capM3 / Math.max(0.01, Number(ore.volume) || 0.01) / portion.portionSize)) * portion.portionSize;
}

// Current stock-input/replacement shortfalls are already bounded by their
// planners. Build one faction/mineral index, then price each emitted ore vector
// once. No population, balances, receipts or history are read here.
function factoryFirst(shortages, blocked, d) {
  const byFaction = new Map();
  for (const row of blocked) {
    const station = d.station(row.stationID), factionID = d.employer(station?.corporationID)?.factionID || station?.factionID;
    if (!factionID) continue;
    if (!byFaction.has(factionID)) byFaction.set(factionID, new Map());
    const minerals = byFaction.get(factionID), previous = minerals.get(row.mineralTypeID);
    minerals.set(row.mineralTypeID, { quantity: Math.max(previous?.quantity || 0, row.shortfall),
      since: Math.min(previous?.since ?? Infinity, row.blockedSinceMs) });
  }
  return shortages.map(row => {
    const blocked = byFaction.get(row.factionID);
    if (!blocked || row.resourceFamily !== "ore") return row;
    const portion = d.portion(row.oreTypeID, row.stationID);
    if (!portion) return row;
    let factoryOreUnits = 0, factoryShortfall = 0, blockedSinceMs = Infinity;
    for (const [typeID, amount] of portion.perPortion) {
      const need = blocked.get(typeID);
      if (!need || !(amount > 0)) continue;
      factoryOreUnits = Math.max(factoryOreUnits, Math.ceil(need.quantity / amount) * portion.portionSize);
      factoryShortfall = Math.max(factoryShortfall, need.quantity);
      blockedSinceMs = Math.min(blockedSinceMs, need.since);
    }
    return factoryOreUnits > 0 ? { ...row, factoryShortfall, factoryOreUnits, blockedSinceMs } : row;
  });
}

function orderKey(demands, corporationID, oreTypeID, allowSecond) {
  const first = `${corporationID}:${oreTypeID}`;
  return demands[first]?.status === "open" && allowSecond ? first + ":factory-2" : first;
}
function openOrderUnits(demands, corporationID, oreTypeID) {
  const key = `${corporationID}:${oreTypeID}`;
  return [demands[key], demands[key + ":factory-2"]]
    .reduce((sum, row) => sum + (row?.status === "open" ? Number(row.requestedUnits) || 0 : 0), 0);
}
module.exports = { orderUnits, maxOrderUnits, factoryFirst, orderKey, openOrderUnits, EMPIRE };
