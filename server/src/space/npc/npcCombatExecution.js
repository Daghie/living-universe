const path = require("path");
const { getNpcCombatPort } = require(path.join(__dirname, "./npcScenePort"));
const { getControllerByEntityID } = require("./npcRegistry");
const { canEntitiesInteractLocally } = require("../destiny/identity/interactionScope");
const npcOrders = require("./npcOrders");
const { engagementTiming, applies: usesEngagementTiming, isFollowDefenseIntent, defenseClientID } =
  require("../../_secondary/livingCombatPilots/engagementTiming");
"use strict";

// Existing native ownership routes this query to the actual LU runtime, not
// a new controller/flight index. The actual protection producer records a
// successful native command; no launcher may mint authority from a raw order.
function readLivingDefenseAuthority(scene, entity, controller, record, intent, target, now) {
  if (!record || !intent || intent.kind !== "attack" || !intent.lanes.lock ||
      !intent.lanes.weapons || !target || Number(intent.targetID) !== Number(target.itemID)) return 0;
  const commandID = String(controller && controller.manualOrder && controller.manualOrder.orderID || "");
  if (!commandID || record.nativeCommandID !== commandID || !record.nativeClientFlightID || !record.nativeOwnerID) return 0;
  const owner = require("../../_secondary/capsuleerRecovery/nativeOwners").get(entity);
  if (owner && owner.engagementDefenseClientID)
    return owner.engagementDefenseClientID(scene, entity, target, controller, record, now);
  const client = owner && owner.engagementDefenseClient &&
    owner.engagementDefenseClient(scene, entity, target, record.nativeOwnerID);
  if (!client || client.livingUniverseFlightID !== record.nativeClientFlightID) return 0;
  const projectionID = String(client.capsuleerProjectionID || "");
  if (record.nativeClientProjectionID !== projectionID) {
    // A held native command still belongs to the same employer after its lead
    // changes, but the new physical client cannot inherit old readiness/cache.
    engagementTiming.cancel(controller);
    record.nativeClientProjectionID = projectionID;
  }
  return Number(client.itemID) || 0;
}

// An actual END uses existing targeting/module owners once, before native rejoin.
// Only effects aimed at this defense target stop; tank and assistance keep ownership.
function stopLivingDefense(scene, entity, controller, record) {
  if (!record || record.nativeStayStage >= 3) return;
  const port = getNpcCombatPort(scene);
  for (const effect of port.effects(entity)) if (Number(effect.targetID) === record.nativeTargetID)
    port.deactivateGenericModule(entity, effect.moduleID, { reason: "npc", deferUntilCycle: false });
  port.clearTargets(entity, { notifySelf: false, notifyTarget: true });
  engagementTiming.cancel(controller);
  record.nativeStayStage = 3;
}

// Coordinates the five combat lanes after the caller resolves its target and
// intent. Movement, engagement policy, propulsion and Drifter state stay with
// their existing owners. Dependencies are idle functions, never a world import.
// 261115.2: NPC thinks are event driven (npcBehaviorLoop.tickScene), so a settled
// engagement re-checks every 3 s plus up to 1.25 s of jitter instead of 1.25 s.
const NPC_STABLE_COMBAT_RESYNC_MS = 3_000;
const NPC_STABLE_COMBAT_RESYNC_JITTER_MS = 1_250;
const NPC_WEAPON_MAINTENANCE_MS = 2_500;
const NPC_HOSTILE_MAINTENANCE_MS = 3_000;
const NPC_SELF_MODULE_MAINTENANCE_MS = 5_000;
const NPC_ASSISTANCE_MAINTENANCE_MS = 2_000;

// Everything this file is allowed to read off a `lanes` object. It lives here
// rather than beside the implementation because it is the consumer's demand, not
// the provider's offer: npcModuleLanes.js is checked against it, and this file is
// checked for staying inside it. Both directions are asserted in
// npcModuleLanes.test.js, which is what pins the seam now that no test counts
// call sites in the behaviour loop's source text.
const LANE_INTERFACE = Object.freeze([
  "assist", "combatModuleIDs", "hostiles", "self", "weapons",
]);

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function isOpeningLockInRange(port, entity, target, getSurfaceDistance) {
  // Match targeting's live fallback when no command-time frame is available.
  // This is only the reaction anchor; addTarget remains the final authority.
  const projected = port.commandTimeDistance(entity, target);
  const distance = Number.isFinite(projected) ? projected : getSurfaceDistance(entity, target);
  return Number(entity.maxTargetRange) > 0 && distance < Number(entity.maxTargetRange);
}

