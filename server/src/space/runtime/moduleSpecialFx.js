"use strict";

module.exports = {
  broadcastVortonCycleSpecialFx,
  buildGenericModuleSpecialFxGraphicInfo,
  buildSpecialFxDestinyUpdates,
  isEntityUsingAlternateSlimCategory,
  isEntityUsingNpcShipHardpointPresentation,
  resolveGenericModuleControlSpecialFxGuid,
  resolveGenericModuleSpecialFxGuid,
  splitSpecialFxGuids,
};

const runtimeEntryDirname = require("path").resolve(__dirname, "..");
const path = require("path");
const {
  buildCloakBallPresentationUpdates,
  buildCloakDeliveryPresentationUpdates,
  buildDamageStatePresentationUpdates,
  buildDbuffPresentationUpdates,
  buildOwnerUncloakPresentationUpdates,
  buildSingleSpecialFxPresentationUpdates,
  buildSlimItemPresentationUpdates,
  buildStructureLifecyclePresentationUpdates,
  buildTetherPresentationUpdates,
  buildUncloakDeliveryPresentationUpdates,
  createSpecialFxPayloadPresentation,
} = require(path.join(
  runtimeEntryDirname,
  "./destiny/presentation/specialFxPayloads.js",
));
const destiny = require(path.join(runtimeEntryDirname, "./destiny/index.js"));
const {
  buildWeaponModuleSnapshot,
  isChargeOptionalTurretWeapon,
  isMissileWeaponFamily,
  isTurretWeaponFamily,
  isVortonWeaponFamily,
  isTurretCycleWeaponFamily,
  isDefenderMissileWeaponSnapshot,
  resolveWeaponFamily,
  resolveWeaponSpecialFxGUID,
} = require(path.join(runtimeEntryDirname, "./combat/weaponDogma"));
const {
  CATEGORY_ENTITY,
} = require("./inventorySpaceEntity");
const {
  ATTRIBUTE_NPC_GFX_BOOSTER_ID,
  ATTRIBUTE_NPC_PROPULSION_GRAPHIC_ID,
} = require("./moduleAttributes");
const {
  getTypeDogmaAttributeValueByID,
} = require("./typeAttributeLookup");
const {
  ATTRIBUTE_DAMAGE_MULTIPLIER_BONUS_CURRENT,
  ATTRIBUTE_DAMAGE_MULTIPLIER_BONUS_MAX_TIMESTAMP,
  isPrecursorTurretFamily,
  initializePrecursorTurretEffectState,
  synchronizePrecursorTurretEffectState,
  advancePrecursorTurretSpool,
  resetPrecursorTurretSpool,
  buildPrecursorTurretGraphicInfo,
  buildTriglavianBeamGraphicInfo,
  applyPrecursorTurretSpoolToSnapshot,
} = require(path.join(runtimeEntryDirname, "./combat/precursorTurrets"));
const {
  roundNumber,
  toFiniteNumber,
  toInt,
} = require("../../common/numbers");
const {
  isOffensiveWeaponFamily,
} = require("./weaponSnapshot");

const VORTON_CHAIN_VISUAL_GUIDS = new Set([
  "effects.UpwellChainWeaponSmall",
  "effects.UpwellChainWeaponMedium",
  "effects.UpwellChainWeaponLarge",
]);

function splitSpecialFxGuids(guid, options = {}) {
  const normalizedGuid = String(guid || "").trim();
  if (!normalizedGuid) {
    return [];
  }
  const entries = normalizedGuid
    .split(",")
    .map((entry) => String(entry || "").trim())
    .filter(Boolean);
  if (options.preserveSpecialFxGuidOrder === true) {
    return entries;
  }
  if (entries.length > 1) {
    const attackModeIndex = entries.indexOf("effects.AttackMode");
    const trigIndex = entries.indexOf("effects.TriglavianBeam");
    if (attackModeIndex >= 0 && trigIndex >= 0 && attackModeIndex > trigIndex) {
      const reordered = [...entries];
      reordered.splice(attackModeIndex, 1);
      reordered.splice(trigIndex, 0, "effects.AttackMode");
      return reordered;
    }
  }
  return entries;
}

