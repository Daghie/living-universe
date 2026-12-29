"use strict";

const {
  round6,
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");

const { hasItemOverrides: hasGmItemOverrides } = require("../../services/dogma/gmDogmaOverrides");
// LU add-on: hull map without a scene entity (off-grid drone miners).
const luWeaponDogma = require("../../_secondary/combatDogma/weaponDogmaAddOns");

const {
  getAttributeIDByNames,
  getDogmaAttributeDefaultValue,
  getEffectTypeRecord,
  getTypeEffectRecords,
  getEnabledPassiveModifierEffectRecords,
  cloneAttributeMap,
  typeHasEffectName,
  listFittedItems,
  listFittedItemsForLocation,
  getPassiveModifierSourceKind,
  itemAppliesPassiveStats,
  appendDirectModifierEntries,
  buildEffectiveItemAttributeMap,
  readEffectiveItemAttributes,
  isStructureDogmaHost,
  isChargeCompatibleWithModule,
  resolveDogmaSkillMapForHost,
  applyModifierGroups,
  buildSkillEffectiveAttributes,
  peekSkillEffectiveAttributes,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const {
  buildNpcEffectiveModuleItem,
} = require(path.join(__dirname, "../npc/npcCapabilityResolver"));
const { getModuleGraphFittedItems } = require("../modules/liveModuleAttributes");
const {
  getActiveImplantCharacterModifierEntries,
  getActiveImplantLocationModifierSources,
  getActiveImplantShipModifierEntries,
} = require(path.join(
  __dirname,
  "../../services/dogma/implants/activeImplantModifiers",
));

const ATTRIBUTE_CAPACITOR_NEED = getAttributeIDByNames("capacitorNeed") || 6;
const ATTRIBUTE_SPEED = getAttributeIDByNames("speed") || 51;
const ATTRIBUTE_MAX_VELOCITY = getAttributeIDByNames("maxVelocity") || 37;
const ATTRIBUTE_MAX_RANGE = getAttributeIDByNames("maxRange") || 54;
const ATTRIBUTE_FALLOFF = getAttributeIDByNames("falloff") || 158;
const ATTRIBUTE_TRACKING_SPEED = getAttributeIDByNames("trackingSpeed") || 160;
const ATTRIBUTE_CHARGE_SIZE = getAttributeIDByNames("chargeSize") || 128;
const ATTRIBUTE_OPTIMAL_SIG_RADIUS = getAttributeIDByNames("optimalSigRadius") || 620;
const DEFAULT_TURRET_OPTIMAL_SIG_RADIUS = toFiniteNumber(
  getDogmaAttributeDefaultValue(ATTRIBUTE_OPTIMAL_SIG_RADIUS),
  1000,
);
const ATTRIBUTE_DAMAGE_MULTIPLIER = getAttributeIDByNames("damageMultiplier") || 64;
const ATTRIBUTE_MISSILE_DAMAGE_MULTIPLIER =
  getAttributeIDByNames("missileDamageMultiplier") || 212;
const ATTRIBUTE_EM_DAMAGE = getAttributeIDByNames("emDamage") || 114;
const ATTRIBUTE_EXPLOSIVE_DAMAGE = getAttributeIDByNames("explosiveDamage") || 116;
const ATTRIBUTE_KINETIC_DAMAGE = getAttributeIDByNames("kineticDamage") || 117;
const ATTRIBUTE_THERMAL_DAMAGE = getAttributeIDByNames("thermalDamage") || 118;
const ATTRIBUTE_EXPLOSION_DELAY = getAttributeIDByNames("explosionDelay") || 281;
const ATTRIBUTE_AOE_VELOCITY = getAttributeIDByNames("aoeVelocity") || 653;
const ATTRIBUTE_AOE_CLOUD_SIZE = getAttributeIDByNames("aoeCloudSize") || 654;
const ATTRIBUTE_DOT_DURATION = getAttributeIDByNames("dotDuration");
const ATTRIBUTE_DOT_MAX_DAMAGE = getAttributeIDByNames("dotMaxDamagePerTick");
const ATTRIBUTE_DOT_HP_PERCENTAGE = getAttributeIDByNames("dotMaxHPPercentagePerTick");
const ATTRIBUTE_AOE_DAMAGE_REDUCTION_FACTOR =
  getAttributeIDByNames("aoeDamageReductionFactor") || 1353;
const ATTRIBUTE_AOE_DAMAGE_REDUCTION_SENSITIVITY =
  getAttributeIDByNames("aoeDamageReductionSensitivity") || 1354;
const ATTRIBUTE_VORTON_ARC_RANGE = getAttributeIDByNames("VortonArcRange") || 3036;
const ATTRIBUTE_VORTON_ARC_TARGETS = getAttributeIDByNames("VortonArcTargets") || 3037;

const ENERGY_TURRET_GROUP_ID = 53;
const PROJECTILE_TURRET_GROUP_ID = 55;
const HYBRID_TURRET_GROUP_ID = 74;
const PRECURSOR_WEAPON_GROUP_ID = 1986;
const VORTON_PROJECTOR_GROUP_ID = 4060;
const PROJECTILE_AMMO_GROUP_ID = 83;
const HYBRID_CHARGE_GROUP_ID = 85;
const FREQUENCY_CRYSTAL_GROUP_ID = 86;
const EXOTIC_PLASMA_GROUP_ID = 1987;
const ADVANCED_EXOTIC_PLASMA_GROUP_ID = 1989;
// Every vorton projector declares chargeGroup1 = 4062 (Condenser Pack). Only
// the T2 and Consortium types add chargeGroup2 = 4061 (Advanced Condenser
// Pack), so an "Ultra" pack is a T2/faction privilege - the T1, Compact and
// Scoped projectors cannot load one. Both groups map to the vorton family here
// because either one identifies the weapon; fitment is gated separately by
// isChargeCompatibleWithModule.
const CONDENSER_PACK_GROUP_ID = 4061;
const ADVANCED_CONDENSER_PACK_GROUP_ID = 4062;
const LIGHT_MISSILE_GROUP_ID = 384;
const HEAVY_MISSILE_GROUP_ID = 385;
const CRUISE_MISSILE_GROUP_ID = 386;
const ROCKET_GROUP_ID = 387;
const TORPEDO_GROUP_ID = 89;
const XL_TORPEDO_GROUP_ID = 476;
const XL_CRUISE_MISSILE_GROUP_ID = 1019;
const HEAVY_ASSAULT_MISSILE_GROUP_ID = 772;
const DEFENDER_MISSILE_GROUP_ID = 88;
const HEAVY_DEFENDER_MISSILE_GROUP_ID = 1158;
const CRUISE_MISSILE_LAUNCHER_GROUP_ID = 506;
const ROCKET_LAUNCHER_GROUP_ID = 507;
const TORPEDO_LAUNCHER_GROUP_ID = 508;
const LIGHT_MISSILE_LAUNCHER_GROUP_ID = 509;
const HEAVY_MISSILE_LAUNCHER_GROUP_ID = 510;
const DEFENDER_LAUNCHER_GROUP_ID = 512;
const XL_TORPEDO_LAUNCHER_GROUP_ID = 524;
const RAPID_LIGHT_MISSILE_LAUNCHER_GROUP_ID = 511;
const HEAVY_ASSAULT_MISSILE_LAUNCHER_GROUP_ID = 771;
const XL_CRUISE_MISSILE_LAUNCHER_GROUP_ID = 1674;
const RAPID_HEAVY_MISSILE_LAUNCHER_GROUP_ID = 1245;
const STRUCTURE_XL_MISSILE_LAUNCHER_GROUP_ID = 1327;
const STRUCTURE_GUIDED_BOMB_LAUNCHER_GROUP_ID = 1328;
const STRUCTURE_MULTIROLE_MISSILE_LAUNCHER_GROUP_ID = 1562;
const STRUCTURE_ANTI_CAPITAL_MISSILE_GROUP_ID = 1546;
const STRUCTURE_ANTI_SUBCAPITAL_MISSILE_GROUP_ID = 1547;
const STRUCTURE_GUIDED_BOMB_GROUP_ID = 1548;
const MISSILE_DEPLOYMENT_GUID = "effects.MissileDeployment";
const TORPEDO_DEPLOYMENT_GUID = "effects.TorpedoDeployment";
const VORTON_VISUAL_GUID_BY_CHARGE_SIZE = Object.freeze({
  1: "effects.UpwellChainWeaponSmall",
  2: "effects.UpwellChainWeaponMedium",
  3: "effects.UpwellChainWeaponLarge",
});
const ACTIVATABLE_EFFECT_CATEGORIES = new Set([1, 2, 3]);
const PASSIVE_SLOT_EFFECTS = new Set([
  "online",
  "onlineforstructures",
  "anchordropforstructures",
  "anchorliftforstructures",
  "hipower",
  "medpower",
  "lopower",
  "rigslot",
  "subsystem",
  "turretfitted",
  "launcherfitted",
]);
const WEAPON_FAMILY_BY_MODULE_GROUP_ID = Object.freeze({
  [ENERGY_TURRET_GROUP_ID]: "laserTurret",
  [PROJECTILE_TURRET_GROUP_ID]: "projectileTurret",
  [HYBRID_TURRET_GROUP_ID]: "hybridTurret",
  [PRECURSOR_WEAPON_GROUP_ID]: "precursorTurret",
  [VORTON_PROJECTOR_GROUP_ID]: "vortonProjector",
});
const WEAPON_FAMILY_BY_CHARGE_GROUP_ID = Object.freeze({
  [PROJECTILE_AMMO_GROUP_ID]: "projectileTurret",
  [HYBRID_CHARGE_GROUP_ID]: "hybridTurret",
  [FREQUENCY_CRYSTAL_GROUP_ID]: "laserTurret",
  [EXOTIC_PLASMA_GROUP_ID]: "precursorTurret",
  [ADVANCED_EXOTIC_PLASMA_GROUP_ID]: "precursorTurret",
  [CONDENSER_PACK_GROUP_ID]: "vortonProjector",
  [ADVANCED_CONDENSER_PACK_GROUP_ID]: "vortonProjector",
});
const STANDARD_MISSILE_CHARGE_GROUP_IDS = new Set([
  LIGHT_MISSILE_GROUP_ID,
  HEAVY_MISSILE_GROUP_ID,
  CRUISE_MISSILE_GROUP_ID,
  ROCKET_GROUP_ID,
  TORPEDO_GROUP_ID,
  XL_TORPEDO_GROUP_ID,
  XL_CRUISE_MISSILE_GROUP_ID,
  HEAVY_ASSAULT_MISSILE_GROUP_ID,
  STRUCTURE_ANTI_CAPITAL_MISSILE_GROUP_ID,
  STRUCTURE_ANTI_SUBCAPITAL_MISSILE_GROUP_ID,
  STRUCTURE_GUIDED_BOMB_GROUP_ID,
]);
const DEFENDER_MISSILE_CHARGE_GROUP_IDS = new Set([
  DEFENDER_MISSILE_GROUP_ID,
  HEAVY_DEFENDER_MISSILE_GROUP_ID,
]);
const STANDARD_MISSILE_LAUNCHER_GROUP_IDS = new Set([
  CRUISE_MISSILE_LAUNCHER_GROUP_ID,
  ROCKET_LAUNCHER_GROUP_ID,
  TORPEDO_LAUNCHER_GROUP_ID,
  LIGHT_MISSILE_LAUNCHER_GROUP_ID,
  HEAVY_MISSILE_LAUNCHER_GROUP_ID,
  XL_TORPEDO_LAUNCHER_GROUP_ID,
  RAPID_LIGHT_MISSILE_LAUNCHER_GROUP_ID,
  HEAVY_ASSAULT_MISSILE_LAUNCHER_GROUP_ID,
  XL_CRUISE_MISSILE_LAUNCHER_GROUP_ID,
  RAPID_HEAVY_MISSILE_LAUNCHER_GROUP_ID,
  STRUCTURE_XL_MISSILE_LAUNCHER_GROUP_ID,
  STRUCTURE_GUIDED_BOMB_LAUNCHER_GROUP_ID,
  STRUCTURE_MULTIROLE_MISSILE_LAUNCHER_GROUP_ID,
]);
const DEFENDER_MISSILE_LAUNCHER_GROUP_IDS = new Set([
  DEFENDER_LAUNCHER_GROUP_ID,
]);
const CHARACTER_DIRECT_MODIFIER_OPTIONS = Object.freeze({
  allowedDomains: new Set(["charID"]),
  allowedFuncs: new Set(["ItemModifier"]),
});
const DEFAULT_MISSILE_DAMAGE_REDUCTION_SENSITIVITY = 5.5;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function clamp(value, min, max) {
  return Math.min(Math.max(toFiniteNumber(value, min), min), max);
}

function getModuleChargeGroupIDs(itemOrTypeID) {
  const chargeGroupIDs = new Set();
  // The five values the full effective map would hold, read without copying
  // the module's whole attribute map per turret cycle.
  const values = readEffectiveItemAttributes(
    itemOrTypeID,
    [1, 2, 3, 4, 5].map((index) => getAttributeIDByNames(`chargeGroup${index}`)),
  );
  for (let index = 1; index <= 5; index += 1) {
    const chargeGroupID = toInt(values[index - 1], 0);
    if (chargeGroupID > 0) {
      chargeGroupIDs.add(chargeGroupID);
    }
  }
  return chargeGroupIDs;
}

function resolveWeaponActivationEffect(typeID) {
  for (const effectRecord of getTypeEffectRecords(typeID)) {
    if (
      !effectRecord ||
      !ACTIVATABLE_EFFECT_CATEGORIES.has(toInt(effectRecord.effectCategoryID, 0))
    ) {
      continue;
    }
    const normalizedName = String(effectRecord.name || "").trim().toLowerCase();
    if (PASSIVE_SLOT_EFFECTS.has(normalizedName)) {
      continue;
    }
    return effectRecord;
  }
  return null;
}

function normalizeEffectGUID(guid) {
  const normalizedGUID = String(guid || "").trim();
  return normalizedGUID && normalizedGUID.toLowerCase() !== "none"
    ? normalizedGUID
    : "";
}

function resolveWeaponSpecialFxGUID({
  family = null,
  moduleItem = null,
  chargeItem = null,
  activationEffect = null,
} = {}) {
  const explicitGUID = normalizeEffectGUID(activationEffect && activationEffect.guid);
  const resolvedFamily = family || resolveWeaponFamily(moduleItem, chargeItem);
  if (isVortonWeaponFamily(resolvedFamily)) {
    // ChainLightning's SDE GUID only changes the ship's attack pose. The client
    // effects registry binds these size-specific GUIDs to ChainWeaponEffect and
    // the chain turret stretch graphics; the class name itself is not a GUID.
    const chargeSize = toInt(
      buildEffectiveItemAttributeMap(moduleItem)[ATTRIBUTE_CHARGE_SIZE],
      0,
    );
    const visualGUID = VORTON_VISUAL_GUID_BY_CHARGE_SIZE[chargeSize];
    if (visualGUID) {
      const guids = explicitGUID
        ? explicitGUID.split(",").map((guid) => guid.trim()).filter(Boolean)
        : [];
      if (!guids.includes(visualGUID)) {
        guids.push(visualGUID);
      }
      return guids.join(",");
    }
  }
  if (explicitGUID) {
    return explicitGUID;
  }

  if (!isMissileWeaponFamily(resolvedFamily)) {
    return "";
  }

  const chargeGroupID = toInt(chargeItem && chargeItem.groupID, 0);
  const moduleGroupID = toInt(moduleItem && moduleItem.groupID, 0);
  if (
    chargeGroupID === TORPEDO_GROUP_ID ||
    chargeGroupID === XL_TORPEDO_GROUP_ID ||
    moduleGroupID === TORPEDO_LAUNCHER_GROUP_ID ||
    moduleGroupID === XL_TORPEDO_LAUNCHER_GROUP_ID
  ) {
    return TORPEDO_DEPLOYMENT_GUID;
  }

  return MISSILE_DEPLOYMENT_GUID;
}

function resolveWeaponChargeMode(family) {
  return family === "laserTurret" ? "crystal" : "stack";
}

function isTurretWeaponFamily(family) {
  return (
    family === "laserTurret" ||
    family === "hybridTurret" ||
    family === "projectileTurret" ||
    family === "precursorTurret"
  );
}

// A vorton projector is turretFitted and shares the turret cycle, but it carries
// no trackingSpeed and instead applies damage through aoeCloudSize/aoeVelocity
// like a missile, so it is deliberately not a turret family: resolveTurretShot
// would read tracking 0 as infinite angular error and miss every shot.
function isVortonWeaponFamily(family) {
  return family === "vortonProjector";
}

// Cycle membership is a different question from the damage model.  Everything
// driving the turret cycle - banking, reloads, grouped FX, repeat handling -
// applies to vortons too; only shot resolution differs.  Gate cycle machinery on
// this, and use isTurretWeaponFamily only where turret tracking math is meant.
function isTurretCycleWeaponFamily(family) {
  return isTurretWeaponFamily(family) || isVortonWeaponFamily(family);
}

function isMissileWeaponFamily(family) {
  return family === "missileLauncher" || family === "festivalLauncher" || isBreacherPodWeaponFamily(family);
}

function isBreacherPodWeaponFamily(family) { return family === "breacherPodLauncher"; }

function hasModuleDirectWeaponDamage(itemOrTypeID) {
  const attributeMap = buildEffectiveItemAttributeMap(itemOrTypeID);
  return (
    toFiniteNumber(attributeMap[ATTRIBUTE_EM_DAMAGE], 0) > 0 ||
    toFiniteNumber(attributeMap[ATTRIBUTE_THERMAL_DAMAGE], 0) > 0 ||
    toFiniteNumber(attributeMap[ATTRIBUTE_KINETIC_DAMAGE], 0) > 0 ||
    toFiniteNumber(attributeMap[ATTRIBUTE_EXPLOSIVE_DAMAGE], 0) > 0
  );
}

function isChargeOptionalTurretWeapon(moduleItem, chargeItem = null) {
  if (!moduleItem) {
    return false;
  }

  const family = resolveWeaponFamily(moduleItem, chargeItem);
  if (!isTurretWeaponFamily(family)) {
    return false;
  }

  if (moduleItem.npcSyntheticHullWeapon === true) {
    return true;
  }

  const effectiveModuleItem = buildNpcEffectiveModuleItem(moduleItem);
  const moduleTypeID = toInt(effectiveModuleItem && effectiveModuleItem.typeID, 0);
  if (moduleTypeID <= 0) {
    return false;
  }

  return (
    getModuleChargeGroupIDs(effectiveModuleItem).size <= 0 &&
    hasModuleDirectWeaponDamage(effectiveModuleItem)
  );
}

function collectCharacterModifierAttributes(
  skillMap,
  fittedItems,
  activeModuleContexts,
  options = {},
) {
  const characterAttributes = {
    [ATTRIBUTE_MISSILE_DAMAGE_MULTIPLIER]: 1,
  };
  const modifierEntries = [];
  const resolvedSkillMap = skillMap instanceof Map ? skillMap : new Map();
  const resolvedFittedItems = Array.isArray(fittedItems) ? fittedItems : [];
  const resolvedActiveModuleContexts = Array.isArray(activeModuleContexts)
    ? activeModuleContexts
    : [];
  const additionalDirectModifierEntries = Array.isArray(
    options.additionalDirectModifierEntries,
  )
    ? options.additionalDirectModifierEntries
    : [];

  for (const skillRecord of resolvedSkillMap.values()) {
    appendDirectModifierEntries(
      modifierEntries,
      peekSkillEffectiveAttributes(skillRecord),
      getTypeEffectRecords(skillRecord.typeID),
      "skill",
      CHARACTER_DIRECT_MODIFIER_OPTIONS,
    );
  }

  for (const fittedItem of resolvedFittedItems) {
    if (!itemAppliesPassiveStats(fittedItem)) {
      continue;
    }

    const passiveSourceEffects = getEnabledPassiveModifierEffectRecords(fittedItem);
    if (passiveSourceEffects.length <= 0) {
      continue;
    }

    appendDirectModifierEntries(
      modifierEntries,
      buildEffectiveItemAttributeMap(fittedItem),
      passiveSourceEffects,
      getPassiveModifierSourceKind(fittedItem),
      CHARACTER_DIRECT_MODIFIER_OPTIONS,
    );
  }

  for (const activeModuleContext of resolvedActiveModuleContexts) {
    const activeModuleItem = buildNpcEffectiveModuleItem(
      activeModuleContext && activeModuleContext.moduleItem,
    );
    const activeEffectRecord =
      (activeModuleContext && activeModuleContext.effectRecord) ||
      getEffectTypeRecord(activeModuleContext && activeModuleContext.effectID);
    if (!activeModuleItem || !activeEffectRecord) {
      continue;
    }

    appendDirectModifierEntries(
      modifierEntries,
      buildEffectiveItemAttributeMap(
        activeModuleItem,
        activeModuleContext && activeModuleContext.chargeItem,
      ),
      [activeEffectRecord],
      "fittedModule",
      CHARACTER_DIRECT_MODIFIER_OPTIONS,
    );
  }

  applyModifierGroups(characterAttributes, [
    ...modifierEntries,
    ...additionalDirectModifierEntries,
  ]);
  return characterAttributes;
}


function resolveWeaponFamily(moduleItem, chargeItem = null) {
  const explicitFamily = String(
    moduleItem && (
      moduleItem.npcWeaponFamily ??
      moduleItem.weaponFamily
    ) || "",
  ).trim();
  if (explicitFamily) {
    return explicitFamily;
  }

  const effectiveModuleItem = buildNpcEffectiveModuleItem(moduleItem);
  const moduleTypeID = toInt(effectiveModuleItem && effectiveModuleItem.typeID, 0);
  if (moduleTypeID <= 0) {
    return null;
  }
  const moduleGroupID = toInt(effectiveModuleItem && effectiveModuleItem.groupID, 0);
  if (moduleGroupID === 862 && typeHasEffectName(moduleTypeID, "useMissiles")) {
    return "bombLauncher";
  }
  if (moduleGroupID === 4807 && typeHasEffectName(moduleTypeID, "useMissiles")) {
    return "breacherPodLauncher";
  }
  // Current POS batteries have entity/structure firing effects, not the
  // turretFitted/useMissiles effects used by ship modules. Their ammunition
  // still goes through the ordinary compatibility and weapon snapshot path.
  if (toInt(effectiveModuleItem.categoryID, 0) === 23) {
    const batteryFamilies = {
      426: "projectileTurret", 449: "hybridTurret", 430: "laserTurret",
      417: "missileLauncher",
    };
    if (batteryFamilies[moduleGroupID]) return batteryFamilies[moduleGroupID];
  }
  const chargeGroupID = toInt(chargeItem && chargeItem.groupID, 0);
  // Festival charges share native missile flight/presentation, but never
  // damage or aggression. An unloaded festival module remains unclassified.
  if (moduleGroupID === 501 && chargeGroupID === 500 &&
      typeHasEffectName(moduleTypeID, "useMissiles")) {
    return "festivalLauncher";
  }
  const isMissileLauncher =
    typeHasEffectName(moduleTypeID, "useMissiles") &&
    (
      typeHasEffectName(moduleTypeID, "launcherFitted") ||
      DEFENDER_MISSILE_LAUNCHER_GROUP_IDS.has(moduleGroupID) ||
      STANDARD_MISSILE_LAUNCHER_GROUP_IDS.has(moduleGroupID)
    );
  if (isMissileLauncher) {
    const moduleChargeGroupIDs = getModuleChargeGroupIDs(effectiveModuleItem);
    if (DEFENDER_MISSILE_CHARGE_GROUP_IDS.has(chargeGroupID)) {
      if (
        DEFENDER_MISSILE_LAUNCHER_GROUP_IDS.has(moduleGroupID) ||
        moduleChargeGroupIDs.has(chargeGroupID)
      ) {
        return "missileLauncher";
      }
      return null;
    }

    if (STANDARD_MISSILE_CHARGE_GROUP_IDS.has(chargeGroupID)) {
      return "missileLauncher";
    }

    for (const standardChargeGroupID of STANDARD_MISSILE_CHARGE_GROUP_IDS) {
      if (moduleChargeGroupIDs.has(standardChargeGroupID)) {
        return "missileLauncher";
      }
    }

    for (const defenderChargeGroupID of DEFENDER_MISSILE_CHARGE_GROUP_IDS) {
      if (moduleChargeGroupIDs.has(defenderChargeGroupID)) {
        return "missileLauncher";
      }
    }

    if (STANDARD_MISSILE_LAUNCHER_GROUP_IDS.has(moduleGroupID)) {
      return "missileLauncher";
    }
  }

  const isTurret = typeHasEffectName(
    moduleTypeID,
    "turretFitted",
  );
  if (!isTurret) {
    return null;
  }

  const familyFromChargeGroup = WEAPON_FAMILY_BY_CHARGE_GROUP_ID[chargeGroupID] || null;
  if (familyFromChargeGroup) {
    return familyFromChargeGroup;
  }

  const moduleChargeGroupIDs = getModuleChargeGroupIDs(effectiveModuleItem);
  for (const [rawChargeGroupID, family] of Object.entries(WEAPON_FAMILY_BY_CHARGE_GROUP_ID)) {
    if (moduleChargeGroupIDs.has(toInt(rawChargeGroupID, 0))) {
      return family;
    }
  }

  return WEAPON_FAMILY_BY_MODULE_GROUP_ID[moduleGroupID] || null;
}

// Weapon attribute maps kept by the content of everything the graph reads, so a
// mining laser's next cycle or an unchanged gun is not worked out again. Item,
// ship and pilot IDs are not in the key. About 9 KB each: an attribute map
// with its sparse number keys takes ~30 KB as an object, so the cache keeps
// plain number arrays. The limit must stay above the modules in use, or an LRU
// walked in a circle never hits.
const WEAPON_MAP_CACHE_MAX = 16384;
const weaponMapCache = new Map();

// Null when the maps must be built in full. The item list is the one the graph
// gets (getModuleGraphFittedItems).
function buildWeaponMapKey(fitting, input, items, hiddenModifierItems) {
  const { shipItem, effectiveModuleItem, chargeItem, skillMap, activeModuleContexts } = input;
  const shipID = toInt(shipItem && shipItem.itemID, 0);
  if (input.syntheticHullWeapon || shipID <= 0 || hasGmItemOverrides(shipID)) {
    return null;
  }
  // Items are named by order, so which of them share an ID still counts.
  const names = new Map([[shipItem.itemID, 0]]);
  let keyable = true;
  const nameOf = (item) => {
    if (!item || item.itemID === undefined || item.itemID === null) {
      keyable = false;
      return "";
    }
    if (!names.has(item.itemID)) names.set(item.itemID, names.size);
    return names.get(item.itemID);
  };
  const itemKey = (item) => item && `${nameOf(item)}:${item.typeID}:${item.flagID}:${item.categoryID}:${
    fitting.isEffectivelyOnlineModule(item) ? 1 : 0}:${item.customInfo || ""}`;
  const entryKeys = (entries) => (Array.isArray(entries) ? entries : []).map((entry) =>
    entry && `${entry.modifiedAttributeID}:${entry.operation}:${entry.value}:${entry.stackingPenalized === true ? 1 : 0}`);
  const key = JSON.stringify([
    `${shipItem.typeID}:${shipItem.categoryID}:${shipItem.customInfo || ""}`,
    skillMap instanceof Map ? fitting.getSkillLevelDigest(skillMap) : 0,
    items.map(itemKey),
    hiddenModifierItems.map(itemKey),
    itemKey(effectiveModuleItem),
    chargeItem ? itemKey(chargeItem) : 0,
    (Array.isArray(activeModuleContexts) ? activeModuleContexts : []).map((activeContext) => {
      const activeModule = activeContext && activeContext.moduleItem;
      if (!activeModule) return 0;
      if (activeModule.npcSyntheticHullModule === true) keyable = false;
      const effect = activeContext.effectRecord || getEffectTypeRecord(activeContext.effectID);
      return effect && [nameOf(activeModule), effect.effectID,
        toInt(effect.effectCategoryID ?? effect.effectCategory, 0),
        activeContext.effectState && activeContext.effectState.isOverload ? 1 : 0];
    }),
    input.additionalLocationModifierSources || 0,
    entryKeys(input.directModuleModifierEntries),
    entryKeys(input.directChargeModifierEntries),
    entryKeys(input.directShipModifierEntries),
    entryKeys(input.directCharacterModifierEntries),
  ]);
  return keyable ? key : null;
}

const WEAPON_MAP_NAMES = ["shipAttributes", "moduleAttributes", "chargeAttributes", "characterAttributes"];

// Null when a value is not a number, which the arrays cannot hold.
function packWeaponMaps(maps) {
  const packed = WEAPON_MAP_NAMES.map((name) => Object.entries(maps[name]).flat());
  return packed.every((list) => list.every((value, index) => index % 2 === 0 || typeof value === "number"))
    ? packed.map((list) => list.map(Number))
    : null;
}

// Callers keep and may write on the maps, so each gets its own.
function unpackWeaponMaps(packed) {
  const maps = {};
  WEAPON_MAP_NAMES.forEach((name, index) => {
    const map = {};
    const list = packed[index];
    for (let at = 0; at < list.length; at += 2) map[list[at]] = list[at + 1];
    maps[name] = map;
  });
  return maps;
}

function buildGraphWeaponAttributeMaps(input) {
  const fitting = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
  const { shipItem, effectiveModuleItem, chargeItem } = input;
  const hiddenModifierItems = Array.isArray(input.hiddenModifierItems)
    ? input.hiddenModifierItems
    : fitting.listHiddenModifierItems(
      toInt(shipItem && shipItem.ownerID, 0), toInt(shipItem && shipItem.itemID, 0), shipItem,
    );
  const items = getModuleGraphFittedItems(
    effectiveModuleItem, chargeItem, input.fittedItems, input.activeModuleContexts,
  );
  const key = buildWeaponMapKey(fitting, input, items, hiddenModifierItems);
  const cached = key && weaponMapCache.get(key);
  if (cached) {
    weaponMapCache.delete(key);
    weaponMapCache.set(key, cached);
    return unpackWeaponMaps(cached);
  }
  const maps = evaluateGraphWeaponAttributeMaps({ ...input, items, hiddenModifierItems });
  const packed = key && packWeaponMaps(maps);
  if (packed) {
    weaponMapCache.set(key, packed);
    if (weaponMapCache.size > WEAPON_MAP_CACHE_MAX) {
      weaponMapCache.delete(weaponMapCache.keys().next().value);
    }
  }
  return maps;
}

// A weapon's module, charge and character attributes read from the Dogma graph
// for the fit (dogma/evaluator/fitGraph.js): the module with its loaded charge,
// a running module's activation and an overloaded module's overload effects
// started on every item they reach, the implant ship and character entries
// and the direct module and charge entries as literal modifiers. An empty
// skill map keeps the hull's raw bonus values (an NPC or synthetic hull).
function evaluateGraphWeaponAttributeMaps({
  shipItem,
  effectiveModuleItem,
  chargeItem,
  items,
  skillMap,
  activeModuleContexts,
  additionalLocationModifierSources,
  directModuleModifierEntries,
  directChargeModifierEntries,
  directShipModifierEntries,
  directCharacterModifierEntries,
  hiddenModifierItems,
  syntheticHullWeapon = null,
  evaluationContext = null,
}) {
  const fitting = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
  const { buildFitGraphFromContext, readModuleAttributeMap } = require(path.join(
    __dirname,
    "../../services/dogma/evaluator/fitGraph",
  ));
  const { normalizeDogmaFloat } = require(path.join(__dirname, "../../services/_shared/floatPrecision"));
  const moduleID = effectiveModuleItem.itemID;
  // A running NPC hull self-effect (a Strategos's siege) is a synthetic module
  // of the hull's type; it runs only its own effect.
  const syntheticHullWeapons = new Map();
  for (const activeContext of Array.isArray(activeModuleContexts) ? activeModuleContexts : []) {
    const activeModule = activeContext && activeContext.moduleItem;
    const effectRecord = (activeContext && activeContext.effectRecord) ||
      getEffectTypeRecord(activeContext && activeContext.effectID);
    if (!activeModule || activeModule.npcSyntheticHullModule !== true || !effectRecord ||
      toInt(activeModule.itemID, 0) === toInt(moduleID, 0)) {
      continue;
    }
    if (!items.some((existing) => toInt(existing.itemID, 0) === toInt(activeModule.itemID, 0))) {
      items.push(activeModule);
    }
    const entry = syntheticHullWeapons.get(activeModule.itemID) || { effects: [] };
    entry.effects.push(effectRecord);
    syntheticHullWeapons.set(activeModule.itemID, entry);
  }
  if (syntheticHullWeapon) {
    syntheticHullWeapons.set(moduleID, { ...syntheticHullWeapon, baseFromHost: true });
  }
  const isStructureHost = isStructureDogmaHost(shipItem);
  const locationSources = !isStructureHost && Array.isArray(additionalLocationModifierSources)
    ? additionalLocationModifierSources
    : [];
  const moduleStates = new Map();
  for (const activeContext of Array.isArray(activeModuleContexts) ? activeModuleContexts : []) {
    const activeModule = activeContext && activeContext.moduleItem;
    const effectRecord = (activeContext && activeContext.effectRecord) ||
      getEffectTypeRecord(activeContext && activeContext.effectID);
    if (!activeModule || !effectRecord) {
      continue;
    }
    const overloaded = toInt(effectRecord.effectCategoryID ?? effectRecord.effectCategory, 0) === 5 ||
      Boolean(activeContext.effectState && activeContext.effectState.isOverload);
    const current = moduleStates.get(activeModule.itemID);
    moduleStates.set(activeModule.itemID, overloaded || current === "overload" ? "overload" : "active");
  }
  const itemModifierEntries = new Map([
    [moduleID, Array.isArray(directModuleModifierEntries) ? directModuleModifierEntries : []],
    ["character", Array.isArray(directCharacterModifierEntries) ? directCharacterModifierEntries : []],
  ]);
  if (chargeItem) {
    itemModifierEntries.set(chargeItem.itemID,
      Array.isArray(directChargeModifierEntries) ? directChargeModifierEntries : []);
  }
  const resolvedSkillMap = skillMap instanceof Map ? skillMap : new Map();
  const shipModifierEntries = !isStructureHost && Array.isArray(directShipModifierEntries)
    ? directShipModifierEntries
    : [];
  const buildGraph = (states) => buildFitGraphFromContext(fitting.resolveFitEvaluationContext(0, shipItem, {
    fittedItems: items,
    skillMap: resolvedSkillMap,
    includeActiveImplantModifiers: false,
    additionalLocationModifierSources: locationSources,
    ...(Array.isArray(hiddenModifierItems) ? { hiddenModifierItems } : {}),
  }), {
    rawHullBonusesWithoutSkills: true,
    requiredItemIDs: new Set([moduleID, ...(chargeItem ? [chargeItem.itemID] : []), ...syntheticHullWeapons.keys()]),
    additionalLocationModifierSources: locationSources,
    moduleStates: states,
    additionalAttributeModifierEntries: shipModifierEntries,
    itemModifierEntries,
    ...(syntheticHullWeapons.size > 0 ? { syntheticHullWeapons } : {}),
  });
  // Within one pass (evaluationContext) the weapon maps of one fit share one graph,
  // as the module maps in liveModuleAttributes do; each map sets the module states it
  // needs. A weapon with its own direct module or charge entries, or a synthetic hull
  // weapon, builds its own.
  const directEntriesAreEmpty = itemModifierEntries.get(moduleID).length === 0 &&
    (!chargeItem || (itemModifierEntries.get(chargeItem.itemID) || []).length === 0);
  let built = null;
  if (evaluationContext && typeof evaluationContext === "object" && directEntriesAreEmpty &&
    syntheticHullWeapons.size === 0) {
    if (!(evaluationContext.weaponGraphsBySkillMap instanceof WeakMap)) {
      evaluationContext.weaponGraphsBySkillMap = new WeakMap();
    }
    let graphs = evaluationContext.weaponGraphsBySkillMap.get(resolvedSkillMap);
    if (!graphs) {
      graphs = new Map();
      evaluationContext.weaponGraphsBySkillMap.set(resolvedSkillMap, graphs);
    }
    const signature = JSON.stringify([
      shipItem.itemID,
      toInt(shipItem.typeID, 0),
      items.map((item) => [item.itemID, toInt(item.typeID, 0), toInt(item.flagID, 0),
        fitting.isEffectivelyOnlineModule(item)]),
      locationSources.map((source) => source && [source.sourceKind, source.sourceTypeID,
        source.stackingPenalized === true, source.sourceAttributes,
        (Array.isArray(source.sourceEffects) ? source.sourceEffects : []).map((effect) => effect && effect.effectID)]),
      shipModifierEntries,
      itemModifierEntries.get("character"),
      Array.isArray(hiddenModifierItems)
        ? hiddenModifierItems.map((item) => item && [item.itemID, item.typeID])
        : null,
    ]);
    built = graphs.get(signature) || null;
    if (!built) {
      built = buildGraph(new Map());
      graphs.set(signature, built);
    }
    const hasRequired = built.graph.items.has(moduleID) &&
      (!chargeItem || built.graph.items.has(chargeItem.itemID));
    if (hasRequired) {
      for (const item of items) {
        if (Number(item && item.categoryID) === 8 || !built.graph.items.has(item.itemID)) {
          continue;
        }
        const restingState = fitting.isEffectivelyOnlineModule(item) ? "online" : "offline";
        built.graph.setItemState(item.itemID, moduleStates.get(item.itemID) || restingState);
      }
    } else {
      built = null;
    }
  }
  if (!built) {
    built = buildGraph(moduleStates);
  }
  const { graph, characterItemID } = built;
  const moduleBaseAttributes = buildEffectiveItemAttributeMap(effectiveModuleItem, chargeItem);
  if (syntheticHullWeapon) {
    // The weapon's values are the hull's: its own map starts from them.
    readModuleAttributeMap(graph, shipItem.itemID, moduleBaseAttributes);
  }
  return {
    // The hull's attributes, reported with the weapon's (trace and debug).
    shipAttributes: readModuleAttributeMap(graph, shipItem.itemID, buildEffectiveItemAttributeMap(shipItem)),
    moduleAttributes: readModuleAttributeMap(graph, moduleID, moduleBaseAttributes),
    chargeAttributes: chargeItem
      ? readModuleAttributeMap(graph, chargeItem.itemID, buildEffectiveItemAttributeMap(chargeItem, effectiveModuleItem))
      : {},
    // The pilot's missile damage multiplier, the one character attribute a
    // missile snapshot reads.
    characterAttributes: {
      [ATTRIBUTE_MISSILE_DAMAGE_MULTIPLIER]: graph.hasModifiers(characterItemID, ATTRIBUTE_MISSILE_DAMAGE_MULTIPLIER)
        ? normalizeDogmaFloat(graph.getValue(characterItemID, ATTRIBUTE_MISSILE_DAMAGE_MULTIPLIER))
        : 1,
    },
  };
}

// A drone's or fighter's attributes from the Dogma graph for its controller's
// fit: the pilot's skills, the hull, the fitted and running modules and the
// location sources reach it through their owner-required rows, as the
// client's Dogma reaches the owner's owned items. An empty skill map keeps
// the hull's raw bonus values (an NPC controller).
function buildGraphOwnedItemAttributeMap({
  shipItem,
  ownedItem,
  kind = "drone",
  fittedItems,
  skillMap,
  activeModuleContexts,
  additionalLocationModifierSources,
  directShipModifierEntries,
  hiddenModifierItems,
}) {
  const fitting = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
  const { buildFitGraphFromContext, readModuleAttributeMap } = require(path.join(
    __dirname,
    "../../services/dogma/evaluator/fitGraph",
  ));
  const isStructureHost = isStructureDogmaHost(shipItem);
  const locationSources = !isStructureHost && Array.isArray(additionalLocationModifierSources)
    ? additionalLocationModifierSources
    : [];
  const items = (Array.isArray(fittedItems) ? fittedItems : [])
    .filter(Boolean)
    .map((item) => buildNpcEffectiveModuleItem(item));
  const moduleStates = new Map();
  for (const activeContext of Array.isArray(activeModuleContexts) ? activeModuleContexts : []) {
    const activeModule = activeContext && activeContext.moduleItem;
    const effectRecord = (activeContext && activeContext.effectRecord) ||
      getEffectTypeRecord(activeContext && activeContext.effectID);
    if (!activeModule || !effectRecord) {
      continue;
    }
    const overloaded = toInt(effectRecord.effectCategoryID ?? effectRecord.effectCategory, 0) === 5 ||
      Boolean(activeContext.effectState && activeContext.effectState.isOverload);
    const current = moduleStates.get(activeModule.itemID);
    moduleStates.set(activeModule.itemID, overloaded || current === "overload" ? "overload" : "active");
  }
  const { graph } = buildFitGraphFromContext(fitting.resolveFitEvaluationContext(0, shipItem, {
    fittedItems: items,
    skillMap: skillMap instanceof Map ? skillMap : new Map(),
    includeActiveImplantModifiers: false,
    additionalLocationModifierSources: locationSources,
    ...(Array.isArray(hiddenModifierItems) ? { hiddenModifierItems } : {}),
  }), {
    rawHullBonusesWithoutSkills: true,
    ownedItems: [{ item: ownedItem, kind }],
    additionalLocationModifierSources: locationSources,
    moduleStates,
    additionalAttributeModifierEntries: !isStructureHost && Array.isArray(directShipModifierEntries)
      ? directShipModifierEntries
      : [],
  });
  return readModuleAttributeMap(graph, ownedItem.itemID, buildEffectiveItemAttributeMap(ownedItem));
}

function buildMissileModuleSnapshot({
  shipItem,
  moduleItem,
  chargeItem,
  fittedItems,
  skillMap,
  activeModuleContexts,
  effectiveModuleItem,
  family = "missileLauncher",
  additionalLocationModifierSources = null,
  directModuleModifierEntries = null,
  directChargeModifierEntries = null,
  directCharacterModifierEntries = null,
  directShipModifierEntries = null,
  hiddenModifierItems = null,
  evaluationContext = null,
} = {}) {
  if (!shipItem || !moduleItem || !chargeItem) {
    return null;
  }

  const resolvedFittedItems = Array.isArray(fittedItems) ? fittedItems : [];
  const resolvedSkillMap = skillMap instanceof Map ? skillMap : new Map();
  const resolvedActiveModuleContexts = Array.isArray(activeModuleContexts)
    ? activeModuleContexts
    : [];
  const resolvedAdditionalLocationModifierSources = Array.isArray(
    additionalLocationModifierSources,
  )
    ? additionalLocationModifierSources
    : [];
  const resolvedDirectModuleModifierEntries = Array.isArray(directModuleModifierEntries)
    ? directModuleModifierEntries
    : [];
  const resolvedDirectChargeModifierEntries = Array.isArray(directChargeModifierEntries)
    ? directChargeModifierEntries
    : [];
  const resolvedDirectCharacterModifierEntries = Array.isArray(
    directCharacterModifierEntries,
  )
    ? directCharacterModifierEntries
    : [];
  const resolvedDirectShipModifierEntries = Array.isArray(directShipModifierEntries)
    ? directShipModifierEntries
    : [];
  const {
    moduleAttributes,
    chargeAttributes,
    characterAttributes,
    shipAttributes: shipModifierAttributes,
  } = buildGraphWeaponAttributeMaps({
    shipItem,
    moduleItem,
    effectiveModuleItem,
    chargeItem,
    fittedItems: resolvedFittedItems,
    skillMap: resolvedSkillMap,
    activeModuleContexts: resolvedActiveModuleContexts,
    additionalLocationModifierSources: resolvedAdditionalLocationModifierSources,
    directModuleModifierEntries: resolvedDirectModuleModifierEntries,
    directChargeModifierEntries: resolvedDirectChargeModifierEntries,
    directShipModifierEntries: resolvedDirectShipModifierEntries,
    directCharacterModifierEntries: resolvedDirectCharacterModifierEntries,
    hiddenModifierItems,
    evaluationContext,
  });
  const activationEffect = resolveWeaponActivationEffect(effectiveModuleItem.typeID);
  const chargeMode = resolveWeaponChargeMode(family);
  const chargeGroupID = toInt(chargeItem && chargeItem.groupID, 0);
  const moduleGroupID = toInt(effectiveModuleItem && effectiveModuleItem.groupID, 0);
  const isDefenderMissile =
    DEFENDER_MISSILE_CHARGE_GROUP_IDS.has(chargeGroupID) ||
    DEFENDER_MISSILE_LAUNCHER_GROUP_IDS.has(moduleGroupID);
  const missileDamageMultiplier = Math.max(
    0,
    family === "bombLauncher" ? 1 : toFiniteNumber(characterAttributes[ATTRIBUTE_MISSILE_DAMAGE_MULTIPLIER], 1),
  );
  const baseDamage = {
    em: Math.max(0, toFiniteNumber(chargeAttributes[ATTRIBUTE_EM_DAMAGE], 0)),
    thermal: Math.max(0, toFiniteNumber(chargeAttributes[ATTRIBUTE_THERMAL_DAMAGE], 0)),
    kinetic: Math.max(0, toFiniteNumber(chargeAttributes[ATTRIBUTE_KINETIC_DAMAGE], 0)),
    explosive: Math.max(0, toFiniteNumber(chargeAttributes[ATTRIBUTE_EXPLOSIVE_DAMAGE], 0)),
  };
  if (family === "festivalLauncher" || isBreacherPodWeaponFamily(family)) {
    for (const key of Object.keys(baseDamage)) baseDamage[key] = 0;
  }

  const flightTimeMs = Math.max(
    1,
    round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_EXPLOSION_DELAY], 1000)),
  );
  const maxVelocity = Math.max(
    0,
    round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_MAX_VELOCITY], 0)),
  );

  return {
    family,
    moduleID: toInt(moduleItem.itemID, 0),
    moduleTypeID: toInt(moduleItem.typeID, 0),
    moduleGroupID,
    chargeItemID: toInt(chargeItem.itemID, 0),
    chargeTypeID: toInt(chargeItem.typeID, 0),
    chargeGroupID,
    chargeMode,
    missileRole: isDefenderMissile ? "defender" : "standard",
    isDefenderMissile,
    chargeQuantity: Math.max(
      0,
      toInt(chargeItem && (chargeItem.stacksize ?? chargeItem.quantity), 0),
    ),
    activationEffectID: toInt(activationEffect && activationEffect.effectID, 0),
    activationEffectName: String(activationEffect && activationEffect.name || ""),
    effectGUID: resolveWeaponSpecialFxGUID({
      family,
      moduleItem: effectiveModuleItem,
      chargeItem,
      activationEffect,
    }),
    durationMs: Math.max(1, round6(toFiniteNumber(moduleAttributes[
      toInt(activationEffect && activationEffect.durationAttributeID, ATTRIBUTE_SPEED)
    ], 1000))),
    capNeed: Math.max(0, round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_CAPACITOR_NEED], 0))),
    damageMultiplier: missileDamageMultiplier,
    baseDamage,
    rawShotDamage: {
      em: round6(baseDamage.em * missileDamageMultiplier),
      thermal: round6(baseDamage.thermal * missileDamageMultiplier),
      kinetic: round6(baseDamage.kinetic * missileDamageMultiplier),
      explosive: round6(baseDamage.explosive * missileDamageMultiplier),
    },
    maxVelocity,
    flightTimeMs,
    explosionRadius: Math.max(
      1,
      round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_AOE_CLOUD_SIZE], 1)),
    ),
    explosionVelocity: Math.max(
      0.001,
      round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_AOE_VELOCITY], 0.001)),
    ),
    damageReductionFactor: clamp(
      toFiniteNumber(chargeAttributes[ATTRIBUTE_AOE_DAMAGE_REDUCTION_FACTOR], 1),
      0.000001,
      1,
    ),
    damageReductionSensitivity: Math.max(
      0.000001,
      round6(toFiniteNumber(
        chargeAttributes[ATTRIBUTE_AOE_DAMAGE_REDUCTION_SENSITIVITY],
        DEFAULT_MISSILE_DAMAGE_REDUCTION_SENSITIVITY,
      )),
    ),
    approxRange: round6(maxVelocity * (flightTimeMs / 1000)),
    ...(isBreacherPodWeaponFamily(family) ? {
      dotDurationMs: Math.max(0, round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_DOT_DURATION], 0))),
      dotMaxDamagePerTick: Math.max(0, round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_DOT_MAX_DAMAGE], 0))),
      dotMaxHPPercentagePerTick: Math.max(0, round6(toFiniteNumber(chargeAttributes[ATTRIBUTE_DOT_HP_PERCENTAGE], 0))),
      targetTypeListID: toInt(moduleAttributes[5745], 0),
    } : {}),
    moduleAttributes,
    chargeAttributes,
    shipModifierAttributes,
    characterAttributes,
  };
}

