"use strict";

// Wires the _secondary pirateIceDemand factory to the economy pulse port. All engine
// reads live here so the secondary module keeps explicit dependencies only.
const path = require("node:path");
const { createPirateIceDemand } = require("../../../_secondary/pirateIceDemand");

// Raw ice that exists in some authored known-space ice field, overall and per region
// (the discovery and route planner then decide which field a wing can actually use).
let authorityIndex = null;
function iceAuthorityIndex() {
  if (!authorityIndex) {
    authorityIndex = { all: new Set(), byRegion: new Map(), bySystem: new Map() };
    for (const row of require(path.join(__dirname, "../../../services/mining/iceSystemAuthority")).listIceSystemAuthorityRows()) {
      if (!authorityIndex.byRegion.has(row.regionID)) authorityIndex.byRegion.set(row.regionID, new Set());
      authorityIndex.bySystem.set(Number(row.solarSystemID), row.iceTypeIDs || []);
      for (const typeID of row.iceTypeIDs || []) { authorityIndex.all.add(typeID); authorityIndex.byRegion.get(row.regionID).add(typeID); }
    }
  }
  return authorityIndex;
}
function presentRawIce(catalog, systemID) {
  const authorityIndex = iceAuthorityIndex();
  const regionID = require(path.join(__dirname, "../../worldData")).getSolarSystemByID(systemID)?.regionID;
  const raw = catalog.TRADE_GOODS.filter(good => good.category === catalog.CATEGORY.RAW_ICE);
  const home = authorityIndex.byRegion.get(regionID);
  return { home: raw.filter(good => home?.has(good.typeID)), all: raw.filter(good => authorityIndex.all.has(good.typeID)) };
}

function rawIceTypesForSystems(systemIDs) {
  const index = iceAuthorityIndex(), ids = new Set();
  for (const systemID of systemIDs) for (const id of index.bySystem.get(Number(systemID)) || []) ids.add(id);
  return [...ids];
}

function rawIceTypesForRequiredSupply(factionID) {
  const world = require("../../worldData");
  const access = require("./livingTerritorialPopulation").requiredIceRoutes(world);
  // One advertised-system pass per faction per policy capture, not per wing or
  // fleet/field pair. Discovery still proves the route and finite live stock.
  const systems = [...iceAuthorityIndex().bySystem.keys()].filter(id => access.canMine(factionID, id));
  return rawIceTypesForSystems(systems);
}

function forPort(port) {
  const catalog = port.catalog || require("./livingEconomyCatalog");
  return createPirateIceDemand({
    station: catalog.getStation,
    employer: require("./factionProductionOwners").getEmployer,
    isIceProduct: typeID => catalog.getGood(typeID)?.category === catalog.CATEGORY.ICE_PRODUCT,
    iceProducts: () => catalog.TRADE_GOODS.filter(good => good.category === catalog.CATEGORY.ICE_PRODUCT).map(good => good.typeID),
    name: typeID => catalog.getGood(typeID)?.name,
    rawIce: systemID => presentRawIce(catalog, systemID),
    portion: (typeID, stationID) => port.reprocessingStage.describeOrePortion(port.getReprocessing(), typeID,
      port.getNpcRefineryEfficiency(stationID)),
  });
}

module.exports = { forPort, presentRawIce, rawIceTypesForSystems, rawIceTypesForRequiredSupply };
