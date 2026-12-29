"use strict";

// What an NPC fits, for its loot: the families of the weapons it uses and the
// layer it tanks on, read from its hull. Retail NPCs carry no
// fitted modules; their weapons are hull effects, and the client draws their guns
// from two hull attributes (entityShip.py, turretSet.py), which this reads too:
//
//   gfxTurretID          a turret module type: its group gives the turret family.
//                        Read only when the hull's turret effect does damage.
//   entityMissileTypeID  a missile charge: the hull fires missiles.
//
// Only the family is read; the turret's size and meta level are graphic choices.
// The loot keeps the hull's size band and grade.

const path = require("path");

const {
  getTypeAttributeValue,
  typeHasEffectName,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const { getItemType } = require("./npcClassification");

// Turret module group -> weapon family.
const TURRET_FAMILY_BY_GROUP_NAME = Object.freeze({
  "energy weapon": "energy",
  "hybrid weapon": "hybrid",
  "projectile weapon": "projectile",
  "precursor weapon": "precursor",
  "vorton projector": "vorton",
});

// The mining module groups: the one list loot reads (npcItemSizeBand.js,
// npcLoot.js). A gfxTurretID of one marks a miner. Mining NPCs do no damage, so
// this is read whatever the turret's damage.
const MINING_MODULE_GROUP_NAMES = new Set([
  "mining laser",
  "citizen mining laser",
  "frequency mining laser",
  "strip miner",
]);

const TURRET_EFFECT_NAMES = Object.freeze(["targetAttack", "targetDisintegratorAttack"]);
const DAMAGE_ATTRIBUTE_NAMES = Object.freeze(["emDamage", "thermalDamage", "kineticDamage", "explosiveDamage"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function lower(value) {
  return String(value || "").trim().toLowerCase();
}

function attribute(typeID, name) {
  return Number(getTypeAttributeValue(typeID, name)) || 0;
}

function turretDoesDamage(hullTypeID) {
  if (!TURRET_EFFECT_NAMES.some((effectName) => typeHasEffectName(hullTypeID, effectName))) {
    return false;
  }
  const damage = DAMAGE_ATTRIBUTE_NAMES
    .reduce((sum, name) => sum + Math.max(0, attribute(hullTypeID, name)), 0);
  const multiplier = getTypeAttributeValue(hullTypeID, "damageMultiplier");
  return damage > 0 && (multiplier === null || Number(multiplier) > 0);
}

function firesMissiles(hullTypeID) {
  return typeHasEffectName(hullTypeID, "missileLaunchingForEntity") &&
    Boolean(getItemType(toPositiveInt(getTypeAttributeValue(hullTypeID, "entityMissileTypeID"), 0)));
}

// hullTypeID -> { weaponFamilies, tank }.
//   weaponFamilies    sorted, frozen: energy | hybrid | projectile | precursor |
//                     vorton | missile | mining; a damaging turret whose
//                     gfxTurretID names no turret family adds none
function resolveHullWeapons(hullTypeID) {
  const families = new Set();
  const typeID = toPositiveInt(hullTypeID, 0);
  if (typeID > 0) {
    const turretType = getItemType(toPositiveInt(getTypeAttributeValue(typeID, "gfxTurretID"), 0));
    const turretGroup = lower(turretType && turretType.groupName);
    if (MINING_MODULE_GROUP_NAMES.has(turretGroup)) {
      families.add("mining");
    } else if (turretDoesDamage(typeID) && TURRET_FAMILY_BY_GROUP_NAME[turretGroup]) {
      families.add(TURRET_FAMILY_BY_GROUP_NAME[turretGroup]);
    }
    if (firesMissiles(typeID)) {
      families.add("missile");
    }
  }
  return {
    weaponFamilies: Object.freeze([...families].sort()),
    tank: resolveHullTank(typeID),
  };
}

const hullWeaponsByTypeID = new Map();

function getHullWeapons(hullTypeID) {
  const typeID = toPositiveInt(hullTypeID, 0);
  if (!hullWeaponsByTypeID.has(typeID)) {
    hullWeaponsByTypeID.set(typeID, resolveHullWeapons(typeID));
  }
  return hullWeaponsByTypeID.get(typeID);
}

// --- Tank ----------------------------------------------------------------------
//
// The layer an NPC tanks on (a design decision): its hull's local-repair effect
// first; with none, or with both, the layer of more effective HP (HP over the
// layer's mean resonance). null when neither layer has HP or both have the same.

const SHIELD_REPAIR_EFFECT_NAMES = Object.freeze([
  "entityShieldBoosting",
  "entityShieldBoostingSmall",
  "entityShieldBoostingMedium",
  "entityShieldBoostingLarge",
  "shieldBoostingForEntities",
  "npcBehaviorShieldBooster",
]);
const ARMOR_REPAIR_EFFECT_NAMES = Object.freeze([
  "entityArmorRepairing",
  "entityArmorRepairingSmall",
  "entityArmorRepairingMedium",
  "entityArmorRepairingLarge",
  "armorRepairForEntities",
  "npcBehaviorArmorRepairer",
]);
const RESONANCE_DAMAGE_TYPES = Object.freeze(["Em", "Explosive", "Kinetic", "Thermal"]);

function effectiveHp(typeID, layer, hpAttributeName) {
  const hp = Math.max(0, attribute(typeID, hpAttributeName));
  const resonances = RESONANCE_DAMAGE_TYPES.map((damageType) => {
    const value = getTypeAttributeValue(typeID, `${layer}${damageType}DamageResonance`);
    return value === null ? 1 : Math.max(0, Number(value));
  });
  const meanResonance = resonances.reduce((sum, value) => sum + value, 0) / resonances.length;
  return meanResonance > 0 ? hp / meanResonance : hp > 0 ? Infinity : 0;
}

function resolveHullTank(hullTypeID) {
  const typeID = toPositiveInt(hullTypeID, 0);
  if (typeID <= 0) {
    return null;
  }
  const shieldRepair = SHIELD_REPAIR_EFFECT_NAMES.some((name) => typeHasEffectName(typeID, name));
  const armorRepair = ARMOR_REPAIR_EFFECT_NAMES.some((name) => typeHasEffectName(typeID, name));
  if (shieldRepair !== armorRepair) {
    return shieldRepair ? "shield" : "armor";
  }
  const shield = effectiveHp(typeID, "shield", "shieldCapacity");
  const armor = effectiveHp(typeID, "armor", "armorHP");
  return shield > armor ? "shield" : armor > shield ? "armor" : null;
}

// --- Items ---------------------------------------------------------------------
//
// The weapon family of a module or charge a loot pool can hold, or null for an
// item of no family (tank, e-war, smartbombs, bombs, scripts, drones, ...).

const ITEM_FAMILY_BY_GROUP_NAME = Object.freeze({
  // modules
  ...TURRET_FAMILY_BY_GROUP_NAME,
  ...Object.fromEntries([...MINING_MODULE_GROUP_NAMES].map((groupName) => [groupName, "mining"])),
  // charges
  "frequency crystal": "energy",
  "advanced beam laser crystal": "energy",
  "advanced pulse laser crystal": "energy",
  "hybrid charge": "hybrid",
  "advanced railgun charge": "hybrid",
  "advanced blaster charge": "hybrid",
  "projectile ammo": "projectile",
  "advanced autocannon ammo": "projectile",
  "advanced artillery ammo": "projectile",
  "exotic plasma charge": "precursor",
  "advanced exotic plasma charge": "precursor",
  "condenser pack": "vorton",
  "advanced condenser pack": "vorton",
  "mining crystal": "mining",
  "mercoxit mining crystal": "mining",
});

const MODULE_CATEGORY_ID = 7;
const CHARGE_CATEGORY_ID = 8;

function itemWeaponFamily(itemType) {
  const categoryID = toPositiveInt(itemType && itemType.categoryID, 0);
  if (categoryID !== MODULE_CATEGORY_ID && categoryID !== CHARGE_CATEGORY_ID) {
    return null;
  }
  const groupName = lower(itemType.groupName);
  if (ITEM_FAMILY_BY_GROUP_NAME[groupName]) {
    return ITEM_FAMILY_BY_GROUP_NAME[groupName];
  }
  if (categoryID === MODULE_CATEGORY_ID) {
    return groupName.startsWith("missile launcher ") ? "missile" : null;
  }
  return /\b(?:missile|missiles|rocket|torpedo)\b/.test(groupName) && !groupName.includes("script")
    ? "missile"
    : null;
}

// The tank layer of a local tank module, or null. Only modules that repair or
// raise one layer's HP or resists count; shield rechargers, power relays, flux
// coils, rigs and remote repairers do not.
const TANK_LAYER_BY_GROUP_NAME = Object.freeze({
  "shield booster": "shield",
  "ancillary shield booster": "shield",
  "shield boost amplifier": "shield",
  "shield extender": "shield",
  "shield hardener": "shield",
  "flex shield hardener": "shield",
  "shield resistance amplifier": "shield",
  "armor repair unit": "armor",
  "ancillary armor repairer": "armor",
  "armor plate": "armor",
  "armor hardener": "armor",
  "flex armor hardener": "armor",
  "armor resistance shift hardener": "armor",
  "armor coating": "armor",
  "energized armor membrane": "armor",
});

function itemTankLayer(itemType) {
  return toPositiveInt(itemType && itemType.categoryID, 0) === MODULE_CATEGORY_ID
    ? TANK_LAYER_BY_GROUP_NAME[lower(itemType.groupName)] || null
    : null;
}

// Whether the NPC may drop this tank module: a shield tanker no armor tank, an
// armor tanker no shield tank; an NPC of no known tank, any.
function npcMayDropForTank(identity, itemType) {
  const layer = itemTankLayer(itemType);
  return !layer || !(identity && identity.tank) || layer === identity.tank;
}

// Whether the NPC may drop this item for its weapons: a weapon or charge drops
// only from an NPC that uses its family. The identity must name an NPC.
function npcMayDropForWeapons(identity, itemType) {
  const family = itemWeaponFamily(itemType);
  return !family || identity.weaponFamilies.includes(family);
}

module.exports = {
  MINING_MODULE_GROUP_NAMES,
  getHullWeapons,
  itemWeaponFamily,
  npcMayDropForTank,
  npcMayDropForWeapons,
};
