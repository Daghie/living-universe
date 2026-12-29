"use strict";

// Living Universe: who an NPC hull's own drones may shoot or mine, and when
// they open fire. Beside stock droneRuntime, which hands in its own helpers.

function createLuDroneCombat(deps) {
  const {
    resolveShipPilotCharacterID,
    lazyRequire,
    toInt,
    toNumber,
    GROUP_CAPSULE_ID,
    DRONE_COMMAND_ENGAGE,
    isEntityInActiveWarp,
    hasDamageableHealth,
    isTargetBeyondDroneControlRange,
    canPlayerCompanionActOnTarget,
  } = deps;

  function isGovernedTransientNpcCombatAssignment(
    droneEntity,
    controllerEntity,
    targetEntity,
  ) {
    return Boolean(
      droneEntity &&
      droneEntity.transientNpcDrone === true &&
      controllerEntity &&
      controllerEntity.nativeNpc === true &&
      targetEntity &&
      targetEntity.nativeNpc === true,
    );
  }

  // Living Universe (b19): an LU hull's own drones at a player-piloted ship. The player-companion
  // check refuses every ship controller without a session, so these drones were spawned and
  // refused at every player. For this pair the hull's own target admission (the answer its guns
  // get) replaces that check, as the NPC mining-drone path already does for scope. Other native
  // NPC drone owners are unchanged.
  function isLivingDronePlayerTargetPair(droneEntity, controllerEntity, targetEntity) {
    return Boolean(
      droneEntity &&
      droneEntity.transientNpcDrone === true &&
      controllerEntity &&
      controllerEntity.nativeNpc === true &&
      controllerEntity.livingUniverseFlightID &&
      targetEntity &&
      String(targetEntity.kind || "") === "ship" &&
      targetEntity.nativeNpc !== true &&
      resolveShipPilotCharacterID(targetEntity) > 0,
    );
  }

  // One memory-only admission slot per controller hull, shared by its drones and replaced when the
  // target changes: the full admission costs too much to ask for every drone on every tick (LU
  // Perf, 03 Nov 2026). A drop up to 1 s late after a warp, cloak or hostility end is accepted.
  const LIVING_DRONE_PLAYER_ADMISSION_TTL_MS = 1000;
  const livingDronePlayerAdmissionByController = new WeakMap();

  function livingDroneAdmissionVersion(controller) {
    const timing = lazyRequire("../../_secondary/livingCombatPilots/engagementTiming").engagementTiming;
    const order = controller && controller.manualOrder;
    // Include current order semantics before episode selection. A fresh mode or
    // followed client cannot borrow an allow cached under the previous order.
    return timing.version(controller) + "|" + String(order && order.type || "auto") + ":" +
      Number(order && order.targetID || 0) + ":" + String(order && order.allowWeapons) + ":" +
      String(order && order.keepLock);
  }

  function admitsLivingDronePlayerTarget(scene, droneEntity, controllerEntity, targetEntity, nowMs) {
    if (toInt(targetEntity.groupID, 0) === GROUP_CAPSULE_ID) {
      return false;
    }
    const interactionScope = lazyRequire("../../space/destiny/identity/interactionScope");
    if (
      !interactionScope.canEntitiesInteractLocally(controllerEntity, targetEntity) ||
      !interactionScope.canEntitiesInteractLocally(droneEntity, targetEntity)
    ) {
      return false;
    }
    const now = Number.isFinite(nowMs)
      ? nowMs
      : (scene && typeof scene.getCurrentSimTimeMs === "function"
        ? toNumber(scene.getCurrentSimTimeMs(), Date.now())
        : Date.now());
    const targetID = toInt(targetEntity.itemID, 0);
    const timingController = lazyRequire("../../space/npc/npcRegistry")
      .getControllerByEntityID(controllerEntity.itemID);
    const timingGeneration = livingDroneAdmissionVersion(timingController);
    const cached = livingDronePlayerAdmissionByController.get(controllerEntity);
    if (
      cached &&
      cached.targetID === targetID &&
      cached.timingGeneration === timingGeneration &&
      now >= cached.atMs &&
      now - cached.atMs < LIVING_DRONE_PLAYER_ADMISSION_TTL_MS
    ) {
      return cached.allow;
    }
    const allow = lazyRequire("../../space/npc/npcBehaviorLoop")
      .admitsCombatTarget(controllerEntity, targetEntity) === true;
    livingDronePlayerAdmissionByController.set(controllerEntity, { targetID, atMs: now, allow, timingGeneration });
    return allow;
  }

  // LU opening gates share the actual materialized controller's one episode.
  // Dependencies stay lazy: the drone module is also loaded by stock/player paths.
  function readLivingDroneOpening(scene, entity, target, now, options = {}) {
    const timing = lazyRequire("../../_secondary/livingCombatPilots/engagementTiming");
    const registry = lazyRequire("../../space/npc/npcRegistry");
    const controller = registry.getControllerByEntityID(entity && entity.itemID);
    if (!timing.applies(entity, controller)) return { ready: true, timed: false };
    // A retired physical entity cannot invalidate the replacement controller.
    if (!scene || scene.getEntityByID(entity.itemID) !== entity) return { ready: false, timed: true };
    const record = timing.engagementTiming.read(controller, entity, {
      sceneKey: String(scene && scene.sceneKey || ""), nowMs: now,
      current: Boolean(controller && scene && scene.getEntityByID(entity.itemID) === entity &&
        !entity.destroyed && !entity.destroying),
    });
    const policy = lazyRequire("../../space/npc/npcEngagementPolicy");
    const scope = lazyRequire("../../space/destiny/identity/interactionScope");
    // H queues own warps on the scene before WARP mode begins its align.
    if (!record || String(entity.mode || "").toUpperCase() === "WARP" || scene.hasQueuedWarpOrder?.(entity) ||
        policy.RUN_WITHOUT_RETURNING_FIRE.has(String(entity.npcRole || "")) ||
        lazyRequire("../../space/npc/npcBehaviorLoop").escapeDropsTarget(entity, now)) {
      timing.engagementTiming.cancel(controller);
      return { ready: false, timed: true, record: null };
    }
    if (!target || !scope.canEntitiesInteractLocally(entity, target)) {
      timing.engagementTiming.cancel(controller, Number(target && target.itemID));
      return { ready: false, timed: true, record: null };
    }
    const intent = lazyRequire("../../space/npc/npcOrders").resolveOrderIntent(controller.manualOrder);
    const authority = lazyRequire("../../space/npc/npcCombatExecution").readLivingDefenseAuthority(
      scene, entity, controller, record, intent, target, now);
    const employerID = timing.defenseClientID(authority);
    if (employerID < 0 || (record.nativeStayStage >= 2 && record.nativeCommandID ===
        String(controller.manualOrder && controller.manualOrder.orderID || "")))
      return { ready: false, timed: true, record: null };
    if (timing.isDefenseContinuation(authority)) {
      // Only a real, already-fighting child can continue this paid opening. A
      // caller flag, completed bit or current receipt alone cannot launch or
      // retask a cold wing after the voluntary budget is spent.
      const drone = options.currentDrone;
      if (!options.alreadyOut || !drone || drone.kind !== "drone" || drone.destroyed || drone.destroying ||
          scene.getEntityByID(drone.itemID) !== drone ||
          Number(drone.controllerID) !== Number(entity.itemID) ||
          drone.droneCommand !== DRONE_COMMAND_ENGAGE || !drone.droneCombat ||
          Number(drone.droneCombat.targetID || drone.targetID) !== Number(target.itemID) ||
          !timing.engagementTiming.completed(record, "drone"))
        return { ready: false, timed: true, record: null };
    }
    const followDefense = employerID > 0;
    const selectedID = Number(controller.currentTargetID || controller.preferredTargetID || 0);
    if ((!followDefense && selectedID !== Number(target.itemID)) ||
        (followDefense && options.alreadyOut && record.targetID && record.targetID !== target.itemID)) {
      return { ready: false, timed: true, record: null };
    }
    const admissionVersionBefore = livingDroneAdmissionVersion(controller);
    const clientID = employerID;
    const commandID = String(controller.manualOrder && controller.manualOrder.orderID || "");
    timing.engagementTiming.select(record, target.itemID, followDefense, clientID, commandID);
    return { ready: false, timed: true, record, controller, nowMs: now, followDefense, admissionVersionBefore };
  }

  function prepareLivingDroneOpening(scene, entity, target, now, options = {}) {
    // Native callbacks may carry an earlier boundary; use the actual scene clock
    // shared by the parent executor and module owners, never mixed callback time.
    if (scene && typeof scene.getCurrentSimTimeMs === "function") now = scene.getCurrentSimTimeMs();
    const opening = readLivingDroneOpening(scene, entity, target, now, options);
    if (!opening.timed || !opening.record) return opening;
    const timing = lazyRequire("../../_secondary/livingCombatPilots/engagementTiming").engagementTiming;
    const controller = opening.controller;
    const profile = controller.behaviorOverrides || {};
    const intent = lazyRequire("../../space/npc/npcOrders").resolveOrderIntent(controller.manualOrder, profile);
    if ((!opening.followDefense && (!intent.lanes.weapons || !intent.lanes.lock)) ||
        !lazyRequire("../../space/npc/pirateHuntOrders").allows(entity, target, now, controller)) {
      timing.cancel(controller);
      return { ready: false, timed: true, record: null };
    }
    if (timing.completed(opening.record, "drone")) return { ...opening, ready: true };
    // No fitting/control-range work, reservation or stock mutation while waiting.
    if ((!opening.followDefense && !scene.getTargetsForEntity(entity).includes(target.itemID)) ||
        !timing.available(opening.record, "drone", now)) return opening;
    const flying = lazyRequire("../../space/npc/npcFightFlying");
    const tackle = lazyRequire("../../space/npc/npcTackle");
    if ((!opening.followDefense && (flying.holdsFire(scene, entity, target, now) ||
        (tackle.isActiveTackler(entity) && tackle.hasPoint(entity) &&
          !tackle.isPointHeld(entity, target.itemID, (e, id) =>
            lazyRequire("../../space/npc/npcScenePort").getNpcCombatPort(scene).effect(e, id))))) ||
        isEntityInActiveWarp(target) || !hasDamageableHealth(target) ||
        (!options.alreadyOut && isTargetBeyondDroneControlRange(scene, entity, target, now))) return opening;
    // Assignment/attack already passed the hull-shared full admission above.
    // Retag that same answer for the newly selected episode without extending its
    // TTL or doing another expensive admission for the first drone of a wing.
    const cached = livingDronePlayerAdmissionByController.get(entity);
    const admissionChecked = options.admissionChecked && cached && cached.allow &&
      cached.timingGeneration === opening.admissionVersionBefore &&
      cached.targetID === target.itemID && now >= cached.atMs &&
      now - cached.atMs < LIVING_DRONE_PLAYER_ADMISSION_TTL_MS;
    if (admissionChecked) cached.timingGeneration = livingDroneAdmissionVersion(controller);
    if (target.nativeNpc !== true && !admissionChecked &&
        !admitsLivingDronePlayerTarget(scene, entity, entity, target, now)) {
      return { ready: false, timed: true, record: null };
    }
    return { ...opening, ready: timing.ready(opening.record, "drone", now) };
  }

  // The hooks stock droneRuntime calls.

  // Which drone/target pairs the stock player-companion check does not decide.
  function canDroneActOnTarget(scene, session, droneEntity, controllerEntity, targetEntity, nowMs) {
    if (isGovernedTransientNpcCombatAssignment(droneEntity, controllerEntity, targetEntity)) {
      return true;
    }
    return isLivingDronePlayerTargetPair(droneEntity, controllerEntity, targetEntity)
      ? admitsLivingDronePlayerTarget(scene, droneEntity, controllerEntity, targetEntity, nowMs)
      : canPlayerCompanionActOnTarget(scene, session, droneEntity, controllerEntity, targetEntity);
  }

  // A transient NPC mining drone has no player behind it: scope is local interaction.
  function canDroneMineTarget(scene, droneEntity, controllerEntity, targetEntity) {
    if (droneEntity.transientNpcDrone === true && controllerEntity.nativeNpc === true) {
      const { canEntitiesInteractLocally } =
        lazyRequire("../../space/destiny/identity/interactionScope");
      return canEntitiesInteractLocally(controllerEntity, targetEntity) &&
        canEntitiesInteractLocally(droneEntity, targetEntity);
    }
    return canPlayerCompanionActOnTarget(scene, null, droneEntity, controllerEntity, targetEntity);
  }

  function commitDroneOpening(opening) {
    if (opening.timed) {
      lazyRequire("../../_secondary/livingCombatPilots/engagementTiming")
        .engagementTiming.commit(opening.record, "drone", opening.nowMs);
    }
  }

  function cancelDroneOpening(droneEntity, controllerEntity, targetEntity) {
    if (controllerEntity && controllerEntity.livingUniverseActorID &&
        controllerEntity.livingUniverseFlightID) {
      lazyRequire("../../_secondary/livingCombatPilots/engagementTiming").engagementTiming.cancel(
        lazyRequire("../../space/npc/npcRegistry").getControllerByEntityID(controllerEntity.itemID),
        Number(targetEntity && targetEntity.itemID || droneEntity.targetID || 0));
    }
  }

  return {
    isGovernedTransientNpcCombatAssignment,
    isLivingDronePlayerTargetPair,
    admitsLivingDronePlayerTarget,
    prepareLivingDroneOpening,
    canDroneActOnTarget,
    canDroneMineTarget,
    commitDroneOpening,
    cancelDroneOpening,
  };
}

module.exports = { createLuDroneCombat };
