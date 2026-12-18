"use strict";

// The engine side of exotic materials (#261/#262). The policy lives in
// _secondary/exoticMaterials as factories with explicit dependencies; this
// adapter is the one place that supplies them from the engine:
//   * names resolve against the installed reference data, once per process;
//   * the T2 invention index reads the installed blueprint definitions, once;
//   * faction employers and the registered faction goods come from this tree.
// Tests install a resolved catalog and index instead of reference data.

const path = require("path");
const exoticCatalog = require("../../../_secondary/exoticMaterials/exoticCatalog");
const invention = require("../../../_secondary/exoticMaterials/factionInvention");
const { createExoticIndustry } = require("../../../_secondary/exoticMaterials/exoticIndustry");
const exoticStage = require("../../../_secondary/exoticMaterials/exoticStage");
const owners = require("./factionProductionOwners");
const factionGoods = require("./factionProductionGoods.json");

let catalog = null;
let index = null;

function getCatalog() {
  if (!catalog) {
    const registry = require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry"));
    const authoring = require(path.join(__dirname, "../governance/doctrineAuthoring"));
    catalog = exoticCatalog.createExoticCatalog({
      resolveName: name => authoring.itemTypeIDByName(name, "exotic material catalog"),
      resolveType: typeID => registry.resolveItemByTypeID(typeID),
    });
  }
  return catalog;
}

function getIndex() {
  if (!index) {
    const database = require(path.join(__dirname, "../../../gameStore"));
    const result = database.read("industryBlueprints", "/");
    const definitions = result?.success && Array.isArray(result.data?.blueprintDefinitions)
      ? result.data.blueprintDefinitions : [];
    const datacores = new Set(getCatalog().datacores.map(row => row.typeID));
    index = invention.createInventionIndex({ definitions, isDatacore: typeID => datacores.has(Number(typeID)) });
  }
  return index;
}

const goods = exoticCatalog.createGoodLookup(getCatalog);
// b22 C3 3b: the pool the last exotic stage ran on; invention reads it to leave the datacore sale pile alone.
let salePool = null;
const industry = createExoticIndustry({ getCatalog, getIndex, getEmployer: owners.getEmployer, goods: factionGoods,
  unlistedPile: (factionID, stationID, typeID) => salePool
    ? require("../../../_secondary/exoticMaterials/datacoreSalePile").unlistedPile(salePool, factionID, typeID, stationID) : 0 });
const t1Access = require("../../../_secondary/exoticMaterials/t1AccessGrant").createT1AccessGrant({
  factionIDs: owners.EMPLOYERS.map(owner => owner.factionID),
  goods: factionGoods,
  recipeFor: good => getIndex().get(good.typeID),
  factionOf: corporationID => Number(owners.getEmployer(corporationID)?.factionID) || 0,
  mayBuild: (station, good) => require("./livingEconomyCatalog").getProducerCeiling(station, good) > 0,
  holdsOriginal: (_state, _factionID, recipe, bases) =>
    industry.factionHoldsT1Original(recipe.sourceProductTypeID) || bases.some(station =>
      require("./livingEconomyBlueprintHoldings").findOriginal(station.corporationID,
        recipe.sourceBlueprintTypeID, recipe.sourceProductTypeID)),
});

const manufacturerBuildRights = require("../../../_secondary/manufacturerTransport/policy").createBuildRights({
  resolveName: name => require("../governance/doctrineAuthoring").itemTypeIDByName(name, "Manufacturer build rights"),
  hasPermanentRight: (_factionID, typeID) => industry.factionHoldsT1Original(typeID),
});

// #275 (owner, 18 Oct 2026): the datacore lane supplies only the invention
// bills a faction's factories may start. Same gates as the Manufacturer
// collection planner (livingEconomyRuntime), plus a running attempt and the T1
// source right, which the lane alone asks. Engine modules load lazily.
const researchBills = require("../../../_secondary/exoticMaterials/researchBills").createResearchBills({
  goods: factionGoods, industry,
  schedulable: (row, group) => require("./livingEconomyIndustrialWorkforce").isSchedulablePilotRow(row, group),
  factionOf: corporationID => Number(owners.getEmployer(corporationID)?.factionID) || 0,
  activeJobs: state => require("./livingEconomyIndustry").listActiveJobs(state),
  producerCeiling: (station, good) => {
    const catalog = require("./livingEconomyCatalog");
    return catalog.getProducerCeiling({ ...catalog.getFactionIndustryStation(station),
      pilotProductionUsage: station.pilotProductionUsage }, good);
  },
  sourceDesign: (state, corporationID, recipe) => t1Access.permits(state, corporationID, recipe) ||
    industry.factionHoldsT1Original(recipe.sourceProductTypeID) ||
    Boolean(require("./livingEconomyBlueprintHoldings").findOriginal(corporationID,
      recipe.sourceBlueprintTypeID, recipe.sourceProductTypeID)),
});

// The pulse stage's entry point.
function runStage({ ledger, usage, nowMs, reportFailure, state, livingState }) {
  salePool = ledger.factionResources;
  return exoticStage.run({ ledger, usage, nowMs, reportFailure, catalog: getCatalog(), index: getIndex(),
    employers: owners.EMPLOYERS, goods: factionGoods, state, livingState, researchBills });
}

module.exports = {
  getCatalog, getIndex, getGood: goods.getGood, industry, t1Access, manufacturerBuildRights, runStage, getStatus: exoticStage.getStatus,
  researchBills,
  _testing: {
    install(value) { catalog = value.catalog; index = value.index; goods.clear(); },
    reset() { catalog = null; index = null; goods.clear(); },
  },
};
