"use strict";

const path = require("path");

// The four NPC module lanes -- guns, EWAR, remote repair, self -- and the
// friendly selection the repair lane needs, lifted out of npcBehaviorLoop.js to
// sit beside the coordinator that dispatches them. Every one reaches its scene
// through npcScenePort, so a lane can be flown against a fixture grid with no
// world behind it.
//
// This is deliberately NOT required by npcCombatExecution: the lanes pull the
// whole fitting and dogma graph in through npcEquipment, and the coordinator's
// single require of npcScenePort is what keeps it in the fast lane. The
// behaviour loop builds both and hands this one to that one.
const log = require(path.join(__dirname, "../../utils/logger"));
const tickProfiler = require(path.join(__dirname, "../tickProfiler"));
const { getNpcCombatPort } = require(path.join(__dirname, "./npcScenePort"));
const {
  getNpcWeaponModules,
  getNpcLoadedChargeForModule,
  getNpcWeaponBankGroupForModule,
  getNpcHostileModules,
  getNpcAssistanceModules,
  getNpcSelfModules,
  estimateNpcAssistanceEffectiveRange,
  estimateNpcHostileEffectiveRange,
  estimateNpcWeaponEffectiveRange,
  getNpcEntityMissileWeaponSource,
  getNpcEntityAttackDelayMs,
} = require(path.join(__dirname, "./npcEquipment"));
const {
  logNpcCombatDebug,
  summarizeNpcCombatEntity,
  summarizeNpcCombatModule,
} = require(path.join(__dirname, "./npcCombatDebug"));
const {
  getControllerByEntityID,
} = require(path.join(__dirname, "./npcRegistry"));
const {
  canEntitiesInteractLocally,
} = require(path.join(__dirname, "../destiny/identity/interactionScope"));
const {
  ENTITY_TYPE,
} = require(path.join(__dirname, "../entityConstants"));
const pirateHuntEquipment = require(path.join(__dirname, "./pirateHuntEquipment"));
const npcTackle = require(path.join(__dirname, "./npcTackle"));
const npcFightFlying = require(path.join(__dirname, "./npcFightFlying"));
const { engagementTiming, applies: usesEngagementTiming, defenseClientID } =
  require("../../_secondary/livingCombatPilots/engagementTiming");
const { random } = require(path.join(__dirname, "../../common/random"));

// LU pilot brain (_secondary/pilotBrain): on a governed hull of an opted-in operator kind the
// brain runs the fitted repairers, boosters and hardeners. The self lane and the leaving-combat
// sweep leave those alone, as the propulsion lanes do, or every think would cut the cycle the
// brain started (an armor repair lands only at its cycle end). null for every other hull.
let pilotBrainBinding;
function pilotBrainOwnedModuleIDs(entity) {
  if (pilotBrainBinding === undefined) {
    try {
      pilotBrainBinding = require(path.join(__dirname, "../../_secondary/pilotBrain/engineBinding"));
    } catch (_) {
      pilotBrainBinding = null;
    }
  }
  if (!pilotBrainBinding) return null;
  try {
    return pilotBrainBinding.ownedModuleIDs(entity);
  } catch (_) {
    return null;
  }
}

const NPC_INITIAL_MODULE_CYCLE_SPREAD_MS = 5000;

