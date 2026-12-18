"use strict";

module.exports = {
  collectEntityActiveSelfModifierEffectsByItemID,
  collectEntityActiveShipAttributeModifierEntries,
  collectEntityWormholeLocationModifierSources,
  effectRecordSelfModifiesAttributes,
  effectRecordSelfModifiesProjectedAttributes,
  noteReactiveArmorHardenerDamage,
  resolveActiveShipModifierSourceAttributes,
};

const runtimeEntryDirname = require("path").resolve(__dirname, "..");
const path = require("path");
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
} = require(path.join(runtimeEntryDirname, "../services/fitting/liveFittingState"));
const commandBurstRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/commandBurstRuntime",
));
const assistanceModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/assistanceModuleRuntime",
));
const hostileModuleRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/hostileModuleRuntime",
));
const reactiveArmorHardenerRuntime = require(path.join(
  runtimeEntryDirname,
  "./modules/reactiveArmorHardenerRuntime",
));
const wormholeEnvironmentRuntime = require(path.join(
  runtimeEntryDirname,
  "../services/exploration/wormholes/wormholeEnvironmentRuntime",
));
const {
  getAbyssalMgrServiceModule,
} = require("./abyssalServicePort");
const {
  getEntityRuntimeActiveModuleContexts,
  getEntityRuntimeFittedItems,
  getEntityRuntimeShipItem,
  getEntityRuntimeSkillMap,
  getShipEntityInventoryCharacterID,
} = require("./entityDogmaView");
const {
  resolveGenericModuleAttributeOverrides,
} = require("./moduleAttributes");
const {
  toFiniteNumber,
  toInt,
} = require("../../common/numbers");

function effectRecordSelfModifiesAttributes(effectRecord) {
  return (effectRecord && effectRecord.modifierInfo ? effectRecord.modifierInfo : [])
    .some((modifierInfo) => (
      modifierInfo &&
      String(modifierInfo.domain || "") === "itemID" &&
      String(modifierInfo.func || "") === "ItemModifier"
    ));
}

// An activation can change a source attribute used by an online effect on
// the hull, a fitted module, or an owned item such as a drone.
function effectRecordSelfModifiesProjectedAttributes(effectRecord, moduleItem) {
  if (!effectRecordSelfModifiesAttributes(effectRecord)) {
    return false;
  }
  const projectedAttributeIDs = new Set();
  for (const passiveEffect of getPassiveModifierEffectRecords(
    toInt(moduleItem && moduleItem.typeID, 0),
  )) {
    for (const modifierInfo of passiveEffect.modifierInfo || []) {
      if (modifierInfo && modifierInfo.domain !== "itemID") {
        projectedAttributeIDs.add(toInt(modifierInfo.modifyingAttributeID, 0));
      }
    }
  }
  if (projectedAttributeIDs.size === 0) {
    return false;
  }
  return (effectRecord.modifierInfo || []).some((modifierInfo) => (
    modifierInfo &&
    modifierInfo.domain === "itemID" &&
    modifierInfo.func === "ItemModifier" &&
    projectedAttributeIDs.has(toInt(modifierInfo.modifiedAttributeID, 0))
  ));
}

// Which running modules are currently rewriting their own attributes, keyed by
// module item. A module's always-on effects read its live attributes, not its
// declared ones, so an activation that self-assigns (the Assault Damage Control
// post-assigning resistanceMultiplier onto its own resonances) has to be visible
// to them or the whole active half of the module does nothing.
function collectEntityActiveSelfModifierEffectsByItemID(entity) {
  const effectsByItemID = new Map();
  for (const context of getEntityRuntimeActiveModuleContexts(entity)) {
    const moduleID = toInt(context && context.moduleItem && context.moduleItem.itemID, 0);
    const effectRecord = context && context.effectRecord;
    if (moduleID <= 0 || !effectRecord) {
      continue;
    }
    const selfModifies = (effectRecord.modifierInfo || []).some((modifierInfo) => (
      modifierInfo &&
      String(modifierInfo.domain || "") === "itemID" &&
      String(modifierInfo.func || "") === "ItemModifier"
    ));
    if (!selfModifies) {
      continue;
    }
    const existing = effectsByItemID.get(moduleID);
    if (existing) {
      existing.push(effectRecord);
    } else {
      effectsByItemID.set(moduleID, [effectRecord]);
    }
  }
  return effectsByItemID;
}