function isDefenderMissileWeaponSnapshot(snapshot) {
  return Boolean(
    snapshot &&
    (
      snapshot.isDefenderMissile === true ||
      String(snapshot.missileRole || "").toLowerCase() === "defender" ||
      DEFENDER_MISSILE_CHARGE_GROUP_IDS.has(toInt(snapshot.chargeGroupID, 0)) ||
      DEFENDER_MISSILE_LAUNCHER_GROUP_IDS.has(toInt(snapshot.moduleGroupID, 0))
    ),
  );
}

function buildWeaponModuleSnapshot({
  characterID,
  shipItem,
  moduleItem,
  chargeItem = null,
  fittedItems = null,
  skillMap = null,
  activeModuleContexts = null,
  additionalLocationModifierSources = null,
  directModuleModifierEntries = null,
  directChargeModifierEntries = null,
  hiddenModifierItems = null,
  evaluationContext = null,
} = {}) {
  if (!shipItem || !moduleItem) {
    return null;
  }

  // A gunner commands the battery, but their hull, skills and implants are
  // never its fitted dogma host (Client moondefencebutton activates the source
  // structure's own effect). Keep this true for direct snapshot callers too.
  if (toInt(shipItem.categoryID, 0) === 23) {
    characterID = 0;
    skillMap = new Map();
    activeModuleContexts = [];
    additionalLocationModifierSources = [];
    hiddenModifierItems = [];
  }
  const numericCharacterID = toInt(characterID, 0);
  const isStructureHost = isStructureDogmaHost(shipItem);
  const effectiveModuleItem = buildNpcEffectiveModuleItem(moduleItem);
  const family = resolveWeaponFamily(effectiveModuleItem, chargeItem);
  const usesMissileSnapshot = isMissileWeaponFamily(family) || family === "bombLauncher";
  const usesTurretSnapshot = isTurretWeaponFamily(family) || isVortonWeaponFamily(family);
  if ((!usesMissileSnapshot && !usesTurretSnapshot) || (usesMissileSnapshot && !chargeItem)) {
    return null;
  }
  if (
    chargeItem &&
    toInt(chargeItem.typeID, 0) > 0 &&
    !isChargeCompatibleWithModule(effectiveModuleItem.typeID, chargeItem.typeID)
  ) {
    return null;
  }
  const implantLocationModifierSources =
    !isStructureHost && numericCharacterID > 0
      ? getActiveImplantLocationModifierSources(characterID)
      : [];
  const mergedAdditionalLocationModifierSources = [
    ...implantLocationModifierSources,
    ...(!isStructureHost && Array.isArray(additionalLocationModifierSources)
      ? additionalLocationModifierSources
      : []),
  ];
  const implantCharacterModifierEntries =
    !isStructureHost && numericCharacterID > 0
      ? getActiveImplantCharacterModifierEntries(characterID)
      : [];
  const implantShipModifierEntries =
    !isStructureHost && numericCharacterID > 0
      ? getActiveImplantShipModifierEntries(characterID)
      : [];
  const chargeOptionalTurretWeapon = isChargeOptionalTurretWeapon(
    effectiveModuleItem,
    chargeItem,
  );
  if (usesMissileSnapshot) {
    const resolvedFittedItems = Array.isArray(fittedItems)
      ? fittedItems
      : isStructureHost
        ? listFittedItemsForLocation(shipItem.itemID)
        : listFittedItems(characterID, shipItem.itemID);
    const resolvedSkillMap = resolveDogmaSkillMapForHost(
      characterID,
      shipItem,
      { skillMap },
    );
    const resolvedActiveModuleContexts = Array.isArray(activeModuleContexts)
      ? activeModuleContexts
      : [];

    return buildMissileModuleSnapshot({
      shipItem,
      moduleItem,
      chargeItem,
      fittedItems: resolvedFittedItems,
      skillMap: resolvedSkillMap,
      activeModuleContexts: resolvedActiveModuleContexts,
      effectiveModuleItem,
      family,
      additionalLocationModifierSources: mergedAdditionalLocationModifierSources,
      directModuleModifierEntries,
      directChargeModifierEntries,
      directCharacterModifierEntries: implantCharacterModifierEntries,
      directShipModifierEntries: implantShipModifierEntries,
      ...(Array.isArray(hiddenModifierItems) ? { hiddenModifierItems } : {}),
      evaluationContext,
    });
  }
  // Vorton projectors share the turret snapshot: same dogma modifier collection,
  // same cycle and ammo handling.  Only damage application differs, which the
  // vorton-only fields on the returned snapshot carry.
  const resolvedFittedItems = Array.isArray(fittedItems)
    ? fittedItems
    : isStructureHost
      ? listFittedItemsForLocation(shipItem.itemID)
      : listFittedItems(characterID, shipItem.itemID);
  const resolvedSkillMap = resolveDogmaSkillMapForHost(
    characterID,
    shipItem,
    { skillMap },
  );
  const resolvedActiveModuleContexts = Array.isArray(activeModuleContexts)
    ? activeModuleContexts
    : [];
  const resolvedAdditionalLocationModifierSources = Array.isArray(
    mergedAdditionalLocationModifierSources,
  )
    ? mergedAdditionalLocationModifierSources
    : [];
  const resolvedDirectModuleModifierEntries = Array.isArray(directModuleModifierEntries)
    ? directModuleModifierEntries
    : [];
  const resolvedDirectChargeModifierEntries = Array.isArray(directChargeModifierEntries)
    ? directChargeModifierEntries
    : [];
  // An NPC's synthetic hull weapon is the hull itself firing: a module of the
  // hull's type that runs none of its own effects and takes the modifiers a
  // fitted weapon would. Abyssal weather reaches it as its weapon family's
  // turret group (group-filtered range penalties name turret groups, not hulls).
  const syntheticHullWeapon = Boolean(
    moduleItem &&
    moduleItem.npcSyntheticHullWeapon === true &&
    toInt(effectiveModuleItem.typeID, 0) === toInt(shipItem.typeID, 0),
  );
  const weatherTurretGroupID = syntheticHullWeapon
    ? {
      laserTurret: ENERGY_TURRET_GROUP_ID,
      projectileTurret: PROJECTILE_TURRET_GROUP_ID,
      hybridTurret: HYBRID_TURRET_GROUP_ID,
      precursorTurret: PRECURSOR_WEAPON_GROUP_ID,
    }[family] || 0
    : 0;
  const {
    moduleAttributes,
    chargeAttributes,
    shipAttributes: shipModifierAttributes,
  } = buildGraphWeaponAttributeMaps({
    shipItem,
    moduleItem,
    effectiveModuleItem,
    chargeItem: chargeItem && typeof chargeItem === "object" ? chargeItem : null,
    fittedItems: resolvedFittedItems,
    skillMap: resolvedSkillMap,
    activeModuleContexts: resolvedActiveModuleContexts,
    additionalLocationModifierSources: resolvedAdditionalLocationModifierSources,
    directModuleModifierEntries: resolvedDirectModuleModifierEntries,
    directChargeModifierEntries: resolvedDirectChargeModifierEntries,
    directShipModifierEntries: implantShipModifierEntries,
    hiddenModifierItems,
    evaluationContext,
    ...(syntheticHullWeapon ? {
      syntheticHullWeapon: weatherTurretGroupID
        ? { groupIDBySourceKind: { abyssalWeather: weatherTurretGroupID } }
        : {},
    } : {}),
  });

  const damageMultiplier = Math.max(
    0,
    toFiniteNumber(moduleAttributes[ATTRIBUTE_DAMAGE_MULTIPLIER], 1),
  );
  const activationEffect = resolveWeaponActivationEffect(effectiveModuleItem.typeID);
  const chargeMode = resolveWeaponChargeMode(family);
  const damageSourceAttributes =
    chargeItem || !chargeOptionalTurretWeapon
      ? chargeAttributes
      : moduleAttributes;
  const chargeDamage = {
    em: Math.max(0, toFiniteNumber(damageSourceAttributes[ATTRIBUTE_EM_DAMAGE], 0)),
    thermal: Math.max(0, toFiniteNumber(damageSourceAttributes[ATTRIBUTE_THERMAL_DAMAGE], 0)),
    kinetic: Math.max(0, toFiniteNumber(damageSourceAttributes[ATTRIBUTE_KINETIC_DAMAGE], 0)),
    explosive: Math.max(0, toFiniteNumber(damageSourceAttributes[ATTRIBUTE_EXPLOSIVE_DAMAGE], 0)),
  };

  return {
    family,
    moduleID: toInt(moduleItem.itemID, 0),
    moduleTypeID: toInt(moduleItem.typeID, 0),
    chargeItemID: toInt(chargeItem && chargeItem.itemID, 0),
    chargeTypeID: toInt(chargeItem && chargeItem.typeID, 0),
    chargeMode,
    chargeQuantity: Math.max(
      0,
      toInt(chargeItem && (chargeItem.stacksize ?? chargeItem.quantity), 0),
    ),
    activationEffectID: toInt(activationEffect && activationEffect.effectID, 0),
    activationEffectName: String(activationEffect && activationEffect.name || ""),
    effectGUID: resolveWeaponSpecialFxGUID({
      family,
      moduleItem: effectiveModuleItem,
      chargeItem,
      activationEffect,
    }),
    durationMs: Math.max(1, round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_SPEED], 1000))),
    capNeed: Math.max(0, round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_CAPACITOR_NEED], 0))),
    optimalRange: Math.max(0, round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_MAX_RANGE], 0))),
    falloff: Math.max(0, round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_FALLOFF], 0))),
    trackingSpeed: Math.max(0, round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_TRACKING_SPEED], 0))),
    optimalSigRadius: Math.max(
      1,
      round6(toFiniteNumber(
        moduleAttributes[ATTRIBUTE_OPTIMAL_SIG_RADIUS],
        DEFAULT_TURRET_OPTIMAL_SIG_RADIUS,
      )),
    ),
    damageMultiplier,
    baseDamage: chargeDamage,
    rawShotDamage: {
      em: round6(chargeDamage.em * damageMultiplier),
      thermal: round6(chargeDamage.thermal * damageMultiplier),
      kinetic: round6(chargeDamage.kinetic * damageMultiplier),
      explosive: round6(chargeDamage.explosive * damageMultiplier),
    },
    // Vorton application and arc data.  Unlike missiles, which carry these on the
    // charge, a vorton projector declares them on the module itself.
    ...(isVortonWeaponFamily(family)
      ? {
        explosionRadius: Math.max(
          0.000001,
          round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_AOE_CLOUD_SIZE], 1)),
        ),
        explosionVelocity: Math.max(
          0.000001,
          round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_AOE_VELOCITY], 1)),
        ),
        damageReductionFactor: round6(
          toFiniteNumber(moduleAttributes[ATTRIBUTE_AOE_DAMAGE_REDUCTION_FACTOR], 1),
        ),
        damageReductionSensitivity: round6(
          toFiniteNumber(
            moduleAttributes[ATTRIBUTE_AOE_DAMAGE_REDUCTION_SENSITIVITY],
            5.5,
          ),
        ),
        arcRange: Math.max(
          0,
          round6(toFiniteNumber(moduleAttributes[ATTRIBUTE_VORTON_ARC_RANGE], 0)),
        ),
        arcTargets: Math.max(
          0,
          Math.trunc(toFiniteNumber(moduleAttributes[ATTRIBUTE_VORTON_ARC_TARGETS], 0)),
        ),
      }
      : {}),
    moduleAttributes,
    chargeAttributes,
    shipModifierAttributes,
  };
}