function mergeNpcThinkDeadline(currentDeadlineMs, candidateDeadlineMs, capDeadlineMs) {
  const cappedCandidateMs = Math.min(
    toFiniteNumber(candidateDeadlineMs, capDeadlineMs),
    capDeadlineMs,
  );
  return currentDeadlineMs === null || currentDeadlineMs === undefined
    ? cappedCandidateMs
    : Math.min(
      toFiniteNumber(currentDeadlineMs, cappedCandidateMs),
      cappedCandidateMs,
    );
}

function getNpcMaintenanceJitterMs(entity, salt = 0, windowMs = 500) {
  const normalizedWindowMs = Math.max(0, toPositiveInt(windowMs, 0));
  if (normalizedWindowMs <= 0) {
    return 0;
  }
  const entityID = toPositiveInt(entity && entity.itemID, 0);
  const seed = (
    (entityID * 37) +
    (toPositiveInt(salt, 0) * 101)
  ) >>> 0;
  return seed % normalizedWindowMs;
}

function isNpcMaintenanceDue(controller, fieldName, now, intervalMs, entity, salt = 0, stamp = true) {
  if (!controller || !fieldName) {
    return true;
  }
  const normalizedIntervalMs = Math.max(0, toFiniteNumber(intervalMs, 0));
  if (normalizedIntervalMs <= 0) {
    if (stamp) controller[fieldName] = now;
    return true;
  }
  const lastSyncAtMs = toFiniteNumber(controller[fieldName], 0);
  if (lastSyncAtMs <= 0) {
    if (stamp) controller[fieldName] = now;
    return true;
  }
  const dueAtMs =
    lastSyncAtMs +
    normalizedIntervalMs +
    getNpcMaintenanceJitterMs(entity, salt, Math.min(750, normalizedIntervalMs));
  if (dueAtMs > now) {
    return false;
  }
  if (stamp) controller[fieldName] = now;
  return true;
}

// 261115.2 (moved here from npcBehaviorLoop, where upstream keeps it in place).
// An entity-missile rat launches only from a think (syncNpcWeapons), so a
// settled re-check that lands after `nextLaunchAtMs` delays every volley. The
// interval is the type's missileLaunchDuration (attribute 506, e.g. 13,750 ms
// for an Angel Nephilim); a real client measured 16-17 s between launches when
// the re-check alone decided the think. Think no later than the next launch.
function resolveStableCombatThinkNotBeforeMs(entity, now, stableNotBeforeMs) {
  const nextLaunchAtMs = toFiniteNumber(
    entity &&
      entity.npcEntityMissileState &&
      entity.npcEntityMissileState.nextLaunchAtMs,
    0,
  );
  if (nextLaunchAtMs > now && nextLaunchAtMs < stableNotBeforeMs) {
    return nextLaunchAtMs;
  }
  return stableNotBeforeMs;
}

// The think at launch time must also run the weapon sync, which otherwise waits
// for its own NPC_WEAPON_MAINTENANCE_MS cadence (2.5 s plus jitter).
function isNpcEntityMissileLaunchDue(entity, now) {
  const nextLaunchAtMs = toFiniteNumber(
    entity &&
      entity.npcEntityMissileState &&
      entity.npcEntityMissileState.nextLaunchAtMs,
    0,
  );
  return nextLaunchAtMs > 0 && now >= nextLaunchAtMs;
}

function resetNpcCombatMaintenanceCadence(controller, targetID) {
  if (!controller || typeof controller !== "object") {
    return;
  }
  controller._npcCombatMaintenanceTargetID = toPositiveInt(targetID, 0);
  controller._lastNpcWeaponMaintenanceAtMs = 0;
  controller._lastNpcHostileMaintenanceAtMs = 0;
  controller._lastNpcSelfModuleMaintenanceAtMs = 0;
  controller._lastNpcAssistanceMaintenanceAtMs = 0;
}

