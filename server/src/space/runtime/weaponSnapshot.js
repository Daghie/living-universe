"use strict";

module.exports = {
  buildWeaponSnapshotForEntity,
  getDisruptedTurretAttributes,
  getTurretRangeAndTrackingAttributes,
  getWeaponSnapshotCacheStats,
  withoutWeaponSnapshotCacheForTests,
  isDefenderMissileTarget,
  isDefenderMissileTargetForSource,
  isOffensiveWeaponFamily,
  isSnapshotWeaponFamily,
  isValidWeaponSnapshotTarget,
};

const runtimeEntryDirname = require("path").resolve(__dirname, "..");
const path = require("path");
const starbaseDefenseRuntime = require("../../services/starbase/starbaseDefenseRuntime");
const {
  canEntitiesInteractLocally,
  isSharedPveTarget,
  resolveEntityInteractionScope,
} = require(path.join(runtimeEntryDirname, "./destiny/identity/interactionScope.js"));
const {
  getFittedModuleItems,
  listFittedItemsForLocation,
  buildSlimModuleTuples,
  buildCharacterTargetingState,
  buildChargeTupleItemID,
  buildShipResourceState,
  SLOT_FAMILY_FLAGS,
  getAttributeIDByNames,
  getEffectIDByNames,
  getTypeDogmaAttributes,
  getTypeDogmaEffects,
  getTypeEffectRecords,
  getPassiveModifierEffectRecords,
  getTypeAttributeValue,
  getEffectTypeRecord,
  getRequiredSkillRequirements,
  getLoadedChargeByFlag,
  isChargeCompatibleWithModule,
  isModuleOnline,
  isStructureDogmaHost,
  resolveDogmaSkillMapForHost,
  appendDirectModifierEntries,
  buildEffectiveItemAttributeMap,
  listHiddenModifierItems,
} = require(path.join(runtimeEntryDirname, "../services/fitting/liveFittingState"));
const {
  isNativeNpcEntity,
  getNpcFittedModuleItems,
  getNpcLoadedChargeForModule,
  getNpcWeaponModules,
  buildNpcWeaponModuleSnapshot,
  getNpcHostileModules,
  getNpcAssistanceModules,
  getNpcSelfModules,
  getNpcSuperweaponModules,
  getNpcPropulsionModules,
} = require(path.join(runtimeEntryDirname, "./npc/npcEquipment"));
const assistanceModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/assistanceModuleRuntime",
));
const hostileModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/hostileModuleRuntime",
));
const {
  applyDamageToEntity,
  applyResolvedDamageAmountToEntity,
  buildLiveDamageState,
  hasDamageableHealth,
  getEntityCurrentHealthLayers,
  getEntityMaxHealthLayers,
  sumDamageVector,
} = require(path.join(runtimeEntryDirname, "./combat/damage"));
const {
  buildWeaponModuleSnapshot,
  isChargeOptionalTurretWeapon,
  isMissileWeaponFamily,
  isVortonWeaponFamily,
  isTurretCycleWeaponFamily,
  isDefenderMissileWeaponSnapshot,
  resolveWeaponFamily,
  resolveWeaponSpecialFxGUID,
} = require(path.join(runtimeEntryDirname, "./combat/weaponDogma"));
const {
  collectEntityWormholeLocationModifierSources,
} = require("./activeShipModifiers");
const {
  getEntityRuntimeActiveModuleContexts,
  getEntityRuntimeFittedItems,
  getEntityRuntimeShipItem,
  getEntityRuntimeSkillMap,
  getShipEntityInventoryCharacterID,
} = require("./entityDogmaView");
const {
  toInt,
} = require("../../common/numbers");