// Feed a Reactive Armor Hardener the damage its armour just took, per type.
// This is the module's only input: at the end of each cycle it ranks the four
// damage types by these totals and shifts resistance toward the ones on top.
function noteReactiveArmorHardenerDamage(targetEntity, damageResult) {
  if (
    !targetEntity ||
    !(targetEntity.activeModuleEffects instanceof Map) ||
    targetEntity.activeModuleEffects.size === 0 ||
    !damageResult ||
    !damageResult.data ||
    !Array.isArray(damageResult.data.perLayer)
  ) {
    return;
  }
  const armorLayer = damageResult.data.perLayer.find(
    (layer) => layer && layer.layer === "armor",
  );
  if (!armorLayer || !armorLayer.appliedRaw) {
    return;
  }
  const attributes =
    (targetEntity.passiveDerivedState && targetEntity.passiveDerivedState.attributes) || {};
  // Same declared order the module ranks by: EM, Explosive, Kinetic, Thermal.
  const [emID, explosiveID, kineticID, thermalID] =
    reactiveArmorHardenerRuntime.RESONANCE_ATTRIBUTE_IDS;
  const readResonance = (attributeID) => Math.max(
    0,
    toFiniteNumber(attributes[String(attributeID)] ?? attributes[attributeID], 1),
  );
  reactiveArmorHardenerRuntime.noteArmorDamageForReactiveHardener(
    targetEntity,
    armorLayer.appliedRaw,
    {
      em: readResonance(emID),
      explosive: readResonance(explosiveID),
      kinetic: readResonance(kineticID),
      thermal: readResonance(thermalID),
    },
  );
}

function resolveActiveShipModifierSourceAttributes(
  entity,
  activeModuleContext,
  activeModuleContexts,
  options = {},
) {
  const baseAttributes = buildEffectiveItemAttributeMap(
    activeModuleContext && activeModuleContext.moduleItem,
    activeModuleContext && activeModuleContext.chargeItem,
  );
  const effectID = toInt(
    activeModuleContext && activeModuleContext.effectRecord &&
      activeModuleContext.effectRecord.effectID,
    0,
  );
  // A Reactive Armor Hardener's resonances are not the module type's declared
  // 15% across the board — they are wherever this cycle's redistribution has
  // moved them, and they live on the effect state.
  if (effectID === reactiveArmorHardenerRuntime.EFFECT_ID_ADAPTIVE_ARMOR_HARDENER) {
    const resonanceOverrides =
      reactiveArmorHardenerRuntime.getReactiveArmorHardenerResonanceOverrides(
        activeModuleContext && activeModuleContext.effectState,
      );
    return resonanceOverrides
      ? { ...baseAttributes, ...resonanceOverrides }
      : baseAttributes;
  }

  // Every other running module projects its live Dogma graph map: its type
  // attributes after its charge, its overload, the pilot's skills and implants,
  // the hull's bonuses and the other fitted and running items, which is what the
  // client's Dogma reads when the effect lays the source on the ship. A
  // Laelaps's role bonus zeroes its bubble's signature penalty, a Black Ops
  // hull multiplies its cloak's velocity modifier, an overloaded Sensor
  // Booster projects its overloaded strength.
  const shipItem = options.shipItem || getEntityRuntimeShipItem(entity);
  const moduleID = toInt(
    activeModuleContext && activeModuleContext.moduleItem &&
      activeModuleContext.moduleItem.itemID,
    0,
  );
  if (!shipItem || moduleID <= 0) {
    return baseAttributes;
  }

  const sourceContexts = activeModuleContexts.filter((context) => (
    toInt(context && context.moduleItem && context.moduleItem.itemID, 0) !== moduleID ||
    Boolean(context && context.effectState && context.effectState.isOverload === true)
  ));
  return resolveGenericModuleAttributeOverrides(
    getShipEntityInventoryCharacterID(entity, 0),
    shipItem,
    activeModuleContext.moduleItem,
    activeModuleContext.chargeItem,
    {
      fittedItems: options.fittedItems || getEntityRuntimeFittedItems(entity),
      skillMap: options.skillMap || getEntityRuntimeSkillMap(entity),
      activeModuleContexts: sourceContexts,
      additionalLocationModifierSources:
        options.additionalLocationModifierSources ||
        collectEntityWormholeLocationModifierSources(entity),
      ...(options.evaluationContext ? { evaluationContext: options.evaluationContext } : {}),
    },
  ) || baseAttributes;
}

