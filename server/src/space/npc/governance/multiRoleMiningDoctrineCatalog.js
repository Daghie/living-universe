"use strict";

const { defineDoctrine } = require("./doctrineAuthoring");
const { mergePilotSkillLists } = require("./doctrineFallbacks");

// #252 owner, 3 October: tier selects hull and equipment grade. The three
// fits on a hull share their tank, rigs and drones, so a refit exchanges only
// mining equipment. These fits deliberately keep their name-authored modules.
const TIERS = Object.freeze(["entry", "competent", "experienced", "specialist"]);
const SUPPORT_IDS = ["jita_mining_support_porpoise_v2", "jita_mining_support_orca_v2"];
let catalog = null;

function build() {
  if (catalog) return catalog;
  const sets = {}, doctrines = [];
  // Saved Hulk profiles remain resolvable until those ships are lost. New
  // specialists and their replacements use a separately versioned Mackinaw.
  const rows = [...TIERS.map((tier, index) => ({ tier, index })),
    { tier: "specialist", index: 3, legacy: true }];
  let legacySpecialist = null;
  for (const { tier, index, legacy } of rows) {
    const entry = index === 0, advanced = index >= 2;
    const hull = legacy ? "Hulk" : ["Venture", "Retriever", "Skiff", "Mackinaw"][index];
    const revision = tier === "specialist" && !legacy ? 2 : 1;
    const tank = entry ? ["1MN Afterburner I", "Small Shield Extender I",
      "Multispectrum Shield Hardener I", "Small Core Defense Field Extender I x2"]
      : advanced ? ["Medium Shield Extender II x2", "Multispectrum Shield Hardener I",
        "Damage Control II", "Medium Core Defense Field Extender I x2"]
        : ["Medium Shield Extender I x2", "Damage Control I", "Medium Core Defense Field Extender I x2"];
    const drones = entry ? ["Hobgoblin I x1", "Mining Drone I x1"]
      : advanced ? ["Hobgoblin II x5", "Mining Drone II x5"] : ["Hobgoblin I x5", "Mining Drone I x5"];
    const equipment = {
      // Order 23 / item 34 (b30.4): one deep-core strip miner on every barge/exhumer, so the
      // three upper tiers can mine Mercoxit and the Venture cannot.
      ore: entry ? ["Miner I x2", "Mining Laser Upgrade I"]
        : advanced ? ["Modulated Deep Core Strip Miner II", "Modulated Strip Miner II", "Mining Laser Upgrade II"]
          : ["Modulated Deep Core Strip Miner II", "Strip Miner I", "Mining Laser Upgrade I"],
      ice: entry ? null : advanced ? ["Ice Harvester II x2", "Ice Harvester Upgrade II"]
        : ["Ice Harvester I x2", "Ice Harvester Upgrade I"],
      gas: entry ? ["Gas Cloud Scoop I x2"] : advanced ? ["Gas Cloud Harvester II x2"] : ["Gas Cloud Harvester I x2"],
    };
    const fits = {};
    for (const [resourceFamily, modules] of Object.entries(equipment)) {
      if (!modules) continue;
      fits[resourceFamily] = defineDoctrine({
        doctrineID: `lu_miner_${tier}_${resourceFamily}_v${revision}`, doctrineRevision: revision,
        role: "miner", skillTier: tier, equipmentBand: advanced ? "elite" : "veteran",
        hull, modules: [...tank, ...modules], drones,
        // Entry pilots train all three trades too, though a Venture cannot
        // mount ice harvesters. Skills never override hull fitting restrictions.
        pilotSkills: { extra: { "Ice Harvesting": 1, "Gas Cloud Harvesting": 1 } },
        miningProfile: { resourceFamily, operatingBand: entry ? "entry" : "barge" },
      });
    }
    const skills = Object.values(fits).reduce((all, fit) => mergePilotSkillLists(all, fit.pilotSkills), []);
    for (const [family, fit] of Object.entries(fits)) fits[family] = { ...fit, pilotSkills: skills };
    if (legacy) legacySpecialist = fits;
    else sets[tier] = fits;
    doctrines.push(...Object.values(fits));
  }
  // Mining Laser Optimization charges affect ore and ice cycles. The support
  // hull stays the same and follows the wing's task, including the gas foundation.
  const { getTrafficDoctrines } = require("./trafficDoctrineCatalog");
  const supports = {};
  for (const id of SUPPORT_IDS) {
    const original = getTrafficDoctrines().find(fit => fit.doctrineID === id);
    if (!original) continue;
    const set = { ore: original };
    for (const resourceFamily of ["ice", "gas"]) {
      set[resourceFamily] = { ...original, doctrineID: `lu_${id}_${resourceFamily}_v1`,
        miningSupportProfile: { ...original.miningSupportProfile, resourceFamily } };
      doctrines.push(set[resourceFamily]);
    }
    supports[id] = set;
  }
  catalog = { sets, supports, doctrines, legacySpecialist };
  return catalog;
}

function getMiningFits(tier, existingActor) {
  if (!TIERS.includes(tier)) return null;
  const current = build();
  if (Number(existingActor?.shipTypeID) === current.legacySpecialist.ore.shipTypeID) {
    return current.legacySpecialist;
  }
  return current.sets[tier];
}
function retainedMiningHullTypeIDs() { return [build().legacySpecialist.ore.shipTypeID]; }
function getMiningSupportFits(doctrineID) {
  if (!SUPPORT_IDS.some(id => [id, `lu_${id}_ice_v1`, `lu_${id}_gas_v1`].includes(doctrineID))) return null;
  return Object.values(build().supports).find(set => Object.values(set).some(fit => fit.doctrineID === doctrineID)) || null;
}
function getMultiRoleMiningDoctrines() { return build().doctrines; }
function getMultiRoleMiningDoctrine(id) { return build().doctrines.find(fit => fit.doctrineID === id) || null; }

module.exports = { TIERS, getMiningFits, retainedMiningHullTypeIDs, getMiningSupportFits,
  getMultiRoleMiningDoctrines, getMultiRoleMiningDoctrine };
