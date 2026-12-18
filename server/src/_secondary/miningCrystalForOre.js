"use strict";

// Owner finding F2b (bundle 19, 3 Nov 2026): every crystal-fit LU miner carried only a Simple
// crystal, which in EVE (and here) mines Veldspar, Scordite, Pyroxeres and Plagioclase only, so a
// Hulk on a Bistot belt never ran a laser and mined nothing off grid. A miner now loads, for the
// ore it is about to mine, the crystal of its fit's grade ("Type A II" stays "Type A II") whose
// target type list holds that ore, or none -- what a player would do
// (internal-docs/reviewers/mining/SPEC-F2-crystal-matches-ore-20261103.md).
//
// The answer comes from the SDE: the crystal's specializationAsteroidTypeList, the same type-list
// authority the crystal check uses, and the module's charge groups. There is no hand ore table.
// The fitted crystal and its stock are untouched; only the loaded type is chosen here.

const CRYSTAL_LIST_ATTRIBUTE = "specializationAsteroidTypeList";
const GRADE_SUFFIX = /\bType [A-Z] I+$/;

function createMiningCrystalForOre(deps = {}) {
  const api = () => require("../modApi");
  const attribute = deps.attribute ||
    ((typeID, name) => api().liveFittingState.getTypeAttributeValue(typeID, name));
  const chargeFits = deps.chargeFits ||
    ((moduleTypeID, chargeTypeID) => api().liveFittingState.isChargeCompatibleWithModule(moduleTypeID, chargeTypeID));
  const matchesTypeList = deps.matchesTypeList ||
    ((typeID, listID) => api().typeListAuthority.matchesTypeList({ typeID }, listID));
  const listTypes = deps.listTypes || (() => api().itemTypeRegistry.listItemTypes());
  const typeName = deps.typeName || (typeID => api().itemTypeRegistry.resolveItemByTypeID(typeID)?.name || "");

  // Static data: one answer per type or pair for the process. A few dozen entries in practice.
  const lists = new Map(), crystalsByGrade = new Map(), loadable = new Map(), picks = new Map();

  function crystalListID(typeID) {
    const id = Number(typeID) || 0;
    if (!lists.has(id)) lists.set(id, id > 0 ? Number(attribute(id, CRYSTAL_LIST_ATTRIBUTE)) || 0 : 0);
    return lists.get(id);
  }
  function isCrystal(typeID) {
    return crystalListID(typeID) > 0;
  }
  function holdsOre(crystalTypeID, oreTypeID) {
    const listID = crystalListID(crystalTypeID);
    return listID > 0 && Number(oreTypeID) > 0 && matchesTypeList(Number(oreTypeID), listID) === true;
  }
  // Every published crystal of a grade, lowest typeID first.
  function crystalsOfGrade(grade) {
    if (!crystalsByGrade.has(grade)) {
      crystalsByGrade.set(grade, listTypes()
        .filter(row => row && row.published !== false && String(row.name || "").endsWith(` ${grade}`) &&
          !/Blueprint/.test(row.name) && isCrystal(row.typeID))
        .map(row => Number(row.typeID)).sort((a, b) => a - b));
    }
    return crystalsByGrade.get(grade);
  }
  function crystalsForModule(moduleTypeID, fitCrystalTypeID) {
    const key = `${moduleTypeID}:${fitCrystalTypeID}`;
    if (!loadable.has(key)) {
      const grade = String(typeName(fitCrystalTypeID)).match(GRADE_SUFFIX)?.[0];
      loadable.set(key, grade
        ? crystalsOfGrade(grade).filter(typeID => chargeFits(moduleTypeID, typeID) === true) : []);
    }
    return loadable.get(key);
  }

  // The crystal a module with this fit crystal loads to mine this ore: the fit's own when it can,
  // else the module's crystal of the same grade that can, else 0 (none: base strip-miner yield).
  // A charge that is not a crystal is the fit's business and is returned as it is.
  function crystalForOre(moduleTypeID, fitCrystalTypeID, oreTypeID) {
    const fit = Number(fitCrystalTypeID) || 0, ore = Number(oreTypeID) || 0;
    if (!isCrystal(fit)) return fit;
    const key = `${moduleTypeID}:${fit}:${ore}`;
    if (!picks.has(key)) {
      picks.set(key, holdsOre(fit, ore) ? fit
        : crystalsForModule(Number(moduleTypeID) || 0, fit).find(typeID => holdsOre(typeID, ore)) || 0);
    }
    return picks.get(key);
  }

  // A materialized miner's crystal modules, read once per entity from its fit (the stored charge,
  // never the loaded one). `fittedCharge(moduleItem)` answers the fit's charge for a module.
  function crystalModules(entity, moduleItems, fittedCharge) {
    if (!entity) return [];
    if (!Array.isArray(entity.npcCrystalModules)) {
      entity.npcCrystalModules = (moduleItems || []).map(moduleItem => ({
        moduleID: Number(moduleItem?.itemID) || 0, moduleTypeID: Number(moduleItem?.typeID) || 0,
        fitCrystalTypeID: Number(fittedCharge(moduleItem)?.typeID) || 0,
      })).filter(row => row.moduleID > 0 && isCrystal(row.fitCrystalTypeID));
    }
    return entity.npcCrystalModules;
  }
  // Load each crystal module for the ore of the rock the hull is about to mine. The loaded type is
  // kept on the entity (npcEquipment.getNpcLoadedChargeForModule reads it); a module back on its
  // fit's crystal carries no entry. Returns whether anything changed.
  function loadForOre(entity, modules, oreTypeID) {
    // No known ore: keep whatever is loaded rather than unload for nothing.
    if (!(Number(oreTypeID) > 0)) return false;
    let changed = false;
    for (const row of modules || []) {
      const pick = crystalForOre(row.moduleTypeID, row.fitCrystalTypeID, oreTypeID);
      const loaded = entity.npcLoadedCrystalByModuleID ||= {};
      const current = row.moduleID in loaded ? loaded[row.moduleID] : row.fitCrystalTypeID;
      if (current === pick) continue;
      if (pick === row.fitCrystalTypeID) delete loaded[row.moduleID];
      else loaded[row.moduleID] = pick;
      changed = true;
    }
    return changed;
  }

  return { crystalForOre, holdsOre, isCrystal, crystalListID, crystalModules, loadForOre };
}

let shared = null;
function getMiningCrystalForOre() {
  return (shared ||= createMiningCrystalForOre());
}

module.exports = {
  createMiningCrystalForOre,
  getMiningCrystalForOre,
  crystalForOre: (...args) => getMiningCrystalForOre().crystalForOre(...args),
  isCrystal: typeID => getMiningCrystalForOre().isCrystal(typeID),
  crystalModules: (...args) => getMiningCrystalForOre().crystalModules(...args),
  loadForOre: (...args) => getMiningCrystalForOre().loadForOre(...args),
};