// Called before fitting/dogma work. The same actual-controller slot is read by
// execution, the central launcher and the drone attack/assignment boundaries.
function readOpening(scene, entity, target, port) {
  const controller = getControllerByEntityID(entity && entity.itemID);
  const timed = usesEngagementTiming(entity, controller);
  if (!timed) return { timed: false, record: null, now: 0 };
  const now = port.simTime();
  // Reject a retired entity before reading the current registry controller.
  // Otherwise old A can erase the actual replacement B at the same item ID.
  if (scene.getEntityByID(entity.itemID) !== entity) return { timed, record: null, now };
  const record = engagementTiming.read(controller, entity, {
    sceneKey: port.sceneKey(), nowMs: now,
    current: Boolean(controller && scene.getEntityByID(entity.itemID) === entity &&
      !entity.destroyed && !entity.destroying),
  });
  // H keeps queued warps on the scene; WARP mode also includes alignment.
  const ownWarp = String(entity.mode || "").toUpperCase() === "WARP" ||
    Boolean(scene.hasQueuedWarpOrder?.(entity));
  if (!canEntitiesInteractLocally(entity, target) || ownWarp) {
    engagementTiming.cancel(controller, ownWarp ? undefined : Number(target && target.itemID));
    return { timed, record: null, now };
  }
  const selectedID = Number(controller && (controller.currentTargetID || controller.preferredTargetID));
  if (!record || selectedID !== Number(target && target.itemID) ||
      !port.targets(entity).includes(target.itemID)) return { timed, record: null, now };
  const intent = require("./npcOrders").resolveOrderIntent(controller.manualOrder, controller.behaviorOverrides);
  const authority = require("./npcCombatExecution").readLivingDefenseAuthority(
    scene, entity, controller, record, intent, target, now);
  // The current native operation may continue, with the same tuple and true
  // parent locks; this reply cannot mint or renew a voluntary defense window.
  const clientID = defenseClientID(authority);
  // The final lanes must revoke the same ended receipt before ordinary or
  // completed-phase selection. A distinct ordinary command keeps its own gates.
  if (clientID < 0 || (record.nativeStayStage >= 2 && record.nativeCommandID ===
      String(controller.manualOrder && controller.manualOrder.orderID || "")))
    return { timed, record: null, now };
  return { timed, record: engagementTiming.select(record, target.itemID, clientID > 0, clientID,
    String(controller.manualOrder && controller.manualOrder.orderID || "")), now };
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function getNpcInitialModuleCycleDelayMs(entity, moduleItem, salt = 0) {
  if (
    moduleItem &&
    (
      moduleItem.npcSyntheticHullWeapon === true ||
      moduleItem.npcCapitalHullDamageAuthority === true
    )
  ) {
    const entityDelayMs = getNpcEntityAttackDelayMs(entity, salt, 0);
    if (entityDelayMs > 0) {
      return entityDelayMs;
    }
  }

  const entityID = toPositiveInt(entity && entity.itemID, 0);
  const moduleID = toPositiveInt(moduleItem && moduleItem.itemID, 0);
  const seed = (
    (entityID * 31) +
    (moduleID * 17) +
    (toPositiveInt(salt, 0) * 13)
  ) >>> 0;
  return 25 + (seed % NPC_INITIAL_MODULE_CYCLE_SPREAD_MS);
}

const NPC_ENTITY_MISSILE_EFFECT_NAME = "missileLaunchingForEntity";

// These entity-missile special-FX helpers live in modules that transitively
// require the NPC combat graph (weaponDogma -> npcCapabilityResolver -> ... ->
// npcAnchorRelevance), which requires back into the behaviour loop that builds
// these lanes. Requiring them at load time reorders that cycle, so
// npcAnchorRelevance captures npcCombatDormancy's exports before they exist and
// SelectCharacterID later throws entering space. Resolve them lazily on first
// use, once the module graph is fully initialised.
let entityMissileFxDeps = null;
function getEntityMissileFxDeps() {
  if (entityMissileFxDeps === null) {
    entityMissileFxDeps = {
      resolveSpecialFxRepeatCount: require(
        path.join(__dirname, "../runtime/activeModuleSpecialFx"),
      ).resolveSpecialFxRepeatCount,
      resolveWeaponSpecialFxGUID: require(
        path.join(__dirname, "../combat/weaponDogma"),
      ).resolveWeaponSpecialFxGUID,
    };
  }
  return entityMissileFxDeps;
}

function getNpcEntityMissileWeaponEffectKey(entity) {
  // Entity-missile rats fire from the ship hull, not a fitted launcher, so the
  // offensive weapon effect is stored under a synthetic slot key. It is negative
  // so the module-lifecycle machinery ignores it (as it does synthetic
  // propulsion): the "unfit module" cull, warp-start deactivation and the
  // session-less finalizers all skip moduleID <= 0. Offset by one from the
  // synthetic propulsion slot (-shipID) so the two never share a key.
  return -Math.max(1, toPositiveInt(entity && entity.itemID, 0)) - 1;
}

// The start (red box up) and stop (red box down) broadcasts carry the same
// ship-keyed NPC hardpoint presentation; only start/active and the repeat count
// differ. One builder for both mirrors the propulsion path's shared
// buildNpcSyntheticPropulsionFxOptions and keeps the two from drifting.
function buildNpcEntityMissileOffensiveFxOptions(entity, effectState, active) {
  const {
    resolveSpecialFxRepeatCount,
  } = getEntityMissileFxDeps();
  return {
    moduleID: toPositiveInt(entity.itemID, 0),
    moduleTypeID: toPositiveInt(effectState.typeID, 0),
    targetID: toPositiveInt(effectState.targetID, 0) || null,
    chargeTypeID: toPositiveInt(effectState.chargeTypeID, 0) || null,
    weaponFamily: "missileLauncher",
    isOffensive: true,
    start: active,
    active,
    duration: Math.max(1, toFiniteNumber(effectState.durationMs, 1000)),
    ...(active ? { repeat: resolveSpecialFxRepeatCount(effectState) } : {}),
  };
}

// A fitted launcher red-boxes its victim and registers as an FoF aggressor
// through its offensive effectState + OnSpecialFX. Entity-missile rats have no
// fitted module, so mirror that here: hold one offensive effect keyed to the
// current victim while the rat is firing at it. The effect never schedules a
// server cycle (nextCycleAtMs is pinned to the far future) — the behaviour loop
// is the sole firing path, and a real cycle boundary would make the tick weapon
// cycler double-fire the launcher. `forceFreshAcquireSpecialFxReplay` re-emits
// the offensive FX to a client that acquires the rat mid-fight (AddBalls
// fresh-acquire and SetState re-sync), so the red box is not limited to whoever
// was on grid for the first shot — the same replay override hostile/jammer/
// tractor effects use.
function ensureNpcEntityMissileOffensiveEffect(scene, entity, target, weaponSource, now) {
  if (!scene || !entity || !target || !weaponSource) {
    return;
  }
  if (!(entity.activeModuleEffects instanceof Map)) {
    entity.activeModuleEffects = new Map();
  }
  const victimID = toPositiveInt(target.itemID, 0);
  if (victimID <= 0) {
    return;
  }
  const moduleID = getNpcEntityMissileWeaponEffectKey(entity);
  const durationMs = Math.max(1, toFiniteNumber(weaponSource.durationMs, 1000));
  const existing = entity.activeModuleEffects.get(moduleID) || null;
  if (existing && existing.npcEntityMissileWeapon === true) {
    if (toPositiveInt(existing.targetID, 0) === victimID) {
      // Same sustained launcher, same victim: the start FX already went out and
      // the red box is up. A running module does not re-broadcast per shot, so
      // only refresh the cycle length reported to the client.
      existing.durationMs = durationMs;
      return;
    }
    // Retargeted onto a new victim: drop the effect (and red box) aimed at the
    // previous one before opening on the new target, exactly as a fitted
    // launcher deactivates on retarget.
    clearNpcEntityMissileOffensiveEffect(scene, entity);
  }
  const { resolveWeaponSpecialFxGUID } = getEntityMissileFxDeps();
  const guid =
    resolveWeaponSpecialFxGUID({
      family: "missileLauncher",
      chargeItem: {
        groupID: toPositiveInt(weaponSource.chargeGroupID, 0),
      },
    }) || "effects.MissileDeployment";
  const effectState = {
    moduleID,
    effectName: NPC_ENTITY_MISSILE_EFFECT_NAME,
    groupID: 0,
    typeID: toPositiveInt(entity.typeID, 0),
    startedAtMs: now,
    durationMs,
    nextCycleAtMs: Number.MAX_SAFE_INTEGER,
    capNeed: 0,
    guid,
    repeat: null,
    consequenceDelivery: "continuous",
    deactivationRequestedAtMs: 0,
    deactivateAtMs: 0,
    stopReason: null,
    weaponFamily: "missileLauncher",
    targetID: victimID,
    chargeTypeID: toPositiveInt(weaponSource.chargeTypeID, 0),
    isOffensive: true,
    forceFreshAcquireSpecialFxReplay: true,
    npcEntityMissileWeapon: true,
  };
  entity.activeModuleEffects.set(moduleID, effectState);
  require("../../services/security/crimewatchState").beginModuleCombatActivity(
    scene, entity, target, effectState,
  );
  if (!effectState.guid) {
    return;
  }
  scene.broadcastSpecialFx(
    entity.itemID,
    effectState.guid,
    buildNpcEntityMissileOffensiveFxOptions(entity, effectState, true),
    entity,
  );
}

function clearNpcEntityMissileOffensiveEffect(scene, entity) {
  if (!scene || !entity || !(entity.activeModuleEffects instanceof Map)) {
    return;
  }
  // The effect lives under a single deterministic key, so look it up directly
  // rather than scanning a copy of the whole effects Map every tick.
  const moduleID = getNpcEntityMissileWeaponEffectKey(entity);
  const effectState = entity.activeModuleEffects.get(moduleID);
  if (!effectState || effectState.npcEntityMissileWeapon !== true) {
    return;
  }
  entity.activeModuleEffects.delete(moduleID);
  require("../../services/security/crimewatchState").endModuleCombatActivity(effectState);
  if (!effectState.guid) {
    return;
  }
  scene.broadcastSpecialFx(
    entity.itemID,
    effectState.guid,
    buildNpcEntityMissileOffensiveFxOptions(entity, effectState, false),
    entity,
  );
}

function isRemoteShieldAssistanceModule(entry) {
  return String(entry && entry.definition && entry.definition.family || "") === "remoteShield";
}

function getNpcRemoteShieldLifecycleState(controller) {
  if (!controller || typeof controller !== "object") {
    return null;
  }
  if (
    !controller._npcRemoteShieldRepairLifecycle ||
    typeof controller._npcRemoteShieldRepairLifecycle !== "object"
  ) {
    controller._npcRemoteShieldRepairLifecycle = {
      discoverySignature: null,
      modules: Object.create(null),
    };
  }
  if (
    !controller._npcRemoteShieldRepairLifecycle.modules ||
    typeof controller._npcRemoteShieldRepairLifecycle.modules !== "object"
  ) {
    controller._npcRemoteShieldRepairLifecycle.modules = Object.create(null);
  }
  return controller._npcRemoteShieldRepairLifecycle;
}

function getNpcRemoteShieldModuleLifecycle(controller, moduleItem) {
  const state = getNpcRemoteShieldLifecycleState(controller);
  if (!state) {
    return null;
  }
  const moduleID = toPositiveInt(moduleItem && moduleItem.itemID, 0);
  const key = String(moduleID);
  if (!state.modules[key]) {
    state.modules[key] = {
      targetSignature: null,
      rejectionSignature: null,
      activationSignature: null,
    };
  }
  return state.modules[key];
}

function getNpcRemoteShieldAbsoluteHp(entity) {
  const capacity = Math.max(0, toFiniteNumber(entity && entity.shieldCapacity, 0));
  const ratio = Math.min(
    1,
    Math.max(
      0,
      toFiniteNumber(entity && entity.conditionState && entity.conditionState.shieldCharge, 1),
    ),
  );
  return Number((capacity * ratio).toFixed(6));
}

function logNpcRemoteShieldTargetRejected(
  controller,
  entity,
  moduleItem,
  rejection = null,
) {
  const lifecycle = getNpcRemoteShieldModuleLifecycle(controller, moduleItem);
  const target = rejection && rejection.target || null;
  const reason = String(rejection && rejection.reason || "no_eligible_target");
  const targetID = toPositiveInt(target && target.itemID, 0);
  const signature = `${reason}:${targetID}`;
  if (!lifecycle || lifecycle.rejectionSignature === signature) {
    return;
  }
  lifecycle.rejectionSignature = signature;
  lifecycle.targetSignature = null;
  log.debug(
    `[NpcRemoteShieldRepair] phase=target-rejected ` +
      `source=${toPositiveInt(entity && entity.itemID, 0)} ` +
      `sourceType=${toPositiveInt(entity && entity.typeID, 0)} ` +
      `target=${targetID} targetType=${toPositiveInt(target && target.typeID, 0)} ` +
      `effectID=${toPositiveInt(moduleItem && moduleItem.npcEffectID, 0)} ` +
      `moduleID=${toPositiveInt(moduleItem && moduleItem.itemID, 0)} ` +
      `distance=${rejection ? Math.round(toFiniteNumber(rejection.distanceMeters, -1)) : -1} ` +
      `reason=${reason}`,
  );
}

function resolveNpcAssistanceFactionID(entity) {
  return toPositiveInt(
    entity && entity.factionID,
    toPositiveInt(entity && entity.warFactionID, 0),
  );
}

// The answers a lane cannot reach for itself: surface geometry, actor
// classification and (261115.2, flashpoint assistance) combat friendliness, all
// of which the behaviour loop owns.
function createNpcModuleLanes({ getSurfaceDistance, resolveCombatActorClass, isFriendlyCombatTarget }) {
  function resolveNpcAssistanceNeedRatio(target, family) {
    if (!target || (target.kind !== "ship" && target.homefrontRole !== "array")) {
      return 0;
    }

    const conditionState =
      target.conditionState && typeof target.conditionState === "object"
        ? target.conditionState
        : {};
    const normalizedFamily = String(family || "").trim().toLowerCase();
    if (normalizedFamily === "remoteshield") {
      const shieldChargeRatio = Math.min(
        1,
        Math.max(0, toFiniteNumber(conditionState.shieldCharge, 1)),
      );
      return 1 - shieldChargeRatio;
    }
    if (normalizedFamily === "remotearmor") {
      return Math.min(
        1,
        Math.max(0, toFiniteNumber(conditionState.armorDamage, 0)),
      );
    }
    if (normalizedFamily === "remotehull") {
      return Math.min(
        1,
        Math.max(0, toFiniteNumber(conditionState.damage, 0)),
      );
    }
    if (normalizedFamily === "remotecapacitor") {
      const capacitorChargeRatio = Math.min(
        1,
        Math.max(
          0,
          toFiniteNumber(
            target.capacitorChargeRatio,
            target.passiveDerivedState && target.passiveDerivedState.capacitorChargeRatio,
          ),
        ),
      );
      return 1 - capacitorChargeRatio;
    }
    return 0;
  }

  function isFriendlyNpcAssistanceTarget(entity, target, sourceController = null) {
    if (
      !entity ||
      !target ||
      entity.itemID === target.itemID ||
      target.destroyed === true ||
      target.destroying === true ||
      target.destructionState === "destroyed" ||
      target.destructionState === "destroying" ||
      resolveCombatActorClass(entity) !== ENTITY_TYPE.NPC ||
      resolveCombatActorClass(target) !== ENTITY_TYPE.NPC ||
      !canEntitiesInteractLocally(entity, target)
    ) {
      return false;
    }

    if (entity.homefrontKey) {
      if (target.dungeonSiteInstanceID !== entity.dungeonSiteInstanceID)
        return false;
      if (entity.homefrontRole === "batterySupport")
        return target.homefrontRole === "array";
      if (["protected", "dread", "array"].includes(target.homefrontRole))
        return false;
    }
    // 261115.2: a flashpoint NPC assists only its own site's allies.
    if (entity.flashpointKey) {
      return Boolean(target.flashpointKey && Number(entity.flashpointInstanceID) > 0 &&
        Number(entity.flashpointInstanceID) === Number(target.flashpointInstanceID) &&
        typeof isFriendlyCombatTarget === "function" && isFriendlyCombatTarget(entity, target));
    }
    const resolvedSourceController = sourceController || getControllerByEntityID(
      toPositiveInt(entity && entity.itemID, 0),
    );
    const targetController = getControllerByEntityID(
      toPositiveInt(target && target.itemID, 0),
    );
    const sourceOperatorKind = String(
      resolvedSourceController && resolvedSourceController.operatorKind || "",
    ).trim();
    const targetOperatorKind = String(
      targetController && targetController.operatorKind || "",
    ).trim();
    if (sourceOperatorKind && targetOperatorKind) {
      return sourceOperatorKind === targetOperatorKind;
    }

    // Native NPC presentation exposes the authored profile faction through the
    // EVE slim-item field `warFactionID`. Hand-built fixtures historically used
    // `factionID`, so accept both identities without weakening faction equality.
    const sourceFactionID = resolveNpcAssistanceFactionID(entity);
    const targetFactionID = resolveNpcAssistanceFactionID(target);
    if (sourceFactionID > 0 && sourceFactionID === targetFactionID) {
      return true;
    }

    const sourceCorporationID = toPositiveInt(entity && entity.corporationID, 0);
    const targetCorporationID = toPositiveInt(target && target.corporationID, 0);
    return sourceCorporationID > 0 && sourceCorporationID === targetCorporationID;
  }

  // The friendly a repair order named, if it is still a friendly this hull can
  // help with this module family from where it is. Null means "the order names
  // nobody usable", which is the signal to fall back to nearest-in-need.
  //
  // Until the repair order existed there was no way to ask this question: the
  // assistance lane picked whoever was nearest and worst off, and an FC calling
  // "rep the Guardian" had no channel that reached it.
  function resolvePreferredAssistanceTarget(
    scene,
    entity,
    controller,
    family,
    maxRangeMeters,
    preferredTargetID,
  ) {
    const normalizedID = toPositiveInt(preferredTargetID, 0);
    if (!scene || !normalizedID || normalizedID === toPositiveInt(entity && entity.itemID, 0)) {
      return null;
    }
    const preferred = getNpcCombatPort(scene).entity(normalizedID);
    if (!preferred || !isFriendlyNpcAssistanceTarget(entity, preferred, controller)) {
      return null;
    }
    if (resolveNpcAssistanceNeedRatio(preferred, family) <= 0) {
      return null;
    }
    const normalizedRange = Math.max(0, toFiniteNumber(maxRangeMeters, 0));
    if (normalizedRange > 0 && getSurfaceDistance(entity, preferred) > normalizedRange + 1) {
      return null;
    }
    return preferred;
  }

  function logNpcRemoteShieldTarget(controller, entity, moduleItem, target) {
    const lifecycle = getNpcRemoteShieldModuleLifecycle(controller, moduleItem);
    const targetID = toPositiveInt(target && target.itemID, 0);
    const signature = String(targetID);
    if (!lifecycle || lifecycle.targetSignature === signature) {
      return;
    }
    lifecycle.targetSignature = signature;
    lifecycle.rejectionSignature = null;
    log.debug(
      `[NpcRemoteShieldRepair] phase=target source=${toPositiveInt(entity && entity.itemID, 0)} ` +
        `sourceType=${toPositiveInt(entity && entity.typeID, 0)} target=${targetID} ` +
        `targetType=${toPositiveInt(target && target.typeID, 0)} ` +
        `effectID=${toPositiveInt(moduleItem && moduleItem.npcEffectID, 0)} ` +
        `moduleID=${toPositiveInt(moduleItem && moduleItem.itemID, 0)} ` +
        `distance=${Math.round(getSurfaceDistance(entity, target))} ` +
        `shieldBefore=${getNpcRemoteShieldAbsoluteHp(target)} eligible=true`,
    );
  }

  function resolveNpcAssistanceTargetRejection(
    entity,
    target,
    controller,
    family,
    maxRangeMeters,
  ) {
    if (!target || target.itemID === entity.itemID) {
      return "self_or_missing";
    }
    if (
      target.destroyed === true ||
      target.destroying === true ||
      target.destructionState === "destroyed" ||
      target.destructionState === "destroying"
    ) {
      return "destroyed";
    }
    if (
      resolveCombatActorClass(entity) !== ENTITY_TYPE.NPC ||
      resolveCombatActorClass(target) !== ENTITY_TYPE.NPC
    ) {
      return "not_npc";
    }
    if (!canEntitiesInteractLocally(entity, target)) {
      return "cross_scope";
    }
    if (!isFriendlyNpcAssistanceTarget(entity, target, controller)) {
      return "not_friendly";
    }
    if (entity.bubbleID && target.bubbleID && entity.bubbleID !== target.bubbleID) {
      return "cross_bubble";
    }
    if (resolveNpcAssistanceNeedRatio(target, family) <= 0) {
      return String(family || "").trim().toLowerCase() === "remoteshield"
        ? "full_shield"
        : "no_assistance_need";
    }
    const normalizedRange = Math.max(0, toFiniteNumber(maxRangeMeters, 0));
    if (
      normalizedRange > 0 &&
      getSurfaceDistance(entity, target) > normalizedRange + 1
    ) {
      return "out_of_range";
    }
    return null;
  }

  function findNearestNpcAssistanceTarget(
    scene,
    entity,
    controller,
    family,
    maxRangeMeters = 0,
    options = {},
  ) {
    const preferred = resolvePreferredAssistanceTarget(
      scene,
      entity,
      controller,
      family,
      maxRangeMeters,
      options.preferredTargetID,
    );
    if (preferred) {
      return preferred;
    }
    // Upstream passes a diagnostics sink here positionally; LU already owned the
    // sixth parameter for the preferred-target hint, so it travels in the bag.
    const diagnostics = options.diagnostics || null;
    const normalizedRange = Math.max(0, toFiniteNumber(maxRangeMeters, 0));
    let bestTarget = null;
    let bestNeedRatio = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestTargetID = Number.MAX_SAFE_INTEGER;
    let nearestRejection = null;
    // 261115.2: the nearest rejected NPC is only reported back to a diagnostics
    // caller; without one, skip its distance work for every full-health NPC on grid.
    const trackRejections = Boolean(diagnostics && typeof diagnostics === "object");

    const combatPort = getNpcCombatPort(scene);
    // 261115.2: battery support also assists static hosts; walk both iterators in
    // place instead of copying every scene entity into a new array per think.
    const assistanceSources =
      entity.homefrontRole === "batterySupport"
        ? [combatPort.entities(), combatPort.staticEntities()]
        : [combatPort.entities()];
    for (const assistanceSource of assistanceSources)
    for (const candidate of assistanceSource) {
      const rejectionReason = resolveNpcAssistanceTargetRejection(
        entity,
        candidate,
        controller,
        family,
        normalizedRange,
      );
      if (rejectionReason) {
        if (
          trackRejections &&
          candidate &&
          candidate.itemID !== entity.itemID &&
          resolveCombatActorClass(candidate) === ENTITY_TYPE.NPC
        ) {
          const rejectionDistance = getSurfaceDistance(entity, candidate);
          if (!nearestRejection || rejectionDistance < nearestRejection.distanceMeters) {
            nearestRejection = {
              target: candidate,
              reason: rejectionReason,
              distanceMeters: rejectionDistance,
            };
          }
        }
        continue;
      }

      const needRatio = resolveNpcAssistanceNeedRatio(candidate, family);
      const candidateDistance = getSurfaceDistance(entity, candidate);

      if (
        needRatio > bestNeedRatio + 0.000001 ||
        (
          Math.abs(needRatio - bestNeedRatio) <= 0.000001 &&
          (
            candidateDistance < bestDistance - 0.000001 ||
            (
              Math.abs(candidateDistance - bestDistance) <= 0.000001 &&
              toPositiveInt(candidate.itemID, Number.MAX_SAFE_INTEGER) < bestTargetID
            )
          )
        )
      ) {
        bestTarget = candidate;
        bestNeedRatio = needRatio;
        bestDistance = candidateDistance;
        bestTargetID = toPositiveInt(candidate.itemID, Number.MAX_SAFE_INTEGER);
      }
    }

    if (diagnostics && typeof diagnostics === "object") {
      diagnostics.nearestRejection = nearestRejection;
    }
    return bestTarget;
  }

  // b21 item 1 (logistics movement anchor). Who a logistics hull should FLY with, whatever it is shooting at. Read-only: it
  // activates, deactivates and locks nothing, so repair activation keeps the lane's own range / lock / cadence rules.
  //
  // Precedence is the lane's own: the friend a running repair cycle is on, then the friend a repair order named, then the
  // worst-off friend of the hull's own wing (need, then distance, then id: findNearestNpcAssistanceTarget's order). The patient
  // is NOT range-limited here -- a damaged wing-mate beyond rep reach is exactly the one to fly towards. One pass over the
  // scene's ships also sums the wing's centre, for the hull that has nobody to repair. Null when the hull fits no remote
  // repairer, so every other hull answers exactly as before.
  const LOGISTICS_REPAIR_FAMILIES = new Set(["remoteArmor", "remoteShield"]);
  function resolveLogisticsAnchor(scene, entity, controller, options = {}) {
    if (!scene || !entity) {
      return null;
    }
    const repairers = getNpcAssistanceModules(entity)
      .filter(({ definition }) => LOGISTICS_REPAIR_FAMILIES.has(String(definition && definition.family || "")));
    if (repairers.length === 0) {
      return null;
    }
    let reachMeters = 0;
    for (const { moduleItem } of repairers) {
      const reach = estimateNpcAssistanceEffectiveRange(entity, moduleItem);
      if (reach > 0 && (reachMeters <= 0 || reach < reachMeters)) {
        reachMeters = reach;
      }
    }
    const needOf = (candidate) => repairers.reduce(
      (need, { definition }) => Math.max(need, resolveNpcAssistanceNeedRatio(candidate, definition.family)),
      0,
    );
    const needsRepair = (candidate) => Boolean(
      candidate &&
      isFriendlyNpcAssistanceTarget(entity, candidate, controller) &&
      needOf(candidate) > 0,
    );
    const port = getNpcCombatPort(scene);
    const result = (patient, centre, wingCount) => ({ patient, centre, wingCount, reachMeters });

    for (const { moduleItem } of repairers) {
      const activeEffect = port.effect(entity, moduleItem && moduleItem.itemID);
      const activeTarget = activeEffect ? port.entity(toPositiveInt(activeEffect.targetID, 0)) : null;
      if (needsRepair(activeTarget)) {
        return result(activeTarget, null, 0);
      }
    }
    const preferred = toPositiveInt(options.preferredTargetID, 0) > 0
      ? port.entity(toPositiveInt(options.preferredTargetID, 0))
      : null;
    if (needsRepair(preferred)) {
      return result(preferred, null, 0);
    }

    const flightID = String(entity.livingUniverseFlightID || "");
    if (!flightID) {
      return result(null, null, 0);
    }
    let bestTarget = null;
    let bestNeedRatio = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    let bestTargetID = Number.MAX_SAFE_INTEGER;
    let wingCount = 0;
    const sum = { x: 0, y: 0, z: 0 };
    for (const candidate of port.entities()) {
      if (
        !candidate ||
        candidate.itemID === entity.itemID ||
        String(candidate.livingUniverseFlightID || "") !== flightID ||
        !isFriendlyNpcAssistanceTarget(entity, candidate, controller)
      ) {
        continue;
      }
      wingCount += 1;
      sum.x += toFiniteNumber(candidate.position && candidate.position.x, 0);
      sum.y += toFiniteNumber(candidate.position && candidate.position.y, 0);
      sum.z += toFiniteNumber(candidate.position && candidate.position.z, 0);
      const needRatio = needOf(candidate);
      if (needRatio <= 0) {
        continue;
      }
      const candidateDistance = getSurfaceDistance(entity, candidate);
      const candidateID = toPositiveInt(candidate.itemID, Number.MAX_SAFE_INTEGER);
      if (
        needRatio > bestNeedRatio + 0.000001 ||
        (
          Math.abs(needRatio - bestNeedRatio) <= 0.000001 &&
          (
            candidateDistance < bestDistance - 0.000001 ||
            (Math.abs(candidateDistance - bestDistance) <= 0.000001 && candidateID < bestTargetID)
          )
        )
      ) {
        bestTarget = candidate;
        bestNeedRatio = needRatio;
        bestDistance = candidateDistance;
        bestTargetID = candidateID;
      }
    }
    const centre = wingCount > 0
      ? { x: sum.x / wingCount, y: sum.y / wingCount, z: sum.z / wingCount }
      : null;
    return result(bestTarget, centre, wingCount);
  }

  function syncNpcHostileModules(scene, entity, target) {
    const port = getNpcCombatPort(scene);
    const opening = readOpening(scene, entity, target, port);
    if (opening.timed && !engagementTiming.available(opening.record, "hostile", opening.now)) {
      return { timingPending: true };
    }
    let failedOpening = false;

    // Point first, then web, then the rest (owner, 28 Oct 2026). For a hull
    // flying as its wing's tackler the web also waits until a point is on.
    const modules = npcTackle.orderHostileModules(getNpcHostileModules(entity));
    const tackler = npcTackle.isActiveTackler(entity) && npcTackle.hasPoint(entity);
    for (const { moduleItem, definition, effectName } of modules) {
      // 261108.1 incursion boss burst (nativeNpcAbilities): its own activation rule.
      if (definition.nativeNpcBossBurst === true) {
        require("./nativeNpcAbilities").syncBossEcmModule(scene, entity, moduleItem, effectName,
          require("./npcScenePort").buildNpcPseudoSession(entity));
        continue;
      }
      if (entity.livingUniversePirate && pirateHuntEquipment.isPoint(definition) &&
          !pirateHuntEquipment.fittedPoint(entity, { moduleItem, definition })) continue;
      // C3 (combat-w4): a camp's shooters (also the ones that carry a point) wait for the camp tackler's point like their guns.
      if (npcTackle.isPointDefinition(definition) && npcFightFlying.holdsPoint(scene, entity, target,
        scene && typeof scene.getCurrentSimTimeMs === "function" ? scene.getCurrentSimTimeMs() : Date.now())) continue;
      if (
        tackler &&
        npcTackle.isWebDefinition(definition) &&
        !npcTackle.isPointHeld(entity, target && target.itemID, (e, id) => port.effect(e, id))
      ) continue;
      const activeEffect = port.effect(entity, moduleItem && moduleItem.itemID);
      if (
        activeEffect &&
        toPositiveInt(activeEffect.targetID, 0) !== toPositiveInt(target.itemID, 0)
      ) {
        logNpcCombatDebug("npc.hostile.module-retarget-deactivate", {
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(target),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          activeTargetID: toPositiveInt(activeEffect && activeEffect.targetID, 0),
        });
        port.deactivateGenericModule(entity, moduleItem.itemID, {
          reason: "npc",
          deferUntilCycle: false,
        });
        continue;
      }
      if (activeEffect) {
        continue;
      }

      const effectiveRange = estimateNpcHostileEffectiveRange(entity, moduleItem);
      if (
        effectiveRange > 0 &&
        getSurfaceDistance(entity, target) > effectiveRange + 1
      ) {
        continue;
      }

      if (opening.timed && !engagementTiming.ready(opening.record, "hostile", opening.now)) {
        return { timingPending: true };
      }

      // Entity-EWAR modules (SDE `entity*Chance` families) roll their activation chance per attempt.
      // A failed roll simply skips this cycle; the next think re-rolls. Real modules (chance
      // undefined) always activate. Roll cadence == think interval, the documented parity shortcut.
      // (Effect strength/range/duration resolve from the rat's own SDE hull attributes, since the
      // synthetic module's typeID is the entity typeID.)
      const entityEwarChance = Number(moduleItem && moduleItem._npcEntityEwarActivationChance);
      if (Number.isFinite(entityEwarChance) && entityEwarChance < 1) {
        if (!(entityEwarChance > 0) || !(random() < entityEwarChance)) {
          continue;
        }
      }

      const activationOutcome = port.activateGenericModule(entity,
        moduleItem,
        effectName || null,
        {
          targetID: target.itemID,
        },
      );
      if (opening.timed) {
        const effect = port.effect(entity, moduleItem.itemID);
        if (activationOutcome && activationOutcome.success && effect &&
            Number(effect.targetID) === Number(target.itemID)) {
          engagementTiming.commit(opening.record, "hostile", opening.now);
        } else failedOpening = true;
      }
      logNpcCombatDebug("npc.hostile.module-activate", {
        entity: summarizeNpcCombatEntity(entity),
        target: summarizeNpcCombatEntity(target),
        moduleItem: summarizeNpcCombatModule(moduleItem),
        hostileFamily: definition && definition.family ? String(definition.family) : null,
        success: Boolean(activationOutcome && activationOutcome.success),
        errorMsg:
          activationOutcome && activationOutcome.success === false
            ? String(activationOutcome.errorMsg || "")
            : null,
      });
    }
    // A real failed attempt keeps native maintenance cadence; it claims no slot.
    if (failedOpening) return { timingPending: false };
  }

  function syncNpcAssistanceModules(scene, entity, controller, options = {}) {
    const port = getNpcCombatPort(scene);

    // 261108.1 options.activeTargetID: noncombat scripted FOLLOW only maintains its already-running
    // repair. It must not acquire another ship or start an inactive module on scarred allies.
    const activeTargetID = toPositiveInt(options.activeTargetID, 0);
    const modules = getNpcAssistanceModules(entity).filter(({ moduleItem }) => !activeTargetID ||
      toPositiveInt(port.effect(entity, moduleItem && moduleItem.itemID)?.targetID, 0) === activeTargetID);
    const remoteShieldModules = modules.filter(isRemoteShieldAssistanceModule);
    if (remoteShieldModules.length > 0) {
      const lifecycle = getNpcRemoteShieldLifecycleState(controller);
      const discoverySignature = remoteShieldModules
        .map(({ moduleItem }) => (
          `${toPositiveInt(moduleItem && moduleItem.npcEffectID, 0)}:` +
          `${toPositiveInt(moduleItem && moduleItem.itemID, 0)}`
        ))
        .join(",") || "none";
      if (lifecycle && lifecycle.discoverySignature !== discoverySignature) {
        lifecycle.discoverySignature = discoverySignature;
        const primaryModule = remoteShieldModules[0] && remoteShieldModules[0].moduleItem;
        log.debug(
          `[NpcRemoteShieldRepair] phase=discover ` +
            `source=${toPositiveInt(entity && entity.itemID, 0)} ` +
            `sourceType=${toPositiveInt(entity && entity.typeID, 0)} ` +
            `effectID=${toPositiveInt(primaryModule && primaryModule.npcEffectID, 0)} ` +
            `resolved=${remoteShieldModules.length > 0} ` +
            `moduleID=${toPositiveInt(primaryModule && primaryModule.itemID, 0)}`,
        );
      }
    }
    // A repair order names who to help. Without one this is 0 and the lane picks
    // the nearest friendly in need, exactly as it always did.
    const preferredTargetID = toPositiveInt(options.preferredTargetID, 0);
    let maintainedAssistance = false;
    for (const { moduleItem, definition, effectName } of modules) {
      if (definition.nativeNpcShield === true) {
        maintainedAssistance = require("./nativeNpcAbilities").syncShieldModule(
          scene, entity, controller, moduleItem, effectName, require("./npcScenePort").buildNpcPseudoSession(entity),
        ) || maintainedAssistance;
        continue;
      }
      const remoteShieldModule = String(definition && definition.family || "") === "remoteShield";
      const activeEffect = port.effect(entity, moduleItem && moduleItem.itemID);
      const effectiveRange = estimateNpcAssistanceEffectiveRange(entity, moduleItem);
      const preferredTarget = resolvePreferredAssistanceTarget(
        scene,
        entity,
        controller,
        definition && definition.family,
        effectiveRange,
        preferredTargetID,
      );
      if (activeEffect) {
        const activeTarget = port.entity(toPositiveInt(activeEffect.targetID, 0));
        const activeNeedRatio = resolveNpcAssistanceNeedRatio(
          activeTarget,
          activeEffect.assistanceFamily || definition && definition.family,
        );
        // scriptedAssistanceTargetID (261108.1): a scene told this NPC to repair that ship (the AIR
        // tutorial's Balin repairing the pilot), whom its own rules would not assist; it keeps
        // repairing while the ship still needs it.
        const scriptedTarget = Boolean(activeTarget) &&
          toPositiveInt(entity.scriptedAssistanceTargetID, 0) === toPositiveInt(activeTarget.itemID, 0);
        const activeTargetStillValid = Boolean(
          activeTarget &&
          (scriptedTarget || isFriendlyNpcAssistanceTarget(entity, activeTarget, controller)) &&
          activeNeedRatio > 0 &&
          (
            effectiveRange <= 0 ||
            getSurfaceDistance(entity, activeTarget) <= effectiveRange + 1
          ) &&
          // A standing repair order outranks a cycle already running on someone
          // else. It only pulls the module off when the named friendly is still
          // reachable and still needs it -- otherwise the current target keeps it.
          (
            !preferredTarget ||
            toPositiveInt(activeEffect.targetID, 0) === toPositiveInt(preferredTarget.itemID, 0)
          ),
        );
        if (activeTargetStillValid) {
          if (remoteShieldModule) {
            logNpcRemoteShieldTarget(controller, entity, moduleItem, activeTarget);
          }
          maintainedAssistance = true;
          continue;
        }

        if (remoteShieldModule) {
          logNpcRemoteShieldTargetRejected(controller, entity, moduleItem, {
            target: activeTarget,
            reason: resolveNpcAssistanceTargetRejection(
              entity,
              activeTarget,
              controller,
              definition && definition.family,
              effectiveRange,
            ) || "invalid_active_target",
            distanceMeters: activeTarget ? getSurfaceDistance(entity, activeTarget) : -1,
          });
        }

        logNpcCombatDebug("npc.assistance.module-retarget-deactivate", {
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(activeTarget),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          activeTargetID: toPositiveInt(activeEffect && activeEffect.targetID, 0),
        });
        // A scripted repair whose ship is whole again ends with its running cycle, as a pilot's
        // module does; stopped at once, the stop went out in the update of the start, and the
        // client dropped it for a beam still loading, which then ran on.
        port.deactivateGenericModule(entity, moduleItem.itemID, {
          reason: "npc",
          deferUntilCycle: scriptedTarget,
        });
        // Until then it is still assistance: dropping the lock would end the cycle at once.
        if (scriptedTarget) maintainedAssistance = true;
        continue;
      }

      const targetDiagnostics = {};
      const supportTarget = preferredTarget || findNearestNpcAssistanceTarget(
        scene,
        entity,
        controller,
        definition && definition.family,
        effectiveRange,
        { diagnostics: targetDiagnostics },
      );
      if (!supportTarget) {
        if (remoteShieldModule) {
          logNpcRemoteShieldTargetRejected(
            controller,
            entity,
            moduleItem,
            targetDiagnostics.nearestRejection,
          );
        }
        continue;
      }
      if (remoteShieldModule) {
        logNpcRemoteShieldTarget(controller, entity, moduleItem, supportTarget);
      }
      maintainedAssistance = true;

      let hasLock = port.targets(entity).includes(supportTarget.itemID);
      if (!hasLock) {
        if (usesEngagementTiming(entity, controller)) {
          // Remote support pays the canonical friendly lock, independently of
          // hostile openings. Existing engine targeting owns progress/rebasing.
          port.validateLocks(entity, port.simTime());
          if (!port.targets(entity).includes(supportTarget.itemID) &&
              !port.pendingLocks(entity).some(lock => Number(lock.targetID) === supportTarget.itemID)) {
            port.addTarget(entity, supportTarget.itemID);
          }
          hasLock = port.targets(entity).includes(supportTarget.itemID);
        } else {
          const lockResult = port.finalizeLock(entity, supportTarget, { nowMs: port.simTime() });
          hasLock = Boolean(lockResult && lockResult.success);
        }
        logNpcCombatDebug("npc.assistance.acquire-lock", {
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(supportTarget),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          success: hasLock,
        });
      }
      if (!hasLock) {
        continue;
      }

      const activationOutcome = port.activateGenericModule(entity,
        moduleItem,
        effectName || null,
        {
          targetID: supportTarget.itemID,
        },
      );
      logNpcCombatDebug("npc.assistance.module-activate", {
        entity: summarizeNpcCombatEntity(entity),
        target: summarizeNpcCombatEntity(supportTarget),
        moduleItem: summarizeNpcCombatModule(moduleItem),
        assistanceFamily: definition && definition.family ? String(definition.family) : null,
        success: Boolean(activationOutcome && activationOutcome.success),
        errorMsg:
          activationOutcome && activationOutcome.success === false
            ? String(activationOutcome.errorMsg || "")
            : null,
      });
      if (remoteShieldModule) {
        if (activationOutcome && activationOutcome.success) {
          const lifecycle = getNpcRemoteShieldModuleLifecycle(controller, moduleItem);
          const activatedEffect = port.effect(entity, moduleItem && moduleItem.itemID);
          const dueAt = toFiniteNumber(activatedEffect && activatedEffect.nextCycleAtMs, 0);
          const activationSignature = `${toPositiveInt(supportTarget.itemID, 0)}:${dueAt}`;
          if (lifecycle && lifecycle.activationSignature !== activationSignature) {
            lifecycle.activationSignature = activationSignature;
            log.debug(
              `[NpcRemoteShieldRepair] phase=activate ` +
                `source=${toPositiveInt(entity && entity.itemID, 0)} ` +
                `sourceType=${toPositiveInt(entity && entity.typeID, 0)} ` +
                `target=${toPositiveInt(supportTarget && supportTarget.itemID, 0)} ` +
                `targetType=${toPositiveInt(supportTarget && supportTarget.typeID, 0)} ` +
                `effectID=${toPositiveInt(moduleItem && moduleItem.npcEffectID, 0)} ` +
                `moduleID=${toPositiveInt(moduleItem && moduleItem.itemID, 0)} ` +
                `cycleMs=${toFiniteNumber(activatedEffect && activatedEffect.durationMs, 0)} ` +
                `dueAt=${dueAt}`,
            );
          }
        } else {
          logNpcRemoteShieldTargetRejected(controller, entity, moduleItem, {
            target: supportTarget,
            reason: `activation_${String(
              activationOutcome && activationOutcome.errorMsg || "failed",
            ).trim().toLowerCase()}`,
            distanceMeters: getSurfaceDistance(entity, supportTarget),
          });
        }
      }
    }
    return maintainedAssistance;
  }

  // `weaponsEnabled` is whether this hull is allowed to shoot, and only the
  // offensive self-modules answer to it. A defensive one -- a repairer, a booster,
  // a hardener -- runs on the strength of being in a fight, because a hull told to
  // hold fire is still being shot at, and a fit with no guns in it (the FC fleet's
  // commander) would otherwise never switch its tank on at all.
  function syncNpcSelfModules(scene, entity, desiredTarget, options = {}) {
    const port = getNpcCombatPort(scene);

    const modules = getNpcSelfModules(entity);
    const combatEnabled = options.combatEnabled === true;
    const weaponsEnabled = options.weaponsEnabled !== false;
    // The pilot brain's modules on a brain hull are the brain's to run.
    const brainOwned = modules.length > 0 ? pilotBrainOwnedModuleIDs(entity) : null;
    for (const { moduleItem, definition, effectName } of modules) {
      if (brainOwned && brainOwned.has(toPositiveInt(moduleItem && moduleItem.itemID, 0))) {
        continue;
      }
      const activeEffect = port.effect(entity, moduleItem && moduleItem.itemID);
      const activateWhen = String(definition && definition.activateWhen || "combat")
        .trim()
        .toLowerCase();
      const gateEnabled = definition && definition.defensive === true
        ? combatEnabled
        : combatEnabled && weaponsEnabled;
      const shouldActivate =
        activateWhen === "combat"
          ? gateEnabled && Boolean(desiredTarget)
          : gateEnabled;

      if (!shouldActivate) {
        if (!activeEffect) {
          continue;
        }
        logNpcCombatDebug("npc.self.module-deactivate", {
          entity: summarizeNpcCombatEntity(entity),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          selfFamily: definition && definition.family ? String(definition.family) : null,
        });
        port.deactivateGenericModule(entity, moduleItem.itemID, {
          reason: "npc",
          deferUntilCycle: false,
        });
        continue;
      }

      if (activeEffect) {
        continue;
      }

      const activationOutcome = port.activateGenericModule(entity,
        moduleItem,
        effectName || null,
        {},
      );
      logNpcCombatDebug("npc.self.module-activate", {
        entity: summarizeNpcCombatEntity(entity),
        moduleItem: summarizeNpcCombatModule(moduleItem),
        selfFamily: definition && definition.family ? String(definition.family) : null,
        success: Boolean(activationOutcome && activationOutcome.success),
        errorMsg:
          activationOutcome && activationOutcome.success === false
            ? String(activationOutcome.errorMsg || "")
            : null,
      });
    }
  }

  function syncNpcWeapons(scene, entity, target) {
    const port = getNpcCombatPort(scene);
    const opening = readOpening(scene, entity, target, port);
    if (opening.timed && !engagementTiming.available(opening.record, "weapon", opening.now)) {
      return { timingPending: true };
    }
    let failedOpening = false;
    // A tackler shoots once its point is on (owner, 28 Oct 2026). The weapon
    // lane runs before the hostile lane in a think, so the point lands one think
    // ahead of the guns.
    if (
      npcTackle.isActiveTackler(entity) &&
      npcTackle.hasPoint(entity) &&
      !npcTackle.isPointHeld(entity, target && target.itemID, (e, id) => port.effect(e, id))
    ) {
      return opening.timed ? { timingPending: true } : undefined;
    }
    // C4: a damage / heavy hull of a fighter group waits until a group tackler holds a point on its target (open at once when
    // shot by it, with no tackle-fit hull in the group, or after 20 s without a point).
    if (npcFightFlying.holdsFire(scene, entity, target, scene && typeof scene.getCurrentSimTimeMs === "function"
      ? scene.getCurrentSimTimeMs() : Date.now())) {
      return opening.timed ? { timingPending: true } : undefined;
    }

    const entityMissileSource = getNpcEntityMissileWeaponSource(entity);
    // One row inside the top suspect, because it costs two lines and separates
    // "enumerating the hull's weapons is slow" from "activating them is slow".
    // Everything deeper waits until a fight names the owning sync pass.
    const __weaponEnumerateStart = tickProfiler.now();
    const modules = getNpcWeaponModules(entity);
    tickProfiler.add("npc.think.combat.modules.weapons.enumerate", __weaponEnumerateStart);
    const processedWeaponBankMasterIDs = new Set();
    const modulesByID = new Map(
      modules
        .map((moduleItem) => [toPositiveInt(moduleItem && moduleItem.itemID, 0), moduleItem])
        .filter(([moduleID]) => moduleID > 0),
    );
    logNpcCombatDebug("npc.weapons.sync.begin", () => ({
      entity: summarizeNpcCombatEntity(entity),
      target: summarizeNpcCombatEntity(target),
      entityMissileSource:
        entityMissileSource
          ? {
              chargeTypeID: toPositiveInt(entityMissileSource.chargeTypeID, 0),
              durationMs: toFiniteNumber(entityMissileSource.durationMs, 0),
              approxRange: toFiniteNumber(entityMissileSource.approxRange, 0),
              nextLaunchAtMs: toFiniteNumber(
                entity &&
                entity.npcEntityMissileState &&
                entity.npcEntityMissileState.nextLaunchAtMs,
                0,
              ),
            }
          : null,
      modules: modules.map(summarizeNpcCombatModule),
    }));
    if (entityMissileSource) {
      if (!entity.npcEntityMissileState || typeof entity.npcEntityMissileState !== "object") {
        entity.npcEntityMissileState = {
          targetID: 0,
          nextLaunchAtMs: 0,
        };
      }
      const now = port.simTime();
      if (toPositiveInt(entity.npcEntityMissileState.targetID, 0) !== toPositiveInt(target.itemID, 0)) {
        // Drop the offensive effect aimed at the previous victim so its red box
        // clears the moment the rat switches targets; the new one comes up with
        // the first shot fired at the new victim below.
        clearNpcEntityMissileOffensiveEffect(scene, entity);
        entity.npcEntityMissileState.targetID = toPositiveInt(target.itemID, 0);
        entity.npcEntityMissileState.nextLaunchAtMs =
          now + getNpcEntityAttackDelayMs(entity, 0, 0);
      }

      if (
        getSurfaceDistance(entity, target) <= entityMissileSource.approxRange + 1 &&
        now >= toFiniteNumber(entity.npcEntityMissileState.nextLaunchAtMs, 0)
      ) {
        if (opening.timed && !engagementTiming.ready(opening.record, "weapon", now)) {
          return { timingPending: true };
        }
        const launchResult = port.launchMissile(
          entity,
          target.itemID,
          entityMissileSource,
          {
            launchTimeMs: now,
            chargeItem: {
              typeID: entityMissileSource.chargeTypeID,
              groupID: entityMissileSource.chargeGroupID,
              categoryID: entityMissileSource.chargeCategoryID,
              itemName: entityMissileSource.chargeName,
            },
            moduleItem: {
              itemID: 0,
              typeID: 0,
            },
            launchModules: entityMissileSource.launchModules,
          },
        );
        logNpcCombatDebug("npc.weapons.entity-missile-launch", () => ({
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(target),
          success: Boolean(launchResult && launchResult.success),
          errorMsg: launchResult && launchResult.success === false
            ? String(launchResult.errorMsg || "")
            : null,
          chargeTypeID: toPositiveInt(entityMissileSource.chargeTypeID, 0),
        }));
        if (launchResult && launchResult.success) {
          engagementTiming.commit(opening.record, "weapon", now);
          entity.npcEntityMissileState.nextLaunchAtMs = now + entityMissileSource.durationMs;
          // A shot went out: give the rat the same offensive side-effects a fitted
          // launcher has — an offensive effectState (FoF aggressor) plus the
          // offensive OnSpecialFX (client red box) targeting the victim.
          ensureNpcEntityMissileOffensiveEffect(scene, entity, target, entityMissileSource, now);
        }
      }
    }
    for (const rawModuleItem of modules) {
      const authoredBankModuleIDs = Array.isArray(rawModuleItem && rawModuleItem.npcWeaponBankModuleIDs)
        ? rawModuleItem.npcWeaponBankModuleIDs
            .map((moduleID) => toPositiveInt(moduleID, 0))
            .filter((moduleID) => moduleID > 0)
        : [];
      const authoredBankMasterID = toPositiveInt(
        rawModuleItem && rawModuleItem.npcWeaponBankMasterID,
        0,
      );
      const bankGroup =
        authoredBankMasterID > 0 && authoredBankModuleIDs.length > 1
          ? {
              masterModuleID: authoredBankMasterID,
              masterModuleItem: modulesByID.get(authoredBankMasterID) || null,
              moduleIDs: authoredBankModuleIDs,
            }
          : getNpcWeaponBankGroupForModule(entity, rawModuleItem);
      const bankMasterModuleID = toPositiveInt(
        bankGroup && bankGroup.masterModuleID,
        toPositiveInt(rawModuleItem && rawModuleItem.itemID, 0),
      );
      const bankModuleIDs =
        bankGroup && Array.isArray(bankGroup.moduleIDs) && bankGroup.moduleIDs.length > 1
          ? [...bankGroup.moduleIDs]
          : [toPositiveInt(rawModuleItem && rawModuleItem.itemID, 0)].filter((moduleID) => moduleID > 0);
      if (bankMasterModuleID <= 0 || processedWeaponBankMasterIDs.has(bankMasterModuleID)) {
        continue;
      }
      processedWeaponBankMasterIDs.add(bankMasterModuleID);

      const moduleItem =
        bankGroup &&
        bankGroup.masterModuleItem &&
        toPositiveInt(bankGroup.masterModuleItem.itemID, 0) === bankMasterModuleID
          ? bankGroup.masterModuleItem
          : rawModuleItem;
      if (toPositiveInt(moduleItem && moduleItem.itemID, 0) !== bankMasterModuleID) {
        continue;
      }

      const activeEffect = port.bankEffect(entity, bankModuleIDs);
      if (
        activeEffect &&
        toPositiveInt(activeEffect.targetID, 0) !== toPositiveInt(target.itemID, 0)
      ) {
        logNpcCombatDebug("npc.weapons.module-retarget-deactivate", () => ({
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(target),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          activeTargetID: toPositiveInt(activeEffect && activeEffect.targetID, 0),
        }));
        port.deactivateGenericModule(entity, activeEffect.moduleID || moduleItem.itemID, {
          reason: "npc",
          deferUntilCycle: false,
        });
        continue;
      }

      if (activeEffect) {
        logNpcCombatDebug("npc.weapons.module-already-active", () => ({
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(target),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          activeTargetID: toPositiveInt(activeEffect && activeEffect.targetID, 0),
        }));
        continue;
      }

      // estimateNpcWeaponEffectiveRange builds a FULL dogma weapon snapshot —
      // damage, tracking, cap need, charge modifiers, the fitted-module list and
      // the ship's location modifier sources, all rebuilt per call and with no
      // cache anywhere behind it — and then reads two numbers off it to answer
      // "is the target inside optimal plus falloff". Same shape as the wreck
      // resolver and the lock projection. Timed separately from the activation
      // beside it so the 25 ms has an owner instead of a suspect.
      const __weaponRangeStart = tickProfiler.now();
      const effectiveRange = estimateNpcWeaponEffectiveRange(entity, moduleItem);
      tickProfiler.add("npc.think.combat.modules.weapons.range", __weaponRangeStart);
      if (
        effectiveRange > 0 &&
        getSurfaceDistance(entity, target) > effectiveRange + 1
      ) {
        logNpcCombatDebug("npc.weapons.module-range-wait", () => ({
          entity: summarizeNpcCombatEntity(entity),
          target: summarizeNpcCombatEntity(target),
          moduleItem: summarizeNpcCombatModule(moduleItem),
          effectiveRange,
        }));
        continue;
      }

      if (opening.timed && !engagementTiming.ready(opening.record, "weapon", opening.now)) {
        return { timingPending: true };
      }
      // Only the unfinished opening needs last-shot classification. Use the
      // already-owned native cargo view without cloning it; completed openings
      // add no charge lookup/copy to ordinary native activation maintenance.
      const firstOpening = opening.timed && !engagementTiming.completed(opening.record, "weapon");
      const loadedBefore = firstOpening ? (Array.isArray(entity.nativeCargoItems)
        ? entity.nativeCargoItems.find(row => Number(row.moduleID) === Number(moduleItem.itemID))
        : getNpcLoadedChargeForModule(entity, moduleItem)) : null;
      const __weaponActivateStart = tickProfiler.now();
      const activationOutcome = port.activateGenericModule(entity,
        moduleItem,
        String(moduleItem && moduleItem.npcEffectName || "").trim() || null,
        {
          targetID: target.itemID,
          activationHint: "weapon",
          bankModuleIDs,
          // A1: native synchronous cycle at paced dispatch. The legacy option
          // stays unconsumed for every caller; no engine cycle queue is added.
          deferInitialCycleMs: opening.timed ? 0 : getNpcInitialModuleCycleDelayMs(entity, moduleItem, 1),
        },
      );
      tickProfiler.add("npc.think.combat.modules.weapons.activate", __weaponActivateStart);
      if (opening.timed && !engagementTiming.completed(opening.record, "weapon")) {
        const effect = port.bankEffect(entity, bankModuleIDs);
        // Native success can mean reload-only, while a real last round also
        // queues reload. A surviving effect plus that loaded round proves its
        // synchronous shot survived; keep the native reload in that case.
        const reloading = effect && (effect.pendingMissileReload || effect.pendingMissileBankReloads);
        if (activationOutcome && activationOutcome.success && effect &&
            (!reloading || Number(loadedBefore && loadedBefore.quantity) > 0) &&
            Number(effect.targetID) === Number(target.itemID)) {
          engagementTiming.commit(opening.record, "weapon", opening.now);
        } else {
          if (reloading) port.deactivateGenericModule(entity, effect.moduleID || moduleItem.itemID,
            { reason: "npc", deferUntilCycle: false });
          failedOpening = true;
        }
      }
      logNpcCombatDebug("npc.weapons.module-activate", () => ({
        entity: summarizeNpcCombatEntity(entity),
        target: summarizeNpcCombatEntity(target),
        moduleItem: summarizeNpcCombatModule(moduleItem),
        success: Boolean(activationOutcome && activationOutcome.success),
        errorMsg:
          activationOutcome && activationOutcome.success === false
            ? String(activationOutcome.errorMsg || "")
            : null,
      }));
    }
    // A real failed attempt keeps native maintenance cadence; it claims no slot.
    if (failedOpening) return { timingPending: false };
  }

  // The sweep set the coordinator tears down on leaving a fight. It is resolved
  // here because lane membership is this module's rule and no caller's, and each
  // flag names the one lane it spares -- an option that switched off more than
  // the lane it is named after is the bug these were split apart to prevent.
  function combatModuleIDs(entity, options = {}) {
    const moduleIDOf = moduleItem => toPositiveInt(moduleItem && moduleItem.itemID, 0);
    const entryModuleIDOf = entry => toPositiveInt(entry && entry.moduleItem && entry.moduleItem.itemID, 0);
    const selfModuleIDs = options.includeSelf === false ? [] : getNpcSelfModules(entity).map(entryModuleIDOf);
    // The pilot brain's modules on a brain hull are not swept: the brain stops them itself.
    const brainOwned = selfModuleIDs.length > 0 ? pilotBrainOwnedModuleIDs(entity) : null;
    return new Set([
      ...getNpcWeaponModules(entity).map(moduleIDOf),
      ...(options.includeHostile === false ? [] : getNpcHostileModules(entity).map(entryModuleIDOf)),
      ...(options.includeAssistance === false ? [] : getNpcAssistanceModules(entity).map(entryModuleIDOf)),
      ...(brainOwned ? selfModuleIDs.filter(moduleID => !brainOwned.has(moduleID)) : selfModuleIDs),
    ].filter(moduleID => moduleID > 0));
  }

  return {
    combatModuleIDs,
    weapons: syncNpcWeapons,
    hostiles: syncNpcHostileModules,
    assist: syncNpcAssistanceModules,
    self: syncNpcSelfModules,
    // Outside npcCombatExecution's LANE_INTERFACE on purpose: the behaviour loop
    // still resolves assistance targets for its own order handling, and its
    // tests name these.
    resolvePreferredAssistanceTarget,
    findNearestNpcAssistanceTarget,
    isFriendlyNpcAssistanceTarget,
    resolveNpcAssistanceNeedRatio,
    resolveLogisticsAnchor,
  };
}

module.exports = {
  createNpcModuleLanes,
  NPC_INITIAL_MODULE_CYCLE_SPREAD_MS,
  // The entity-missile offensive effect has no fitted module behind it, so it is
  // not lane state: syncNpcWeapons raises it and the behaviour loop's
  // deactivateNpcWeapons has to be able to drop it without going through a lane.
  getNpcEntityMissileWeaponEffectKey,
  ensureNpcEntityMissileOffensiveEffect,
  clearNpcEntityMissileOffensiveEffect,
};