// `lanes` is the whole module half of a combat think: guns, EWAR, remote repair
// and self, plus the sweep set they share. It replaced five sync callbacks and
// the four module enumerations beside them, which between them meant this file
// had to be handed nine functions before it could decide anything. See
// npcModuleLanes.js, and LANE_INTERFACE there for what may be read off it.
function createNpcCombatExecution({
  tickProfiler,
  logNpcCombatDebug,
  summarizeNpcCombatEntity,
  getSurfaceDistance,
  syncCapitalNpcSystems,
  lanes,
  // Deliberately its own dependency rather than a sixth member of `lanes`: the
  // entity-missile effect has no fitted module behind it, so it is not lane
  // state, and LANE_INTERFACE is the seam npcModuleLanes.test.js pins.
  clearNpcEntityMissileOffensiveEffect,
}) {
  function cancelOpening(scene, entity) {
    const controller = getControllerByEntityID(entity && entity.itemID);
    // R-ESCORT: ordinary follow/idle lock/gun teardown does not cancel the
    // separately admitted drone defense. Explicit stop/leave/warp still does.
    // H owns pending warp in the scene queue, then in WARP mode while aligning.
    if (controller && isFollowDefenseIntent(npcOrders.resolveOrderIntent(controller.manualOrder)) &&
        engagementTiming.follows(controller) && !entity.combatEscape &&
        String(entity.mode || "").toUpperCase() !== "WARP" && !scene.hasQueuedWarpOrder?.(entity) &&
        !(Number(entity.flightEscapeUntilMs) > getNpcCombatPort(scene).simTime()) &&
        !entity.destroyed && !entity.destroying) return;
    engagementTiming.cancel(controller, undefined, stayAttackerStillLocal(scene, entity, controller));
  }

  // Mirrors the `invalid` terms of livingUniverseRuntime readDefenseStay (keep in step);
  // a false positive only delays END to the next owner visit (END 3 still bounds it).
  // #399: a stay's attacker that is merely outside lock range is none of the
  // item 14 END terms; the opening re-arms, the stay is left to readDefenseStay.
  function stayAttackerStillLocal(scene, entity, controller) {
    const record = controller && engagementTiming.inspect(controller);
    if (!record || record.nativeStayStage !== 1 || !record.nativeTargetID) return false;
    if (entity.combatEscape || entity.destroyed || entity.destroying ||
        String(entity.mode || "").toUpperCase() === "WARP" || scene.hasQueuedWarpOrder?.(entity) ||
        Number(entity.flightEscapeUntilMs) > getNpcCombatPort(scene).simTime()) return false;
    const target = scene.getEntityByID?.(record.nativeTargetID);
    if (!target || target.destroyed || target.destroying ||
        require("../destiny/simulation/warpPhase").isEntityInActiveWarp(target) ||
        (entity.bubbleID && target.bubbleID && entity.bubbleID !== target.bubbleID) ||
        !entity.position || !target.position) return false;
    const dx = entity.position.x - target.position.x, dy = entity.position.y - target.position.y,
      dz = entity.position.z - target.position.z;
    return dx * dx + dy * dy + dz * dz <= 250_000 * 250_000 && canEntitiesInteractLocally(entity, target);
  }

  function deactivateNpcWeapons(scene, entity, options = {}) {
    const port = getNpcCombatPort(scene);
    // Entity-missile rats fire from the hull, so their synthetic offensive effect
    // is not among the fitted combatModuleIDs below and the size<=0 early return
    // would strand it. Clear it here so the red box drops the instant the rat
    // stops firing, exactly as a fitted launcher's does.
    clearNpcEntityMissileOffensiveEffect(scene, entity);
    const excludedModuleIDs = new Set(
      (Array.isArray(options.excludeModuleIDs) ? options.excludeModuleIDs : [options.excludeModuleIDs])
        .map((moduleID) => toPositiveInt(moduleID, 0))
        .filter((moduleID) => moduleID > 0),
    );
    const combatModuleIDs = lanes.combatModuleIDs(entity, {
      includeAssistance: options.deactivateAssistance !== false,
      // Self modules are swept on leaving a fight, not on being refused a shot
      // inside one. Callers that mean "combat is over" take the default; the
      // in-combat no-lock branch passes false, because the self lane has already
      // decided what the tank should be doing and sweeping here just undoes it
      // -- a full dogma recompute each way, every think.
      includeSelf: options.deactivateSelf !== false,
      // EWAR is swept with the guns unless the caller is holding a hull down
      // without shooting it -- see the tackle row in npcOrders.
      includeHostile: options.deactivateHostile !== false,
    });
    if (combatModuleIDs.size <= 0) {
      return;
    }
    if (entity && entity.nativeNpc === true && port.hasEffects(entity)) {
      logNpcCombatDebug("npc.weapons.deactivate-all", {
        entity: summarizeNpcCombatEntity(entity),
        activeModuleIDs: port.effects(entity).map(effect => effect.moduleID)
          .map((moduleID) => toPositiveInt(moduleID, 0))
          .filter((moduleID) => combatModuleIDs.has(moduleID)),
      });
    }
    for (const effectState of port.effects(entity)) {
      const moduleID = toPositiveInt(effectState && effectState.moduleID, 0);
      if (!combatModuleIDs.has(moduleID) || excludedModuleIDs.has(moduleID)) {
        continue;
      }
      port.deactivateGenericModule(entity, effectState.moduleID, {
        reason: "npc",
        deferUntilCycle: false,
      });
    }
  }

  function clearNpcTargetLocks(scene, entity) {
    if (usesEngagementTiming(entity, getControllerByEntityID(entity && entity.itemID)) &&
        getNpcCombatPort(scene).entity(entity.itemID) !== entity) return;
    cancelOpening(scene, entity);
    getNpcCombatPort(scene).clearTargets(entity, {
      notifySelf: false,
      notifyTarget: true,
    });
  }

  // This runs before movement can return early, matching the original reset.
  function prepareTarget(controller, desiredTargetID) {
    const combatMaintenanceTargetChanged =
      toPositiveInt(controller._npcCombatMaintenanceTargetID, 0) !== desiredTargetID;
    if (combatMaintenanceTargetChanged) {
      if (!isFollowDefenseIntent(npcOrders.resolveOrderIntent(controller.manualOrder))) {
        engagementTiming.selectController(controller, desiredTargetID);
      }
      resetNpcCombatMaintenanceCadence(controller, desiredTargetID);
    }
    return combatMaintenanceTargetChanged;
  }

  // Targetless repair orders and idle support deliberately have no enemy-lock
  // gate or maintenance clock. The assistance lane chooses its own patient.
  function assistWithoutTarget(scene, entity, controller, intent) {
    return lanes.assist(scene, entity, controller, {
      preferredTargetID: intent.assistTargetID,
    });
  }

  function execute({
    scene, entity, controller, behaviorProfile, desiredTarget, intent,
    capitalEngagement, drifterEngagement, movementDirective, now,
    combatMaintenanceTargetChanged, nextThinkOverrideMs = null,
  }) {
    const maintainLock = intent.lanes.lock;
    const baseAllowWeapons = intent.lanes.weapons;
    // Guns and EWAR were one permission until the tackle order needed them apart.
    // Every kind that existed before leaves `hostiles` following `weapons`, so
    // nothing that does not ask for the split can notice it.
    const baseAllowHostiles = intent.lanes.hostiles;
    // Reps answer to the order and to nothing else -- not to autoActivateWeapons,
    // which is a statement about guns, and not to a target lock, which the
    // assistance lane has never needed because it picks its own friendly. The
    // capital fire-clearance below is about guns too, so it does not apply here.
    const allowAssist = intent.lanes.assist;
    const capitalClearedToFire = Boolean(
      !capitalEngagement || capitalEngagement.allowWeapons === true,
    );
    const allowWeapons = baseAllowWeapons && capitalClearedToFire;
    const allowHostiles = baseAllowHostiles && capitalClearedToFire;
    const __thinkLocksStart = tickProfiler.now();
    // Resolved once per think rather than at each of the eight call sites below.
    // Each resolution is a WeakMap plus a Map lookup, which is nothing on its own
    // and eight times nothing per hull per think in a 65v65.
    const port = getNpcCombatPort(scene);
    const ordinaryLiving = usesEngagementTiming(entity, controller, behaviorProfile);
    if (ordinaryLiving && (getControllerByEntityID(entity.itemID) !== controller ||
        port.entity(entity.itemID) !== entity)) {
      if (getControllerByEntityID(entity.itemID) !== controller) engagementTiming.detach(controller);
      return { nextThinkOverrideMs, stableCombatNotBeforeMs: 0 };
    }
    const timed = ordinaryLiving && !isFollowDefenseIntent(intent);
    // A callback boundary can lag the scene clock; every timing owner uses
    // this same canonical scene clock, including module and drone dispatch.
    const openingNow = timed ? port.simTime() : now;
    const opening = timed ? engagementTiming.read(controller, entity, {
      sceneKey: port.sceneKey(), nowMs: openingNow,
      current: getControllerByEntityID(entity.itemID) === controller &&
        port.entity(entity.itemID) === entity,
    }) : null;
    if (opening) {
      const authority = readLivingDefenseAuthority(scene, entity, controller, opening, intent, desiredTarget, openingNow);
      // Continuation keeps the same real native order/selection; it does not
      // enter a new voluntary stay or change ordinary lock/gun permission.
      const clientID = defenseClientID(authority);
      // END is committed by the native whole-wing visit, after current scram
      // facts. A provider cannot stop one hull before that owned decision.
      if (clientID < 0 || (opening.nativeStayStage >= 2 && opening.nativeCommandID ===
          String(controller.manualOrder && controller.manualOrder.orderID || ""))) {
        return { nextThinkOverrideMs, stableCombatNotBeforeMs: 0 };
      }
      engagementTiming.select(opening, desiredTarget.itemID, clientID > 0, clientID,
        String(controller.manualOrder && controller.manualOrder.orderID || ""));
    }
    const maintainCombatLock = maintainLock || drifterEngagement.forceMaintainLock === true;
    const allowCombatWeapons =
      allowWeapons && drifterEngagement.suppressWeapons !== true;
    const allowCombatHostiles =
      allowHostiles && drifterEngagement.suppressHostiles !== true;
    // A superweapon cycle switches everything but the scramble off and sweeps the
    // reps with it. Re-lighting them on the next think would fight that sweep, so
    // the drifter suppression reaches this lane as well.
    const allowCombatAssist =
      allowAssist && drifterEngagement.suppressWeapons !== true;

    if (maintainCombatLock) {
      port.validateLocks(entity, now);
    }

    const lockedTargets = port.targets(entity);
    const pendingTargetLocks = port.pendingLocks(entity);
    const hasDesiredLock = lockedTargets.includes(desiredTarget.itemID);
    const hasPendingDesiredLock = pendingTargetLocks.some(
      (pendingLock) => toPositiveInt(pendingLock && pendingLock.targetID, 0) === desiredTarget.itemID,
    );
    if (
      entity &&
      entity.nativeNpc === true &&
      (
        desiredTarget ||
        lockedTargets.length > 0 ||
        pendingTargetLocks.length > 0 ||
        (port.hasEffects(entity))
      )
    ) {
      logNpcCombatDebug("npc.tick.combat", () => ({
        entity: summarizeNpcCombatEntity(entity),
        desiredTarget: summarizeNpcCombatEntity(desiredTarget),
        maintainLock: maintainCombatLock,
        allowWeapons: allowCombatWeapons,
        lockedTargets,
        pendingTargetLocks: pendingTargetLocks.map((entry) => ({
          targetID: toPositiveInt(entry && entry.targetID, 0),
          completeAtMs: toFiniteNumber(entry && entry.completeAtMs, 0),
        })),
        hasDesiredLock,
        hasPendingDesiredLock,
        movementMode: String(movementDirective && movementDirective.movementMode || ""),
      }));
    }

    if (maintainCombatLock) {
      if (!hasDesiredLock && !hasPendingDesiredLock &&
          (!timed || (engagementTiming.available(opening, "lock", openingNow) &&
            canEntitiesInteractLocally(entity, desiredTarget) &&
            String(entity.mode || "").toUpperCase() !== "WARP" && !scene.hasQueuedWarpOrder?.(entity) &&
            isOpeningLockInRange(port, entity, desiredTarget, getSurfaceDistance) &&
            engagementTiming.ready(opening, "lock", openingNow)))) {
        const addTargetResult = port.addTarget(entity,
          desiredTarget.itemID,
        );
        if (addTargetResult && addTargetResult.success) engagementTiming.commit(opening, "lock", openingNow);
        if (!addTargetResult || addTargetResult.success !== true) {
          logNpcCombatDebug("npc.target-lock.rejected", () => ({
            entity: summarizeNpcCombatEntity(entity),
            desiredTarget: summarizeNpcCombatEntity(desiredTarget),
            errorMsg: String(addTargetResult && addTargetResult.errorMsg || "UNKNOWN_ERROR"),
            sceneKey: port.sceneKey(),
            // A rejection is only interpretable next to the distance it was judged
            // against. The behaviour loop acquires on the live surface distance
            // while the lock authority judges the command-time projection, so log
            // both: they answer "too far" vs "closing but refused" vs "not closing
            // at all" without another repro run.
            surfaceDistanceMeters: Math.round(getSurfaceDistance(entity, desiredTarget)),
            commandTimeDistanceMeters: Math.round(
              toFiniteNumber(port.commandTimeDistance(entity, desiredTarget), -1),
            ),
            aggressionRangeMeters: Math.round(
              toFiniteNumber(behaviorProfile && behaviorProfile.aggressionRangeMeters, 0),
            ),
            leashRangeMeters: Math.round(
              toFiniteNumber(behaviorProfile && behaviorProfile.leashRangeMeters, 0),
            ),
            chaseMaxDistanceMeters: Math.round(
              toFiniteNumber(behaviorProfile && behaviorProfile.chaseMaxDistanceMeters, 0),
            ),
            behaviorProfileID: String(
              (behaviorProfile && behaviorProfile.behaviorProfileID) || "",
            ),
          }));
        }
        const pendingLock = port.pendingLocks(entity).find(
          (entry) => toPositiveInt(entry && entry.targetID, 0) === desiredTarget.itemID,
        );
        if (pendingLock) {
          // A collapsed scan resolution must not park the controller for hours.
          nextThinkOverrideMs = mergeNpcThinkDeadline(
            nextThinkOverrideMs,
            pendingLock.completeAtMs,
            now + 30_000,
          );
        }
      }
    } else if (lockedTargets.length > 0 || pendingTargetLocks.length > 0) {
      clearNpcTargetLocks(scene, entity);
    }

    if (nextThinkOverrideMs === null && hasPendingDesiredLock) {
      const pendingLock = pendingTargetLocks.find(
        (entry) => toPositiveInt(entry && entry.targetID, 0) === desiredTarget.itemID,
      );
      if (pendingLock) {
        nextThinkOverrideMs = mergeNpcThinkDeadline(
          nextThinkOverrideMs,
          pendingLock.completeAtMs,
          now + 30_000,
        );
      }
    }

    tickProfiler.add("npc.think.combat.locks", __thinkLocksStart);

    // The module half owns ~96% of a combat think — 24 ms per call, measured live
    // at 06:10 on 2026-08-25 — while the lock half beside it costs under a
    // millisecond. 24 ms to sync one hull's eight modules is 3 ms per module,
    // which is one to two orders of magnitude more than the work describes, so
    // the question is which of the six passes below owns it. Each gets its own
    // row: five sync lanes -- capital, assistance, self, weapons, hostile -- plus
    // the teardown sweep, which is not a lane but does show up as a cost. (The
    // seven lanes in docs/NPC-ENGINE.md are these five plus propulsion at :4020
    // and the Drifter superweapon at :1254, neither of which is in this block.)
    // They nest inside npc.think.combat.modules exactly as npc.think.*
    // nests inside npc.behavior, so they double-count against it: read absolute
    // milliseconds, not the percentage column.
    //
    // Every timer below sits INSIDE its gate rather than around it, so the call
    // count is syncs actually performed and per-call cost is honest. These run on
    // five different maintenance cadences — a row that looks cheap per tick can
    // still be the expensive one per sync, which is the number that decides
    // whether the fix is cadence or the sync body itself.
    const __thinkModulesStart = tickProfiler.now();
    if (maintainCombatLock && hasDesiredLock) {
      const __thinkCapitalStart = tickProfiler.now();
      syncCapitalNpcSystems(scene, entity, controller, behaviorProfile, desiredTarget, {
        nowMs: now,
      });
      tickProfiler.add("npc.think.combat.modules.capital", __thinkCapitalStart);
    }

    const shouldRunAssistanceMaintenance =
      combatMaintenanceTargetChanged ||
      isNpcMaintenanceDue(
        controller,
        "_lastNpcAssistanceMaintenanceAtMs",
        now,
        NPC_ASSISTANCE_MAINTENANCE_MS,
        entity,
        1,
      );
    if (allowCombatAssist && shouldRunAssistanceMaintenance) {
      const __thinkAssistanceStart = tickProfiler.now();
      // An attack order may name a friendly to help as well as an enemy to
      // shoot. A fleet logi is exactly that: guns on the fleet's call, reps on
      // whoever the enemy is primarying. The lane treats the name as a
      // preference and falls back to its own nearest-in-need sweep when the
      // named friendly is dead, undamaged or out of rep range.
      //
      // This gate used to read `maintainCombatLock && allowCombatWeapons`, and
      // both halves were wrong. The lane needs no lock -- it locks the friendly
      // it chose, not the hull's target -- and a remote shield booster is not a
      // weapon, so a support hull carrying `autoActivateWeapons: false` because
      // it has no guns sat in a fight watching a fleetmate burn. Fleet logi never
      // hit it because the supervisor's orders set `allowWeapons: true`; every
      // civilian profile in the tree that turns the flag off is one remote rep
      // away from it.
      // 261108.1: a noncombat scripted FOLLOW (scriptedAssistanceTargetID = the followed ship)
      // only maintains its running repair on that ship (activeTargetID).
      const scriptedFollowRepair = intent.kind === "follow" && !allowCombatWeapons &&
        toPositiveInt(entity.scriptedAssistanceTargetID, 0) > 0 &&
        toPositiveInt(entity.scriptedAssistanceTargetID, 0) === toPositiveInt(desiredTarget.itemID, 0);
      lanes.assist(scene, entity, controller, {
        preferredTargetID: intent.assistTargetID,
        ...(scriptedFollowRepair ? { activeTargetID: toPositiveInt(desiredTarget.itemID, 0) } : {}),
      });
      tickProfiler.add("npc.think.combat.modules.assistance", __thinkAssistanceStart);
    }

    // Self modules run on having a fight to be in, not on being cleared to shoot
    // in it, so this sits outside the weapons gate below. syncNpcSelfModules puts
    // the offensive families back behind it; the tank does not wait for a target
    // lock or for weapons permission, because neither is what makes a hull take
    // damage. Leaving combat still switches everything off -- deactivateNpcWeapons
    // sweeps the self modules with the rest.
    const shouldRunSelfMaintenance =
      combatMaintenanceTargetChanged ||
      isNpcMaintenanceDue(
        controller,
        "_lastNpcSelfModuleMaintenanceAtMs",
        now,
        NPC_SELF_MODULE_MAINTENANCE_MS,
        entity,
        2,
      );
    if (shouldRunSelfMaintenance) {
      const __thinkSelfStart = tickProfiler.now();
      lanes.self(scene, entity, desiredTarget, {
        combatEnabled: true,
        weaponsEnabled: maintainCombatLock && allowCombatWeapons && hasDesiredLock,
      });
      tickProfiler.add("npc.think.combat.modules.self", __thinkSelfStart);
    }

    // Whether the EWAR lane may run, resolved once for both branches below. A
    // hull cleared to shoot runs its points and webs with its guns; a hull under
    // a tackle order runs them instead of its guns. The lane itself is called
    // once, after the branch, because it was called from inside both with a copy
    // of the same cadence check above each -- and two copies of a cadence check
    // on one shared timestamp is one edit away from disagreeing.
    const hostileLaneCleared =
      maintainCombatLock &&
      hasDesiredLock &&
      allowCombatHostiles &&
      desiredTarget.kind === "ship";
    let openingBlocked = false;

    if (maintainCombatLock && allowCombatWeapons && hasDesiredLock) {
      const shouldRunWeaponMaintenance = (!timed || engagementTiming.available(opening, "weapon", openingNow)) && (
        combatMaintenanceTargetChanged || (engagementTiming.pending(opening, "weapon") &&
          !(controller._lastNpcWeaponMaintenanceAtMs > 0)) ||
        isNpcEntityMissileLaunchDue(entity, now) ||
        isNpcMaintenanceDue(
          controller,
          "_lastNpcWeaponMaintenanceAtMs",
          now,
          NPC_WEAPON_MAINTENANCE_MS,
          entity,
          3,
          !timed,
        ));
      if (shouldRunWeaponMaintenance) {
        const __thinkWeaponsStart = tickProfiler.now();
        const result = lanes.weapons(scene, entity, desiredTarget);
        openingBlocked = Boolean(result && result.timingPending);
        if (timed && !(result && result.timingPending)) controller._lastNpcWeaponMaintenanceAtMs = now;
        tickProfiler.add("npc.think.combat.modules.weapons", __thinkWeaponsStart);
      }
    } else {
      if (entity && entity.nativeNpc === true) {
        logNpcCombatDebug("npc.tick.weapons-blocked", () => ({
          entity: summarizeNpcCombatEntity(entity),
          desiredTarget: summarizeNpcCombatEntity(desiredTarget),
          maintainLock: maintainCombatLock,
          allowWeapons: allowCombatWeapons,
          hasDesiredLock,
          hasPendingDesiredLock,
        }));
      }
      // This branch is ungated by any maintenance cadence, so every think by a
      // hull that is in a fight but not cleared to shoot runs a full sweep. In a
      // 65v65 that is most hulls most of the time.
      const __thinkDeactivateStart = tickProfiler.now();
      deactivateNpcWeapons(scene, entity, {
        excludeModuleIDs:
          drifterEngagement &&
          Array.isArray(drifterEngagement.preservedModuleIDs)
            ? drifterEngagement.preservedModuleIDs
            : [],
        deactivateAssistance: false,
        // Still in the fight, just not cleared to shoot. syncNpcSelfModules above
        // owns the tank in this state; sweeping it here fought that decision every
        // think and cost two full dogma recomputes per ship for no net change.
        deactivateSelf: false,
        // A tackle order holds a hull down with its guns cold: the sweep leaves
        // the points and webs alone and the lane below keeps them cycling. Every
        // other kind resolves `hostiles` to whatever `weapons` resolved to, so
        // this is false and the sweep behaves as it always has. It asks a shorter
        // question than `hostileLaneCleared` on purpose: a non-ship target the
        // lane will not fire on is still no reason to tear down a cycle.
        deactivateHostile: !(maintainCombatLock && hasDesiredLock && allowCombatHostiles),
      });
      tickProfiler.add("npc.think.combat.modules.deactivate", __thinkDeactivateStart);
    }

    // The EWAR lane, once, for whichever branch above ran. The cadence is read
    // only when the lane is actually cleared, because isNpcMaintenanceDue stamps
    // the controller as it answers -- asking on a think that cannot fire spends
    // the window on nothing.
    if (
      hostileLaneCleared &&
      (!timed || engagementTiming.available(opening, "hostile", openingNow)) &&
      (
        combatMaintenanceTargetChanged || (engagementTiming.pending(opening, "hostile") &&
          !(controller._lastNpcHostileMaintenanceAtMs > 0)) ||
        isNpcMaintenanceDue(
          controller,
          "_lastNpcHostileMaintenanceAtMs",
          now,
          NPC_HOSTILE_MAINTENANCE_MS,
          entity,
          4,
          !timed,
        )
      )
    ) {
      const __thinkHostileStart = tickProfiler.now();
      const result = lanes.hostiles(scene, entity, desiredTarget);
      openingBlocked = openingBlocked || Boolean(result && result.timingPending);
      if (timed && !(result && result.timingPending)) controller._lastNpcHostileMaintenanceAtMs = now;
      tickProfiler.add("npc.think.combat.modules.hostile", __thinkHostileStart);
    }
    tickProfiler.add("npc.think.combat.modules", __thinkModulesStart);

    const openingWake = engagementTiming.takeWake(opening, openingNow);
    if (openingWake !== null) nextThinkOverrideMs = mergeNpcThinkDeadline(
      nextThinkOverrideMs, openingWake, now + 30_000,
    );

    const stableCombatNotBeforeMs =
      nextThinkOverrideMs === null &&
      maintainCombatLock &&
      allowCombatWeapons &&
      hasDesiredLock
      && !openingBlocked && !engagementTiming.pending(opening)
        ? resolveStableCombatThinkNotBeforeMs(
          entity,
          now,
          now +
            NPC_STABLE_COMBAT_RESYNC_MS +
            getNpcMaintenanceJitterMs(entity, 8, NPC_STABLE_COMBAT_RESYNC_JITTER_MS),
        )
        : 0;
    return { nextThinkOverrideMs, stableCombatNotBeforeMs };
  }

  return { prepareTarget, execute, assistWithoutTarget,
    deactivate(scene, entity, options) {
      if (usesEngagementTiming(entity, getControllerByEntityID(entity && entity.itemID)) &&
          getNpcCombatPort(scene).entity(entity.itemID) !== entity) return;
      cancelOpening(scene, entity);
      return deactivateNpcWeapons(scene, entity, options);
    }, clearLocks: clearNpcTargetLocks };
}

// Preserve the legacy lookup as an undecoded reply: a negative value never
// admits new work. Only explicit current-operation consumers decode continuation.
module.exports = { createNpcCombatExecution, mergeNpcThinkDeadline,
  // 261115.2 test seams, re-exported through npcBehaviorLoop._testing as upstream names them.
  resolveStableCombatThinkNotBeforeMs, isNpcEntityMissileLaunchDue, isNpcMaintenanceDue,
  getLivingDefenseClientID: readLivingDefenseAuthority, readLivingDefenseAuthority,
  stopLivingDefense, LANE_INTERFACE };