function resolveGenericModuleSpecialFxGuid(effectRecord, options = {}) {
  const capturedNpcGuid = String(
    options.moduleItem && options.moduleItem.npcSpecialFxGuid || "",
  ).trim();
  if (capturedNpcGuid) {
    return capturedNpcGuid;
  }

  const weaponGuid =
    (
      options.weaponSnapshot &&
      typeof options.weaponSnapshot.effectGUID === "string" &&
      options.weaponSnapshot.effectGUID
    ) ||
    resolveWeaponSpecialFxGUID({
      family: options.weaponFamily,
      moduleItem: options.moduleItem,
      chargeItem: options.chargeItem,
      activationEffect: effectRecord,
    }) ||
    "";
  if (weaponGuid) {
    return weaponGuid;
  }

  return String(effectRecord && effectRecord.guid || "");
}

function resolveGenericModuleControlSpecialFxGuid(effectState) {
  const guid = String(effectState && effectState.guid || "");
  if (!isVortonWeaponFamily(effectState && effectState.weaponFamily)) {
    return guid;
  }
  // Chain visuals have their own one-shot lifetime. A terminal Stop can run
  // before the client's queued Shoot, suppressing the shot and orphaning arcs.
  // Start/replacement is explicit; terminal deactivation stops only control FX.
  return splitSpecialFxGuids(guid)
    .filter((entry) => !VORTON_CHAIN_VISUAL_GUIDS.has(entry))
    .join(",");
}

function buildGenericModuleSpecialFxGraphicInfo(effectState) {
  if (effectState && effectState.essFieldVisual === true) {
    return { range: effectState.essFieldRadiusMeters };
  }
  // effects/EMPWave.py Prepare reads graphicInfo.graphicID when graphicInfo is
  // not None, and takes the wave's radius from the module type's
  // empFieldRange. Any other KeyVal raises AttributeError there, the wave never
  // loads, and its Stop then fails with "ShipEffect: no effect defined".
  if (effectState && effectState.smartbombEffect === true) {
    return null;
  }

  if (effectState && effectState.pointDefenseEffect === true) {
    const graphicInfo =
      effectState.pointDefenseGraphicInfo &&
      typeof effectState.pointDefenseGraphicInfo === "object"
        ? { ...effectState.pointDefenseGraphicInfo }
        : {};
    if (!Object.prototype.hasOwnProperty.call(graphicInfo, "candidateTypeListId")) {
      graphicInfo.candidateTypeListId = -1;
    }
    if (!Object.prototype.hasOwnProperty.call(graphicInfo, "trackTargets")) {
      graphicInfo.trackTargets = false;
    }
    if (
      !Object.prototype.hasOwnProperty.call(graphicInfo, "hitRange") &&
      toFiniteNumber(effectState.pointDefenseRangeMeters, 0) > 0
    ) {
      graphicInfo.hitRange = roundNumber(effectState.pointDefenseRangeMeters, 3);
    }
    return graphicInfo;
  }

  // effects/turrets.py#ChainWeaponEffect reads graphicInfo['targets'] and logs
  // "No 'targets' in graphic info... no additional targets used" without it,
  // then draws primary -> targets[0] -> targets[1] ... in the order given. Ship
  // the arc victims even when the list is empty, so the client takes the quiet
  // "no arcs this shot" branch instead of the error branch.
  if (effectState && isVortonWeaponFamily(effectState.weaponFamily)) {
    return {
      targets: Array.isArray(effectState.vortonArcTargetIDs)
        ? effectState.vortonArcTargetIDs.map((targetID) => toInt(targetID, 0))
          .filter((targetID) => targetID > 0)
        : [],
    };
  }

  // A Mutadaptive Remote Armor Repairer plays effects.TriglavianBeam, the
  // same client class as a disintegrator, and that class indexes
  // graphicInfo['mulitplierBonusPerCycle'] and ['multiplierBonusMax']. With
  // None the client raises TypeError and draws no beam. The beam takes the
  // repair ramp the server already applies; repairers with no ramp keep None.
  if (effectState && toFiniteNumber(effectState.assistanceRepairSpoolMax, 0) > 0) {
    return buildTriglavianBeamGraphicInfo(
      effectState.assistanceRepairSpoolPerCycle,
      effectState.assistanceRepairSpoolMax,
    );
  }

  return buildPrecursorTurretGraphicInfo(effectState);
}