function buildWeaponDogmaAttributeOverrides(options = {}) {
  const snapshot = buildWeaponModuleSnapshot(options);
  if (!snapshot) {
    return null;
  }

  return {
    family: snapshot.family || null,
    moduleAttributes: cloneAttributeMap(snapshot.moduleAttributes || {}),
    chargeAttributes: cloneAttributeMap(snapshot.chargeAttributes || {}),
    shipModifierAttributes: cloneAttributeMap(snapshot.shipModifierAttributes || {}),
    characterAttributes: cloneAttributeMap(snapshot.characterAttributes || {}),
    snapshot,
  };
}

module.exports = {
  DEFAULT_TURRET_OPTIMAL_SIG_RADIUS,
  buildGraphOwnedItemAttributeMap,
  buildGraphShipAttributeMap: luWeaponDogma.createGraphShipAttributeMap({
    buildNpcEffectiveModuleItem,
    buildEffectiveItemAttributeMap,
  }),
  buildGraphWeaponAttributeMaps,
  getModuleChargeGroupIDs,
  ENERGY_TURRET_GROUP_ID,
  PROJECTILE_TURRET_GROUP_ID,
  HYBRID_TURRET_GROUP_ID,
  VORTON_PROJECTOR_GROUP_ID,
  PROJECTILE_AMMO_GROUP_ID,
  HYBRID_CHARGE_GROUP_ID,
  FREQUENCY_CRYSTAL_GROUP_ID,
  CONDENSER_PACK_GROUP_ID,
  ADVANCED_CONDENSER_PACK_GROUP_ID,
  buildSkillEffectiveAttributes,
  peekSkillEffectiveAttributes,
  collectCharacterModifierAttributes,
  isTurretWeaponFamily,
  isMissileWeaponFamily,
  isBreacherPodWeaponFamily,
  isVortonWeaponFamily,
  isTurretCycleWeaponFamily,
  isDefenderMissileWeaponSnapshot,
  isChargeOptionalTurretWeapon,
  resolveWeaponFamily,
  resolveWeaponSpecialFxGUID,
  buildWeaponModuleSnapshot,
  buildWeaponDogmaAttributeOverrides,
};
