"use strict";

// Owner order 23 + item 34 (22 Nov 2026, b30.4): LU faction AI miners mine Mercoxit only with a
// deep-core module. Players, hired crews and player-corporation pilots are unchanged (item 26):
// only the faction paths call this (internal-docs/reviewers/deep-ores/DESIGN-b30.3-deep-ores-mercoxit-20261122.md,
// ADDENDUM b30.4 B5).
//
// The rule is EVE's own data, not a type list: a module (or mining drone) may mine a rock only if
// every skill the rock requires is among the skills needed to use the module (its required skills
// and their prerequisites). Mercoxit requires Deep Core Mining, which only the deep-core modules
// need; every other ore requires Mining, which every mining module and mining drone needs (a
// drone through Mining Drone Operation).

const GATE = "livingEconomy.deepCoreMercoxit";
// "Miner I", the most basic mining module: an ore it may mine, every mining module may mine.
const BASIC_MINER_TYPE_ID = 483;
const SKILL_ATTRIBUTES = Object.freeze([
  "requiredSkill1", "requiredSkill2", "requiredSkill3",
  "requiredSkill4", "requiredSkill5", "requiredSkill6",
]);

function createDeepCoreOreGate(deps = {}) {
  const api = () => require("../modApi");
  const attribute = deps.attribute ||
    ((typeID, name) => api().liveFittingState.getTypeAttributeValue(typeID, name));
  // Only asteroid ore is ever gated: ice and gas are other harvesters' business (R-c, b30.4).
  const isAsteroidOre = deps.isAsteroidOre || (typeID =>
    api().miningInventory.classifyMiningMaterialType(typeID)?.kind === "ore");
  const isEnabled = deps.isEnabled || (() => api().subsystemGates.isEnabled(GATE));

  // Static data: one answer per type and pair for the process (a few dozen entries in practice).
  const skillsByType = new Map(), closures = new Map(), pairs = new Map();
  function requiredSkills(typeID) {
    const id = Number(typeID) || 0;
    if (!skillsByType.has(id)) {
      skillsByType.set(id, id > 0
        ? SKILL_ATTRIBUTES.map(name => Number(attribute(id, name)) || 0).filter(skill => skill > 0)
        : []);
    }
    return skillsByType.get(id);
  }

  // Every skill needed to use a type: its required skills and theirs, transitively.
  function skillClosure(typeID) {
    const id = Number(typeID) || 0;
    if (!closures.has(id)) {
      const seen = new Set(), queue = [...requiredSkills(id)];
      while (queue.length > 0) {
        const skill = queue.shift();
        if (seen.has(skill)) continue;
        seen.add(skill);
        queue.push(...requiredSkills(skill));
      }
      closures.set(id, seen);
    }
    return closures.get(id);
  }

  // The rule itself, without the switch.
  function canMine(moduleTypeID, oreTypeID) {
    const key = `${Number(moduleTypeID) || 0}:${Number(oreTypeID) || 0}`;
    if (!pairs.has(key)) {
      const own = skillClosure(moduleTypeID);
      pairs.set(key, requiredSkills(oreTypeID).every(skill => own.has(skill)));
    }
    return pairs.get(key);
  }

  // Per-ore cache: only Mercoxit-like rocks (not minable by the basic Miner I) are ever gated.
  const gatedOres = new Map();
  function oreIsGated(oreTypeID) {
    const id = Number(oreTypeID) || 0;
    if (!gatedOres.has(id)) gatedOres.set(id, isAsteroidOre(id) && !canMine(BASIC_MINER_TYPE_ID, id));
    return gatedOres.get(id);
  }
  // A module the SDE does not know (id 0, or no skill data) is not judged: only a KNOWN module refuses (M1).
  const knownModule = typeID => requiredSkills(typeID).length > 0;

  // The faction answer: with the switch off every module mines every rock, as before b30.4.
  function mayMine(moduleTypeID, oreTypeID) {
    if (!isEnabled() || !oreIsGated(oreTypeID) || !knownModule(moduleTypeID)) return true;
    return canMine(moduleTypeID, oreTypeID);
  }

  // True for an ore only some mining modules may mine (Mercoxit), with the switch on. Lets a
  // caller skip reading a fit for every ordinary ore.
  function isGatedOre(oreTypeID) {
    return isEnabled() && oreIsGated(oreTypeID);
  }

  // A mining module or drone: one that may mine ordinary ore. Other fitted items (afterburners,
  // rigs, combat drones, the hull) are not judged by the gate.
  const ORDINARY_ORE_TYPE_ID = 1230; // Veldspar
  const miners = new Map();
  function isMiner(typeID) {
    const id = Number(typeID) || 0;
    if (!miners.has(id)) miners.set(id, knownModule(id) && canMine(id, ORDINARY_ORE_TYPE_ID));
    return miners.get(id);
  }

  // A hull may take a rock if at least one of its mining modules may mine it. Only its mining
  // modules count; a list with none is not judged (fails open, M1).
  function hullMayMine(moduleTypeIDs, oreTypeID) {
    if (!isEnabled() || !oreIsGated(oreTypeID)) return true;
    const mining = (Array.isArray(moduleTypeIDs) ? moduleTypeIDs : []).filter(isMiner);
    return mining.length === 0 || mining.some(typeID => canMine(typeID, oreTypeID));
  }

  return { canMine, mayMine, hullMayMine, isGatedOre, requiredSkills, skillClosure, isEnabled: () => isEnabled() };
}

let shared = null;
function getDeepCoreOreGate() {
  return (shared ||= createDeepCoreOreGate());
}

module.exports = {
  GATE,
  createDeepCoreOreGate,
  getDeepCoreOreGate,
};