function broadcastVortonCycleSpecialFx(scene, entity, effectState, specialFxOptions = {}) {
  if (
    !scene ||
    typeof scene.broadcastSpecialFx !== "function" ||
    !entity ||
    !effectState ||
    !isVortonWeaponFamily(effectState.weaponFamily) ||
    effectState.suppressStartSpecialFx === true
  ) {
    return;
  }

  const options = {
    moduleID: effectState.moduleID,
    moduleTypeID: effectState.typeID,
    targetID: effectState.targetID || null,
    chargeTypeID: effectState.chargeTypeID || null,
    weaponFamily: effectState.weaponFamily,
    isOffensive: true,
    duration: effectState.durationMs,
    ...specialFxOptions,
    repeat: 0,
    graphicInfo: buildGenericModuleSpecialFxGraphicInfo(effectState),
  };
  for (const guid of splitSpecialFxGuids(effectState.guid)) {
    if (!VORTON_CHAIN_VISUAL_GUIDS.has(guid)) {
      continue;
    }
    // ChainWeaponEffect reads its targets only in the constructor. A stop
    // removes the old instance so the next shot can use the current arc list.
    if (effectState.suppressStopSpecialFx !== true) {
      scene.broadcastSpecialFx(entity.itemID, guid, {
        ...options,
        start: false,
        active: false,
      }, entity);
    }
    scene.broadcastSpecialFx(entity.itemID, guid, {
      ...options,
      start: true,
      active: true,
    }, entity);
  }
}

function isEntityUsingAlternateSlimCategory(entity) {
  if (!entity || entity.kind !== "ship") {
    return false;
  }

  const categoryID = toInt(entity.categoryID, 0);
  const slimCategoryID = toInt(
    entity.slimCategoryID,
    categoryID,
  );
  return categoryID > 0 && slimCategoryID > 0 && slimCategoryID !== categoryID;
}

// Which key the client will have filed this hull's turret sets under.
//
// The V24 client has two turret-fitting paths and they disagree about the key:
//
//   EntityShip.FitHardpoints  one turret set from the hull's gfxTurretID
//                             attribute, stored as modules[shipID]
//   TurretSet.FitTurrets      one set per slimItem.modules tuple, stored as
//                             modules[<fitted module itemID>]
//
// `turrets.StandardWeapon` then does `shipBall.modules.get(trigger.moduleID)`,
// so an FX broadcast that keys the wrong one finds nothing, logs "Turret not
// fitted on shipID will retry" and draws no turret, no tracking and no
// projectile -- while the server happily goes on applying damage. Which path
// runs is decided by the *presented* category: 11 is EntityShip, anything else
// is a PlayerShip that reads slimItem.modules.
//
// Alliance-war hulls are the case that made this matter. They are real player
// battleships (category 6) flown by native NPCs with real fitted guns, so the
// client fits their turrets by module itemID while this predicate was re-keying
// every native NPC's FX onto the hull. Twenty battleships traded damage on one
// grid with nothing visibly firing.
//
// The no-modules clause is the other half of FitTurrets: with an empty
// slimItem.modules it falls back to the hull's gfxTurretID and keys that by
// shipID, which is the hull-keyed shape again.
function isEntityUsingNpcShipHardpointPresentation(entity) {
  if (!entity || entity.kind !== "ship") {
    return false;
  }
  if (
    entity.nativeNpc !== true &&
    entity.nativeNpcOccupied !== true &&
    !isEntityUsingAlternateSlimCategory(entity)
  ) {
    return false;
  }

  const presentedCategoryID = toInt(
    entity.slimCategoryID,
    toInt(entity.categoryID, 0),
  );
  if (presentedCategoryID === CATEGORY_ENTITY) {
    return true;
  }
  return !(Array.isArray(entity.modules) && entity.modules.length > 0);
}