function buildWeaponSnapshotForEntity(entity, moduleItem, chargeItem = null, options = {}) {
  const shipItem = options.shipItem || getEntityRuntimeShipItem(entity);
  if (!shipItem || !moduleItem) {
    return null;
  }
  const hostileWeaponModifiers =
    options.directModuleModifierEntries || options.directChargeModifierEntries
      ? {
        moduleEntries: Array.isArray(options.directModuleModifierEntries)
          ? options.directModuleModifierEntries
          : [],
        chargeEntries: Array.isArray(options.directChargeModifierEntries)
          ? options.directChargeModifierEntries
          : [],
      }
      : hostileModuleRuntime.collectWeaponModifierEntriesForTarget(entity, moduleItem);
  const assistanceWeaponModifiers =
    options.directModuleModifierEntries || options.directChargeModifierEntries
      ? {
        moduleEntries: [],
        chargeEntries: [],
      }
      // The weapon is passed so the skill-keyed rows a Remote Tracking Computer
      // and a Tracking Disruptor declare (Gunnery, per the client's own
      // SKILL_MODIFIER_CHANGES_FOR_LOCATION) only reach Gunnery weapons.
      : assistanceModuleRuntime.collectWeaponModifierEntriesForTarget(entity, moduleItem);

  const snapshotOptions = {
    characterID: getShipEntityInventoryCharacterID(entity, 0),
    shipItem,
    moduleItem,
    chargeItem,
    fittedItems: options.fittedItems || getEntityRuntimeFittedItems(entity),
    skillMap: options.skillMap || getEntityRuntimeSkillMap(entity),
    activeModuleContexts:
      options.activeModuleContexts ||
      getEntityRuntimeActiveModuleContexts(entity, {
        excludeModuleID: toInt(moduleItem && moduleItem.itemID, 0),
        includeOverloadModuleID: toInt(moduleItem && moduleItem.itemID, 0),
      }),
    additionalLocationModifierSources:
      isStructureDogmaHost(shipItem) || starbaseDefenseRuntime.isStarbaseBattery(entity)
        ? []
        : (
            options.additionalLocationModifierSources ||
            collectEntityWormholeLocationModifierSources(entity)
          ),
    ...(Array.isArray(options.hiddenModifierItems)
      ? { hiddenModifierItems: options.hiddenModifierItems }
      : {}),
    directModuleModifierEntries: [
      ...hostileWeaponModifiers.moduleEntries,
      ...assistanceWeaponModifiers.moduleEntries,
    ],
    directChargeModifierEntries: [
      ...hostileWeaponModifiers.chargeEntries,
      ...assistanceWeaponModifiers.chargeEntries,
    ],
  };
  if (
    isNativeNpcEntity(entity) &&
    moduleItem.npcCapitalHullDamageAuthority === true
  ) {
    return buildNpcWeaponModuleSnapshot(entity, moduleItem, {
      ...snapshotOptions,
      chargeItem,
    });
  }
  return buildCachedWeaponModuleSnapshot(entity, moduleItem, snapshotOptions);
}

// Every turret cycle and missile launch rebuilt the weapon's dogma snapshot.
// For a native NPC without a pilot (characterID 0, an empty skill map, so no
// implants or skills) the snapshot is a function of the builder's options plus
// the ship's hidden modifier items (hidden-flag items and ship stance), which
// the builder would otherwise read from the item store. Those are resolved
// here, put in the key and handed to the builder, so a snapshot is only ever
// built from exactly the keyed inputs. The key is every option serialized
// (Maps and Sets included). Two fields are left out: the shooter's own
// conditionState (its damage, which no snapshot reads), or every hit taken
// would miss; and the charge's quantity/stacksize, which every shot
// decrements: the builders only copy it into snapshot.chargeQuantity, which is
// set from the current charge on every hit (same formula). Each caller gets a
// fresh structured clone. Pilots, non-NPCs, structures and starbase batteries
// always build afresh. LU: a native NPC with characterID 0 and its own skill
// map (every governed LU pilot, nativeNpcService buildPilotSkillMap) is cached
// too: the skill map is one of the keyed options, serialized whole, and with no
// character there are no implants or character skills to read outside it.
const weaponSnapshotCache = new WeakMap(); // entity -> Map(moduleID -> { key, snapshot })
const weaponSnapshotCacheStats = { hits: 0, misses: 0, bypass: 0, uncacheable: 0 };
let weaponSnapshotCacheBypassedForTests = false;

function getWeaponSnapshotCacheStats() {
  return { ...weaponSnapshotCacheStats };
}

// Tests only: runs fn with every snapshot built afresh, the reference the
// cached answers are compared against.
function withoutWeaponSnapshotCacheForTests(fn) {
  const previous = weaponSnapshotCacheBypassedForTests;
  weaponSnapshotCacheBypassedForTests = true;
  try { return fn(); } finally { weaponSnapshotCacheBypassedForTests = previous; }
}