function collectEntityActiveShipAttributeModifierEntries(entity, nowMs = Date.now()) {
  const modifierEntries =
    require("../../services/homefront/homefrontHooks").weather.shipModifiers(
      entity,
    );
  // Authored Traffic Stop flight response: twice normal speed after player
  // aggression. Keeping this in Dogma preserves ordinary web interactions.
  if (
    entity.nativeNpc &&
    entity.homefrontTrafficFleeing &&
    ["civilian", "smuggler"].includes(entity.homefrontRole)
  ) {
    modifierEntries.push({
      modifiedAttributeID: 37,
      operation: 6,
      value: 100,
      stackingPenalized: false,
      modifierSourceKey: `homefront-traffic:${entity.itemID}`,
    });
  }
  modifierEntries.push(...require("../../services/seasons/eventHooks").fabricatorBonuses.shipModifiers(entity));
  modifierEntries.push(...require("../../services/observatoryFlashpoint/flashpointHooks").shipModifiers(entity));
  modifierEntries.push(...require("../../services/seasons/gallenteEventBonuses").shipModifiers(entity));
  modifierEntries.push(...require("../../services/incursion/incursionSystemEffects").shipModifiers(entity));
  if (entity.voidReplayElectrical) {
    modifierEntries.push(...require("../../services/activity/voidReplayWeather").shipModifiers(entity));
  }

  const shipItem = getEntityRuntimeShipItem(entity);
  const activeModuleContexts = getEntityRuntimeActiveModuleContexts(entity);
  // Every running module reads its live map from one graph of the fit, shared
  // across the rack (each map sets only its own module states).
  const hasActiveModules = activeModuleContexts.length > 0;
  const fittedItems = hasActiveModules ? getEntityRuntimeFittedItems(entity) : null;
  const skillMap = hasActiveModules ? getEntityRuntimeSkillMap(entity) : null;
  const additionalLocationModifierSources = hasActiveModules
    ? collectEntityWormholeLocationModifierSources(entity)
    : null;
  const evaluationContext = {};

  modifierEntries.push(
    ...wormholeEnvironmentRuntime.collectShipAttributeModifierEntriesForSystem(
      entity && entity.systemID,
    ),
  );
  const abyssalMgrService = getAbyssalMgrServiceModule();
  // Spawn-time weather summaries are replaced on every derived-state refresh.
  // Feed NPC weather through the same modifier pipeline as webs and repairs so
  // recomputing the hull preserves weather and composes it with live effects.
  if (
    entity && entity.nativeNpc === true &&
    abyssalMgrService &&
    typeof abyssalMgrService.collectAbyssalNpcShipAttributeModifierEntriesForEntity === "function"
  ) {
    modifierEntries.push(
      ...abyssalMgrService.collectAbyssalNpcShipAttributeModifierEntriesForEntity(entity),
    );
  }
  if (
    abyssalMgrService &&
    typeof abyssalMgrService.collectAbyssalShipAttributeModifierEntriesForShipID === "function"
  ) {
    modifierEntries.push(
      ...abyssalMgrService.collectAbyssalShipAttributeModifierEntriesForShipID(
        toInt(entity && entity.itemID, 0),
      ),
    );
  }

  for (const activeModuleContext of activeModuleContexts) {
    appendDirectModifierEntries(
      modifierEntries,
      resolveActiveShipModifierSourceAttributes(
        entity,
        activeModuleContext,
        activeModuleContexts,
        {
          shipItem,
          fittedItems,
          skillMap,
          additionalLocationModifierSources,
          evaluationContext,
        },
      ),
      [activeModuleContext.effectRecord],
      "fittedModule",
    );
  }

  if (shipItem) {
    modifierEntries.push(
      ...commandBurstRuntime.collectModifierEntriesForItem(
        entity,
        shipItem,
        nowMs,
      ),
    );
  }

  modifierEntries.push(
    ...hostileModuleRuntime.collectModifierEntriesForTarget(entity),
  );
  modifierEntries.push(
    ...assistanceModuleRuntime.collectModifierEntriesForTarget(entity),
  );

  return modifierEntries;
}

function collectEntityWormholeLocationModifierSources(entity) {
  const locationModifierSources = [
    ...require("../../services/homefront/homefrontHooks").weather.locationModifiers(entity),
    ...wormholeEnvironmentRuntime.getLocationModifierSourcesForSystem(
      entity && entity.systemID,
    ),
  ];
  const abyssalMgrService = getAbyssalMgrServiceModule();
  if (
    abyssalMgrService &&
    typeof abyssalMgrService.collectAbyssalLocationModifierSourcesForEntity === "function"
  ) {
    locationModifierSources.push(
      ...abyssalMgrService.collectAbyssalLocationModifierSourcesForEntity(entity),
    );
  }
  locationModifierSources.push(...require("../../services/seasons/eventHooks").fabricatorBonuses.moduleSources(entity));
  locationModifierSources.push(...require("../../services/observatoryFlashpoint/flashpointHooks").moduleSources(entity));
  locationModifierSources.push(...require("../../services/seasons/gallenteEventBonuses").moduleSources(entity));
  return locationModifierSources;
}