function resolveNpcShipKeyedSpecialFxOptions(
  visibilityEntity,
  shipKeyedOptions = {},
  originalOptions = {},
  guid = null,
) {
  if (
    !isEntityUsingNpcShipHardpointPresentation(visibilityEntity) ||
    originalOptions.useFittedModuleSpecialFxBinding === true
  ) {
    return null;
  }

  const entityTypeID = toInt(visibilityEntity.typeID, 0);
  const originalModuleTypeID = toInt(originalOptions.moduleTypeID, 0);
  const weaponFamily = String(originalOptions.weaponFamily || "").trim();
  const normalizedGuid = String(
    guid ||
    originalOptions.effectGuid ||
    "",
  ).trim().toLowerCase();
  let graphicInfo = shipKeyedOptions.graphicInfo;

  if (graphicInfo === undefined || graphicInfo === null) {
    if (isTurretWeaponFamily(weaponFamily) || isMissileWeaponFamily(weaponFamily)) {
      // Nothing. This used to send the fitted module type here, on the theory
      // that graphicInfo picks the hardpoint model -- it does not. Both client
      // turret paths (EntityShip.FitHardpoints off gfxTurretID, and
      // TurretSet.FitTurrets off slimItem.modules) choose the model themselves
      // and never read graphicInfo. What the client does do with it is
      // `ABILITY_SLOT_ID_KEY in trigger.graphicInfo` in StandardWeapon.__init__,
      // which raises TypeError on a bare int and drops the effect before a
      // single turret is looked up. Same crash the NPC mining beam had
      // (docs/changelog/npc-module-fx-graphicinfo.md); this is the combat half.
      // A caller that has a real dict to send -- vorton arc targets, precursor
      // spool -- has already set it above and is left alone.
      graphicInfo = null;
    } else if (
      normalizedGuid === "effects.shieldboosting" ||
      normalizedGuid === "effects.armorrepair" ||
      normalizedGuid === "effects.armorrepairforentities" ||
      normalizedGuid === "effects.warpscramble"
    ) {
      graphicInfo = toInt(
        getTypeDogmaAttributeValueByID(
          entityTypeID,
          ATTRIBUTE_NPC_GFX_BOOSTER_ID,
          0,
        ),
        0,
      ) || null;
    } else if (
      normalizedGuid === "effects.afterburner" ||
      normalizedGuid === "effects.microwarpdrive"
    ) {
      graphicInfo = toInt(
        getTypeDogmaAttributeValueByID(
          entityTypeID,
          ATTRIBUTE_NPC_PROPULSION_GRAPHIC_ID,
          0,
        ),
        0,
      ) || null;
    } else if (
      originalModuleTypeID > 0 &&
      originalModuleTypeID !== entityTypeID
    ) {
      // Remote assistance, EWAR, and other authored fitted modules also need a
      // concrete graphic type once EntityShip presentation replaces their
      // moduleTypeID with the NPC hull type.
      graphicInfo = originalModuleTypeID;
    }
  }

  return {
    // EntityShip effects use the NPC hull type as moduleTypeID. The actual
    // fitted turret/launcher type belongs in graphicInfo, where the client FX
    // sequencer resolves and mounts the visible hardpoint model.
    moduleTypeID: entityTypeID || originalModuleTypeID || null,
    graphicInfo,
  };
}

const {
  buildSpecialFxPayloadsForEntity,
  resolveSpecialFxOptionsForEntity,
} = createSpecialFxPayloadPresentation({
  destiny,
  isEntityUsingNpcShipHardpointPresentation,
  isOffensiveWeaponFamily,
  resolveSpecialFxOptionsForGuid: (guid, options) => (
    isVortonWeaponFamily(options.weaponFamily) &&
    VORTON_CHAIN_VISUAL_GUIDS.has(guid)
      ? { ...options, repeat: 0 }
      : options
  ),
  // LU: a caller can ask for the fitted-module binding (a native NPC in a real
  // player hull), and the NPC hull-keyed options are resolved below.
  shouldUseShipKeyedSpecialFxModuleBinding: (visibilityEntity, options = {}) => (
    options.useFittedModuleSpecialFxBinding !== true &&
    isEntityUsingNpcShipHardpointPresentation(visibilityEntity)
  ),
  resolveShipKeyedSpecialFxOptions: resolveNpcShipKeyedSpecialFxOptions,
  splitSpecialFxGuids,
});

function buildSpecialFxDestinyUpdates(
  entityID,
  guid,
  specialFxOptions,
  stamp,
  includeStopInSameUpdate = false,
) {
  return buildSingleSpecialFxPresentationUpdates({
    stamp,
    entityID,
    guid,
    specialFxOptions,
    includeStopInSameUpdate,
  });
}

Object.assign(module.exports, {
  buildSpecialFxPayloadsForEntity,
  resolveSpecialFxOptionsForEntity,
});