function weaponSnapshotKeyValue(_key, value) {
  if (typeof value === "function") throw new TypeError("WEAPON_SNAPSHOT_KEY_FUNCTION");
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "number" && !Number.isFinite(value)) return { $number: String(value) };
  if (value instanceof Map) return { $map: [...value] };
  if (value instanceof Set) return { $set: [...value] };
  return value;
}

// Key view of a charge: the builder reads type and item attributes, never the
// stack. The built charge has always been keyed this way; a SIBLING module's
// charge now is too (its stack drops on every one of its shots).
function keyedChargeItem(chargeItem) {
  return chargeItem && typeof chargeItem === "object"
    ? { ...chargeItem, quantity: undefined, stacksize: undefined }
    : chargeItem;
}

// Key view of the other running modules. The snapshot builder reads only
// isOverload and overloadAppliedToAttrs from a context's effect state (plus its
// effectID as a record fallback); the rest of a live effectState -- nextCycleAtMs,
// startedAtMs, durationMs, remainingCycles, targetID -- is cycle bookkeeping that
// changes on every sibling volley. Keying it verbatim turned almost every shot
// into a miss and a full Dogma graph rebuild (issue #24: 46% misses, ~9 ms per
// due boundary at 200 hulls).
function keyedActiveModuleContexts(contexts) {
  if (!Array.isArray(contexts)) return contexts;
  return contexts.map((context) => {
    if (!context || typeof context !== "object") return context;
    const effectState = context.effectState;
    return {
      ...context,
      effectState: effectState && typeof effectState === "object"
        ? {
          effectID: effectState.effectID,
          isOverload: effectState.isOverload === true,
          overloadAppliedToAttrs: effectState.overloadAppliedToAttrs === true,
        }
        : effectState,
      chargeItem: keyedChargeItem(context.chargeItem),
    };
  });
}

function isWeaponSnapshotCacheEligible(entity, moduleItem, snapshotOptions) {
  return !(
    !isNativeNpcEntity(entity) ||
    toInt(snapshotOptions.characterID, 0) !== 0 ||
    !(snapshotOptions.skillMap instanceof Map) ||
    toInt(moduleItem && moduleItem.itemID, 0) <= 0 ||
    !snapshotOptions.shipItem || isStructureDogmaHost(snapshotOptions.shipItem) ||
    starbaseDefenseRuntime.isStarbaseBattery(entity)
  );
}

function buildCachedWeaponModuleSnapshot(entity, moduleItem, snapshotOptions) {
  if (weaponSnapshotCacheBypassedForTests) {
    return buildWeaponModuleSnapshot(snapshotOptions);
  }
  if (!isWeaponSnapshotCacheEligible(entity, moduleItem, snapshotOptions)) {
    weaponSnapshotCacheStats.bypass += 1;
    return buildWeaponModuleSnapshot(snapshotOptions);
  }
  const { shipItem } = snapshotOptions;
  const options = Array.isArray(snapshotOptions.hiddenModifierItems)
    ? snapshotOptions
    : {
        ...snapshotOptions,
        hiddenModifierItems: listHiddenModifierItems(toInt(shipItem.ownerID, 0), toInt(shipItem.itemID, 0), shipItem),
      };
  let key;
  try {
    key = JSON.stringify({
      ...options,
      shipItem: { ...shipItem, conditionState: undefined },
      chargeItem: keyedChargeItem(options.chargeItem),
      activeModuleContexts: keyedActiveModuleContexts(options.activeModuleContexts),
    }, weaponSnapshotKeyValue);
  } catch (_error) {
    weaponSnapshotCacheStats.uncacheable += 1;
    return buildWeaponModuleSnapshot(options);
  }
  const chargeItem = options.chargeItem;
  const chargeQuantity = Math.max(0, toInt(chargeItem && (chargeItem.stacksize ?? chargeItem.quantity), 0));
  const moduleID = toInt(moduleItem.itemID, 0);
  let byModule = weaponSnapshotCache.get(entity);
  const cached = byModule && byModule.get(moduleID);
  if (cached && cached.key === key) {
    weaponSnapshotCacheStats.hits += 1;
    const value = structuredClone(cached.snapshot);
    if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "chargeQuantity")) {
      value.chargeQuantity = chargeQuantity;
    }
    return value;
  }
  weaponSnapshotCacheStats.misses += 1;
  const snapshot = buildWeaponModuleSnapshot(options);
  let entry;
  try {
    entry = { key, snapshot: structuredClone(snapshot) };
  } catch (_error) {
    weaponSnapshotCacheStats.uncacheable += 1;
    if (byModule) byModule.delete(moduleID);
    return snapshot;
  }
  if (!byModule) {
    byModule = new Map();
    weaponSnapshotCache.set(entity, byModule);
  }
  byModule.set(moduleID, entry);
  return snapshot;
}

