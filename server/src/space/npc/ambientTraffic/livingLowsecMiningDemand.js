"use strict";
const path = require("path");
const policy = require(path.join(__dirname, "../../../services/mining/lowsecResourcePolicy"));
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const oreTargets = require("../../../_secondary/rareOreStockTargets");
const TARGET_UNITS = 0;
const ORES = [...Object.values(policy.FAMILIES).flatMap(f => f.typeIDs)
  .filter(id => oreTargets.hasYieldTarget(policy, id) && oreTargets.mayMineOre(policy, 500001, id) && policy.isSpawnableOre(id)),
  ...policy.MOON_TYPE_IDS];

// Legacy ordinary rare-ore shelves retain their yield floors. Moon targets
// belong to the usage/actual-fit reserve policy, not 500 units of every grade.
// Explicit old raw requirements still add their exact quantities below.
function shortages(stations, stockMap, getStockRow, held = [], requirements = [], catalog = require("./livingEconomyCatalog")) {
  const selected = new Map();
  for (const station of stations || []) {
    const employer = employers.getEmployer(station.corporationID);
    if (employer?.specialty !== "mining") continue;
    if (!selected.has(employer.factionID)) selected.set(employer.factionID, station);
  }
  const targets = new Map();
  const recipes = require("./factionProductionRecipes");
  for (const demand of requirements) {
    const factionID=employers.getEmployer(demand.corporationID)?.factionID;
    const good=catalog.getGood(demand.typeID);
    if (!selected.has(factionID) || good?.factionRecipe?.kind!=="advanced") continue;
    const runs=Math.min(10,Math.ceil(Number(demand.remainingQuantity || demand.quantity || 0)/good.factionRecipe.output));
    for(const input of recipes.recipe(good,catalog).materials) {
      const key=`${factionID}:${input.typeID}`;
      targets.set(key,(targets.get(key)||0)+input.quantityPerRun*runs);
    }
  }
  const factionByStation = new Map([...selected].map(([factionID, station]) => [station.stationID, factionID]));
  const pendingByFaction = new Map();
  for (const row of held) {
    const factionID = employers.getEmployer(row.corporationID)?.factionID;
    const stationFaction = factionByStation.get(row.stationID);
    const key = `${factionID || stationFaction}:${row.typeID}`;
    pendingByFaction.set(key, (pendingByFaction.get(key) || 0) + Number(row.quantity || 0));
  }
  const result = [];
  for (const station of selected.values()) for (const oreTypeID of ORES) {
    const factionID = employers.getEmployer(station.corporationID).factionID;
    const factoryShortfall = targets.get(`${factionID}:${oreTypeID}`) || 0;
    const target = (policy.MOON_TYPE_IDS.includes(oreTypeID) ? TARGET_UNITS :
      catalog.getReserveTargetQuantity({ ...station, factionID }, catalog.getGood(oreTypeID))) + factoryShortfall;
    if (target <= 0) continue;
    const available = Number(getStockRow(stockMap, station.stationID, oreTypeID, station.corporationID)?.quantity) || 0;
    const pending = pendingByFaction.get(`${factionID}:${oreTypeID}`) || 0;
    const shortage = Math.max(0, target - available - pending);
    if (shortage) result.push({ corporationID: station.corporationID, stationID: station.stationID,
      systemID: station.systemID, factionID, resourceFamily: "ore", oreTypeID, shortage,
      factoryShortfall: Math.max(0, factoryShortfall - available - pending) });
  }
  return result;
}
module.exports = { TARGET_UNITS, ORES, shortages };