function getTurretRangeAndTrackingAttributes(entity, moduleItem, chargeItem, options) {
  if (!isTurretCycleWeaponFamily(resolveWeaponFamily(moduleItem, chargeItem))) {
    return null;
  }
  const attributes = buildWeaponSnapshotForEntity(entity, moduleItem, chargeItem, options)
    ?.moduleAttributes;
  if (!attributes) {
    return null;
  }
  return Object.fromEntries([54, 158, 160]
    .filter((attributeID) => Number.isFinite(attributes[attributeID]))
    .map((attributeID) => [attributeID, attributes[attributeID]]));
}

// GetAllInfo, charge changes and fitting notifications can reseed these same
// Godma values while a disruption or a remote tracking computer's boost is
// active. Both reach the turret only through the weapon snapshot.
function getDisruptedTurretAttributes(entity, moduleItem, chargeItem, options) {
  const disrupted = Boolean(
    entity?.hostileModuleState?.weaponModuleModifierEntries?.length &&
    hostileModuleRuntime.collectWeaponModifierEntriesForTarget(entity, moduleItem).moduleEntries.length,
  );
  const assisted = Boolean(
    entity?.assistanceModuleState?.weaponModuleModifierEntries?.length &&
    assistanceModuleRuntime.collectWeaponModifierEntriesForTarget(entity, moduleItem).moduleEntries.length,
  );
  if (!disrupted && !assisted) {
    return null;
  }
  return getTurretRangeAndTrackingAttributes(entity, moduleItem, chargeItem, options);
}

function isSnapshotWeaponFamily(family) {
  return isTurretCycleWeaponFamily(family) || isMissileWeaponFamily(family);
}

function isDefenderMissileTargetForSource(sourceShipID, targetEntity) {
  return Boolean(
    targetEntity &&
    targetEntity.kind === "missile" &&
    toInt(targetEntity.itemID, 0) > 0 &&
    (
      toInt(sourceShipID, 0) <= 0 ||
      toInt(targetEntity.sourceShipID, 0) !== toInt(sourceShipID, 0)
    ),
  );
}

function isDefenderMissileTarget(attackerEntity, targetEntity) {
  return isDefenderMissileTargetForSource(
    toInt(attackerEntity && attackerEntity.itemID, 0),
    targetEntity,
  );
}

function isValidWeaponSnapshotTarget(attackerEntity, targetEntity, weaponSnapshot) {
  if (!targetEntity || !weaponSnapshot) {
    return false;
  }
  // A moribund Ball is gone to gameplay: only a hit missile outlives
  // its mark, for its removal delay, so each client can draw its explosion.
  // Evolve already treats it as no target, and the movement engine refuses a
  // Follow or Orbit at it.
  if (targetEntity.isMoribund === true) {
    return false;
  }
  if (!canEntitiesInteractLocally(attackerEntity, targetEntity)) {
    return false;
  }
  if (weaponSnapshot.family === "breacherPodLauncher") {
    const breacher = require("../combat/breacherPods");
    return breacher.validSnapshot(weaponSnapshot) &&
      breacher.isBreacherPodTarget(targetEntity, weaponSnapshot.targetTypeListID) && hasDamageableHealth(targetEntity);
  }
  if (isDefenderMissileWeaponSnapshot(weaponSnapshot)) {
    return isDefenderMissileTarget(attackerEntity, targetEntity);
  }
  const ordinaryWeapon =
    (isTurretCycleWeaponFamily(weaponSnapshot.family) && !isVortonWeaponFamily(weaponSnapshot.family)) ||
    weaponSnapshot.family === "missileLauncher";
  // NPC stations/gates can be shot and trigger authority consequences, while
  // their absent damageable health still prevents damage and destruction.
  const authorityTarget = ordinaryWeapon &&
    require("../../services/security/crimewatchState").isNpcAuthorityStructure(targetEntity);
  return authorityTarget || hasDamageableHealth(targetEntity);
}

function isOffensiveWeaponFamily(family) {
  return family !== "festivalLauncher" && isSnapshotWeaponFamily(family);
}
