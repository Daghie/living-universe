"use strict";

const {
  toFiniteNumber,
} = require("../../common/numbers");

const { randomUUID } = require("node:crypto");
const path = require("path");
const npcThreatMemory = require(path.join(__dirname, "./npcThreatMemory"));
const { getNpcCombatPort, buildNpcPseudoSession, readNpcEffects } = require(path.join(__dirname, "./npcScenePort"));
const { performance } = require("perf_hooks");

const log = require(path.join(__dirname, "../../utils/logger"));
const {
  resolveNpcBehaviorSchedulerLimits,
  selectPrioritizedControllers,
} = require(path.join(__dirname, "./npcBehaviorScheduler"));
const { wakeNpcController } = require(path.join(__dirname, "./npcThinkWake"));
const config = require(path.join(__dirname, "../../config"));
const { random } = require(path.join(__dirname, "../../common/random"));
const tickProfiler = require(path.join(__dirname, "../tickProfiler"));
const {
  NPC_WARP_JITTER_RADIUS_METERS,
} = require(path.join(__dirname, "../destiny/simulation/warpJitter"));

const {
  getControllerByEntityID,
  listControllersForScene,
  unregisterController,
} = require(path.join(__dirname, "./npcRegistry"));
const {
  normalizeTargetClassList,
  isCharacterInvulnerable,
} = require(path.join(__dirname, "./npcControlState"));
// The order vocabulary. Every question this file used to answer about what an
// order means -- which target, which movement, which lanes, which early exit --
// is one lookup in npcOrders' table now. See its header before adding a kind.
const npcOrders = require(path.join(__dirname, "./npcOrders"));
// The weapon, assistance and self enumerations, and the three effective-range
// estimates beside them, went to npcModuleLanes.js with the lanes that read
// them. What is left here is the Drifter superweapon, the scramble lookup its
// suppression needs, and propulsion -- none of which is a combat module lane.
const {
  getNpcHostileModules,
  getNpcSuperweaponModules,
  getNpcPropulsionModules,
  getNpcAssistanceModules,
  estimateNpcAssistanceEffectiveRange,
  PROPULSION_EFFECT_AFTERBURNER,
  PROPULSION_EFFECT_MICROWARPDRIVE,
} = require(path.join(__dirname, "./npcEquipment"));
const {
  resolveSyntheticChasePropulsionTemplate,
} = require(path.join(__dirname, "./npcHardwareCatalog"));
const {
  isNpcCombatDebugEnabled,
  logNpcCombatDebug,
  summarizeNpcCombatEntity,
} = require(path.join(__dirname, "./npcCombatDebug"));
const {
  syncCapitalNpcSystems,
} = require(path.join(__dirname, "./capitals/capitalNpcBehavior"));
const {
  syncCapitalNpcMovement,
  syncCapitalNpcReturnHome,
} = require(path.join(__dirname, "./capitals/capitalNpcMovement"));
const {
  resolveCapitalMovementDirective,
} = require(path.join(__dirname, "./capitals/capitalNpcDoctrine"));
const {
  resolveCapitalBehaviorTarget,
} = require(path.join(__dirname, "./capitals/capitalNpcTargeting"));
const {
  resolveCapitalEngagementPolicy,
} = require(path.join(__dirname, "./capitals/capitalNpcEngagement"));
const hostileModuleRuntime = require(path.join(
  __dirname,
  "../modules/hostileModuleRuntime",
));
const {
  isEntityInActiveWarp: isEntityInCanonicalActiveWarp,
} = require(path.join(__dirname, "../destiny/simulation/warpPhase"));
const {
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const {
  canEntitiesInteractLocally,
} = require(path.join(__dirname, "../destiny/identity/interactionScope"));
const { createHunterIntel } = require(path.join(__dirname, "./hunterIntel"));
const pirateHuntOrders = require(path.join(__dirname, "./pirateHuntOrders"));
const pirateHuntEquipment = require(path.join(__dirname, "./pirateHuntEquipment"));
const npcEngagementRange = require(path.join(__dirname, "./npcEngagementRange"));
const npcTackle = require(path.join(__dirname, "./npcTackle"));
// combat-w2 (C4): who tackles / which target / what range / when the guns open for a living fighter group.
const npcFightFlying = require(path.join(__dirname, "./npcFightFlying"));
const { rangePlan: fightRangePlan } = require(path.join(__dirname, "../../_secondary/livingCombatPilots/fightRoles"));
const { createPirateHuntMovement, offset: huntOffset } = require(path.join(__dirname, "./pirateHuntMovement"));
const { reserveArrivalPoints } = require(path.join(__dirname, "./npcArrivalSpacing"));
// Only the existing synchronous sensor pass may report a player independently of C1.
// Destination/gate consumers keep the normal combat predicate outside this phase.
const { homeReportExempt, rawHomePlayerStanding, homePoliceFlight } = require("./ambientTraffic/hunterReportRelay");
let homeReportSensorPass = false;
// b22 B2 / #392: a home-police hull (RESPONDER police/combat wing of a pirate faction in its own home) senses and reports like a
// raider but is never stamped PREDATOR (HN5): it starts only through the admission's start check.
const HOME_POLICE_FACTIONS = new Set(Object.values(require("./ambientTraffic/livingLowsecCorridors").PIRATE_FACTION_IDS));
function isHomePoliceObserver(observer) {
  return HOME_POLICE_FACTIONS.has(Number(observer.warFactionID)) && observer.livingUniversePirate !== true && String(observer.npcRole || "") !== "highsec_pirate" &&
    npcEngagementPolicy.resolvePosture(observer) === npcEngagementPolicy.POSTURE.RESPONDER &&
    (observer.npcRole === "police" || observer.npcRole === "combat");
}
// Perf f97edd35: the sensor pass runs only for a controller the sweep / landing arm marked as armed home police.
function runsHomeSensorPass(entity, controller) {
  return controller?.homePoliceArmed === true && isHomePoliceObserver(entity);
}
function eligibleHomeReporter(observer) {
  const police = isHomePoliceObserver(observer);
  if (!police && (observer.livingUniversePirate !== true || observer.npcRole !== "highsec_pirate" ||
      npcEngagementPolicy.resolvePosture(observer) !== npcEngagementPolicy.POSTURE.PREDATOR)) return false;
  const living = require("./ambientTraffic/livingUniverseRuntime").getDefaultLivingUniverseRuntime({ create: false });
  if (!living?.inspect.isReady()) return false;
  const flight = living.inspect.getFlightByID(observer.livingUniverseFlightID);
  if (flight?.materialized !== true || homeReportExempt(flight, observer,
    getControllerByEntityID(observer.itemID), living.fighterEscape.active(flight.flightID))) return false;
  const systemID = npcEngagementPolicy.resolveEntitySystemID(observer);
  if (police) return homePoliceFlight(flight, systemID);
  return require("./ambientTraffic/livingLowsecDeployments").permitsHunt(flight, systemID, require("../worldData"), true);
}
function sensingHomePlayer(observer, target) {
  return homeReportSensorPass && resolveCombatActorClass(target) === "player" && eligibleHomeReporter(observer);
}
const hunterIntel = createHunterIntel({
  onReport: pirateHuntOrders.receiveFromScene,
  canSense: (observer, target) => canEntitiesInteractLocally(observer, target) &&
    !isEntityInActiveWarp(target) && !isCharacterInvulnerable(getEntityCharacterID(target)),
  canHunt: (observer, target, nowMs) => !isFriendlyCombatTarget(observer, target) &&
    (sensingHomePlayer(observer, target)
      ? rawHomePlayerStanding(getEntityCharacterID(target), Number(observer.warFactionID),
        npcEngagementPolicy.resolveEntitySystemID(observer)) <= 0
      : !isLivingPlayerTargetWithoutHostility(observer, target, nowMs)) &&
    !isCapsuleEntity(target),
});
const factionHostilityRuntime = require(path.join(
  __dirname,
  "../../services/character/factionHostilityRuntime",
));
const {
  applyNpcChaseMaxVelocityCommand,
} = require(path.join(__dirname, "../destiny/commands/npc.js"));
const {
  resolveNpcChaseMaxVelocity,
} = require(path.join(__dirname, "./npcChaseSpeedModifiers"));
const {
  ENTITY_TYPE,
} = require(path.join(__dirname, "../entityConstants"));
// Who shoots first, and where. Predator / responder / bystander, and the
// security band that decides what a predator is allowed to do.
const npcEngagementPolicy = require(path.join(__dirname, "./npcEngagementPolicy"));
const {
  GRID_BUBBLE_BOX_METERS,
} = require(path.join(__dirname, "../destiny/visibility/gridBubbles"));
const { resolveAbyssalNpcBoundaryDirection } = require("./abyssal/abyssalNpcBoundaryNavigation");

const { createCombatTargetAdmission } = require(path.join(__dirname, "./npcCombatTargetAdmission"));
const {
  isValidCombatTarget, isFriendlyCombatTarget, isDeclaredHostileNpcPair,
  isLivingPlayerTargetWithoutHostility,
} = createCombatTargetAdmission({
  config, getControllerByEntityID, factionHostilityRuntime, pirateHuntOrders,
  resolveCombatActorClass, getEntityCharacterID, isCapsuleEntity,
  isTargetWithinEntityVisibilityScope, isEntityInActiveWarp,
  isEntityCloakedForCombatTargeting, isIgnoredInvulnerablePlayer,
  canSee: (entity, target, nowMs) => hunterIntel.canSee(entity, target, nowMs),
  getSimTimeMs: entity => {
    const scene = entity && getNpcRuntime().resolveNpcContext(entity.itemID)?.data?.scene;
    return scene?.getCurrentSimTimeMs ? scene.getCurrentSimTimeMs() : Date.now();
  },
});

const CAPSULE_GROUP_ID = 29;
const NPC_SYNTHETIC_PROPULSION_DURATION_MS = 60_000;
const DRIFTER_FACTION_ID = 500024;
const TURBO_SHIELD_STATE_ACTIVE = 0;
const TURBO_SHIELD_STATE_INVULNERABLE = 1;
const TURBO_SHIELD_STATE_RESISTIVE = 2;
const TURBO_SHIELD_STATE_DEPLETED = 3;
const DRIFTER_SUPERWEAPON_SCAN_RESOLUTION = 10_000;
const DRIFTER_SUPERWEAPON_RETRY_MS = 1_000;
const DRIFTER_TARGET_SWITCH_INTERVAL_MS = 60_000;
const DRIFTER_TARGET_SWITCH_SCORE_MARGIN = 250;
const NPC_TARGET_SWITCH_INTERVAL_MS = 60_000;
const DRIFTER_RECENT_AGGRESSION_MEMORY_MS = 60_000;
const DRIFTER_GUARD_PRIORITY_BASE_SCORE = 900;
const DRIFTER_GUARD_PRIORITY_BONUS_SCORE = 900;
const DRIFTER_GUARD_PRIORITY_MIN_RADIUS_METERS = 15_000;
const DRIFTER_GUARD_ENTOSIS_PRIORITY_SCORE = 1_500;
const DRIFTER_PURSUIT_LOCATION_MEMORY_MS = 10_000;
const DRIFTER_PURSUIT_WARP_COOLDOWN_MS = 15_000;
const DRIFTER_REGROUP_WARP_COOLDOWN_MS = 15_000;
const DRIFTER_WARP_MIN_DISTANCE_METERS = 150_000;
const NPC_IDLE_ANCHOR_WARP_COOLDOWN_MS = 15_000;
const NPC_IDLE_ANCHOR_WARP_MIN_DISTANCE_METERS = 150_000;
// A manual follow order carrying `warpFollowRangeMeters` is an escort's licence
// to warp. The cooldown is short because the thing being followed is a player
// who can chain warps; the spread keeps a wing from stacking one hull inside
// another on arrival.
const NPC_MANUAL_FOLLOW_WARP_COOLDOWN_MS = 4_000;
const NPC_MANUAL_FOLLOW_WARP_SPREAD_METERS = 3_000;
// FLEEING, IN TWO PARTS.
//
// A bystander that is being shot runs. Sub-warp it burns directly away from
// whatever is shooting it, at a point far enough out that it never arrives and
// re-decides; the run point is only re-issued once the geometry has moved
// enough to matter, because a goto re-issued every think is a ship that turns
// on the spot instead of accelerating.
//
// Above sub-warp it warps off entirely, which is the only escape that actually
// works against anything faster than it. The delay is an align: warping the
// instant the first volley lands reads as a ship teleporting out of a fight
// nobody got to have, and it also means a freighter never eats the one scram
// that was about to hold it. beginNpcWarpToPoint refuses while scrambled, so
// tackle is honoured without this code knowing what tackle is.
const NPC_FLEE_RUN_DISTANCE_METERS = 1_000_000;
const NPC_FLEE_RUN_REISSUE_METERS = 50_000;
// #85: movementMode of a hull that flies at a named exit point rather than away from its threat.
const NPC_ALIGN_OUT_MODE = "alignout";
const NPC_FLEE_WARP_DELAY_MS = 8_000;
const NPC_FLEE_WARP_COOLDOWN_MS = 20_000;
// #336: far past any grid the attacker can see (public box plus nearby-grid
// allowance), so a ship that warps off is really gone. 3,000 km landed on-grid.
const NPC_FLEE_WARP_DISTANCE_METERS = 10_000_000_000;
// How far a predator will chase a target that warped off its grid, and how long
// the sighting is worth chasing. Both mirror the Drifter pursuit constants
// above: the same problem, and no reason for a pirate to answer it differently.
const NPC_PURSUIT_LOCATION_MEMORY_MS = 30_000;
const NPC_PURSUIT_WARP_COOLDOWN_MS = 15_000;
const NPC_PURSUIT_WARP_MIN_DISTANCE_METERS = 150_000;
const NPC_PURSUIT_PUBLISH_INTERVAL_MS = 2_000;
const NPC_BEHAVIOR_MAX_CONTROLLERS_PER_TICK = 3;
const NPC_BEHAVIOR_TICK_BUDGET_MS = 2;
const NPC_RETALIATION_MEMORY_MS = 60_000;
const NPC_BEHAVIOR_SCHEDULER_LIMITS = Object.freeze(resolveNpcBehaviorSchedulerLimits({
  maxControllersPerTick: NPC_BEHAVIOR_MAX_CONTROLLERS_PER_TICK,
  tickBudgetMs: NPC_BEHAVIOR_TICK_BUDGET_MS,
}));

// NPC thinks are event driven:
//   - a hit wakes the NPC only when it changes what the NPC would decide: a new
//     preferred target, the NPC not already fighting it, or the start of an
//     engagement (no aggression within the retaliation memory). Aggression is
//     recorded on every hit;
//   - losing a target lock (target destroyed, warped off, out of range) wakes it;
//   - a settled engagement (locked, firing) re-checks every
//     NPC_STABLE_COMBAT_RESYNC_MS (jittered);
//   - due controllers are served most-overdue first, and a scene in combat gets
//     the combat think limits (npcBehaviorScheduler.js).
// Before PR 440, every hit pulled the NPC's next think to now, so in a busy
// fight every NPC was overdue every tick and a 3-per-tick round robin served
// them many seconds late.

// targeting.removeLockedTarget: an NPC that lost a lock thinks next tick.
function noteNpcTargetLockLost(entityID) {
  const controller = getControllerByEntityID(entityID);
  if (!controller) return false;
  // LU: a paused controller, or one parked on purpose (mining crew hulls sleep
  // at MAX_SAFE_INTEGER, miningNpcOperations / evolve), stays asleep: an idle
  // think on a lost rock lock could clear the hull's other mining locks.
  return wakeNpcController(controller);
}
const NPC_IDLE_DIAGNOSTIC_THROTTLE_MS = 30_000;
// `aggressionRangeMeters` is an SDE-derived ATTACK range carrying a hard 30 km
// floor, which is why 3,165 of 5,608 profiles sit exactly on 30,000. Combat
// anomalies scatter their rats past that: measured spawns sat 32.8 km, 35.5 km
// and 40.7 km from the warp-in, so those rats logged `out_of_aggro_range` and
// never engaged at all. Notice further than you shoot — acquisition only starts
// the approach, and the lock still has to pass the ship's real maxTargetRange,
// so a rat closes into weapons range instead of sniping from the new radius.
// Capped by the leash so an NPC cannot acquire something it may not chase.
const NPC_MIN_ACQUISITION_RANGE_METERS = 50_000;

function resolveNpcAcquisitionRangeMeters(behaviorProfile, aggressionRangeMeters) {
  const resolvedAggressionRange = Math.max(0, toFiniteNumber(aggressionRangeMeters, 0));
  if (resolvedAggressionRange <= 0) {
    // Zero means "never acquire" (passive profiles). Never promote that.
    return 0;
  }
  const leashRangeMeters = Math.max(
    0,
    toFiniteNumber(behaviorProfile && behaviorProfile.leashRangeMeters, 0),
  );
  const floored = Math.max(resolvedAggressionRange, NPC_MIN_ACQUISITION_RANGE_METERS);
  return leashRangeMeters > 0 ? Math.min(floored, leashRangeMeters) : floored;
}
const {
  createNpcCombatExecution, mergeNpcThinkDeadline,
  // 261115.2 helpers, kept where LU's combat think lives; re-exported in _testing.
  resolveStableCombatThinkNotBeforeMs, isNpcEntityMissileLaunchDue, isNpcMaintenanceDue,
} = require(
  path.join(__dirname, "./npcCombatExecution"),
);
const {
  createNpcModuleLanes,
  ensureNpcEntityMissileOffensiveEffect,
  clearNpcEntityMissileOffensiveEffect,
} = require(path.join(__dirname, "./npcModuleLanes"));
// The module half of a combat think lives in npcModuleLanes.js now, and the two
// helpers below are the only things it cannot resolve for itself. This file
// hands the whole lanes object to the coordinator rather than five sync
// callbacks and the four module enumerations that used to travel with them.
const npcModuleLanes = createNpcModuleLanes({
  getSurfaceDistance, resolveCombatActorClass, isFriendlyCombatTarget,
});
const {
  weapons: syncNpcWeapons,
  hostiles: syncNpcHostileModules,
  assist: syncNpcAssistanceModules,
  self: syncNpcSelfModules,
  resolvePreferredAssistanceTarget,
  findNearestNpcAssistanceTarget,
  isFriendlyNpcAssistanceTarget,
  resolveLogisticsAnchor,
} = npcModuleLanes;
const npcCombatExecution = createNpcCombatExecution({
  tickProfiler,
  logNpcCombatDebug,
  summarizeNpcCombatEntity,
  getSurfaceDistance,
  syncCapitalNpcSystems,
  lanes: npcModuleLanes,
  clearNpcEntityMissileOffensiveEffect,
});

let npcRuntimeModule = null;
let nativeNpcServiceModule = null;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}


function distance(left, right) {
  const dx = toFiniteNumber(left && left.x, 0) - toFiniteNumber(right && right.x, 0);
  const dy = toFiniteNumber(left && left.y, 0) - toFiniteNumber(right && right.y, 0);
  const dz = toFiniteNumber(left && left.z, 0) - toFiniteNumber(right && right.z, 0);
  return Math.sqrt((dx ** 2) + (dy ** 2) + (dz ** 2));
}

function subtractVectors(left, right) {
  return {
    x: toFiniteNumber(left && left.x, 0) - toFiniteNumber(right && right.x, 0),
    y: toFiniteNumber(left && left.y, 0) - toFiniteNumber(right && right.y, 0),
    z: toFiniteNumber(left && left.z, 0) - toFiniteNumber(right && right.z, 0),
  };
}

function cloneVector(vector, fallback = { x: 0, y: 0, z: 0 }) {
  return {
    x: toFiniteNumber(vector && vector.x, fallback.x),
    y: toFiniteNumber(vector && vector.y, fallback.y),
    z: toFiniteNumber(vector && vector.z, fallback.z),
  };
}

function normalizeVector(vector, fallback = { x: 1, y: 0, z: 0 }) {
  const resolved = {
    x: toFiniteNumber(vector && vector.x, fallback.x),
    y: toFiniteNumber(vector && vector.y, fallback.y),
    z: toFiniteNumber(vector && vector.z, fallback.z),
  };
  const length = Math.sqrt(
    (resolved.x ** 2) + (resolved.y ** 2) + (resolved.z ** 2),
  );
  if (!Number.isFinite(length) || length <= 0) {
    return { ...fallback };
  }
  return {
    x: resolved.x / length,
    y: resolved.y / length,
    z: resolved.z / length,
  };
}

function isDirectionChangeSignificant(left, right) {
  if (!left || !right) {
    return true;
  }

  const leftLength = Math.sqrt((left.x ** 2) + (left.y ** 2) + (left.z ** 2));
  const rightLength = Math.sqrt((right.x ** 2) + (right.y ** 2) + (right.z ** 2));
  if (leftLength <= 0 || rightLength <= 0) {
    return true;
  }

  const dot = (
    ((left.x * right.x) + (left.y * right.y) + (left.z * right.z)) /
    (leftLength * rightLength)
  );
  return dot < 0.995;
}

function getSurfaceDistance(left, right) {
  return Math.max(
    0,
    distance(left && left.position, right && right.position) -
      toFiniteNumber(left && left.radius, 0) -
      toFiniteNumber(right && right.radius, 0),
  );
}

// The NPC propulsion's broadcast and effect options: none of the old
// per-session stamp leads are left; the effect's own options pass
// through.
function buildNpcSyntheticPropulsionBroadcastOptions() {
  return {};
}

function buildNpcSyntheticPropulsionFxOptions(baseOptions = {}) {
  return { ...baseOptions };
}

function getNpcRuntime() {
  if (!npcRuntimeModule) {
    npcRuntimeModule = require(path.join(__dirname, "./npcRuntime"));
  }
  return npcRuntimeModule;
}

function getNativeNpcService() {
  if (!nativeNpcServiceModule) {
    nativeNpcServiceModule = require(path.join(__dirname, "./nativeNpcService"));
  }
  return nativeNpcServiceModule;
}

function clonePlainValue(value) {
  if (value === undefined) {
    return undefined;
  }
  return JSON.parse(JSON.stringify(value));
}

function isDrifterNpcEntity(entity, behaviorProfile = null) {
  if (!entity || entity.kind !== "ship" || entity.nativeNpc !== true) {
    return false;
  }
  if (behaviorProfile && behaviorProfile.drifterBehavior === false) {
    return false;
  }
  if (behaviorProfile && behaviorProfile.drifterBehavior === true) {
    return true;
  }
  return toPositiveInt(entity && entity.factionID, 0) === DRIFTER_FACTION_ID;
}

function isDrifterEntosisPriorityEnabled(behaviorProfile = null) {
  return !behaviorProfile || behaviorProfile.drifterEnableEntosisPriority !== false;
}

function isDrifterPursuitWarpEnabled(behaviorProfile = null) {
  return !behaviorProfile || behaviorProfile.drifterEnablePursuitWarp !== false;
}

function isDrifterPackRegroupEnabled(behaviorProfile = null) {
  return !behaviorProfile || behaviorProfile.drifterEnablePackRegroup !== false;
}

function isDrifterReinforcementEnabled(behaviorProfile = null) {
  return !behaviorProfile || behaviorProfile.drifterEnableReinforcements !== false;
}

function getDrifterSuperweaponCycleMs(entity) {
  return Math.max(
    1_000,
    toFiniteNumber(
      getTypeAttributeValue(
        toPositiveInt(entity && entity.typeID, 0),
        "entitySuperWeaponDuration",
      ),
      5_000,
    ),
  );
}

function ensureDrifterCombatState(controller, entity, scene, nowMs) {
  if (!controller || !entity) {
    return null;
  }
  if (!controller.drifterCombatState || typeof controller.drifterCombatState !== "object") {
    controller.drifterCombatState = {};
  }
  const state = controller.drifterCombatState;
  if (!Number.isFinite(Number(state.baseScanResolution)) || Number(state.baseScanResolution) <= 0) {
    state.baseScanResolution = Math.max(
      1,
      toFiniteNumber(
        entity.scanResolution,
        entity.passiveDerivedState && entity.passiveDerivedState.scanResolution,
      ),
    );
  }
  if (!Number.isFinite(Number(state.baseMaxTargetRange)) || Number(state.baseMaxTargetRange) <= 0) {
    state.baseMaxTargetRange = Math.max(
      0,
      toFiniteNumber(
        entity.maxTargetRange,
        entity.passiveDerivedState && entity.passiveDerivedState.maxTargetRange,
      ),
    );
  }
  if (
    state.waitingForTurboShieldResistive !== true &&
    (!Number.isFinite(Number(state.nextSuperweaponReadyAtMs)) || Number(state.nextSuperweaponReadyAtMs) <= 0)
  ) {
    state.nextSuperweaponReadyAtMs = toFiniteNumber(nowMs, Date.now()) + getDrifterSuperweaponCycleMs(entity);
  }
  if (!Object.prototype.hasOwnProperty.call(state, "turboShieldState")) {
    state.turboShieldState = TURBO_SHIELD_STATE_ACTIVE;
  }
  if (
    scene &&
    (
      entity.component_turboshield === undefined ||
      entity.component_turboshield === null
    )
  ) {
    entity.component_turboshield = TURBO_SHIELD_STATE_ACTIVE;
  }
  return state;
}

function setNpcScanResolutionOverride(entity, nextScanResolution) {
  if (!entity || entity.kind !== "ship") {
    return;
  }
  const resolvedScanResolution = Math.max(1, toFiniteNumber(nextScanResolution, 1));
  if (Math.abs(toFiniteNumber(entity.scanResolution, 0) - resolvedScanResolution) <= 1e-6) {
    return;
  }
  entity.scanResolution = resolvedScanResolution;
  if (entity.passiveDerivedState && typeof entity.passiveDerivedState === "object") {
    entity.passiveDerivedState.scanResolution = resolvedScanResolution;
  }
}

function setNpcTurboShieldState(scene, entity, state, drifterState = null) {
  const resolvedNumericState = Math.trunc(Number(state));
  const resolvedState =
    Number.isFinite(resolvedNumericState)
      ? Math.max(
          TURBO_SHIELD_STATE_ACTIVE,
          Math.min(TURBO_SHIELD_STATE_DEPLETED, resolvedNumericState),
        )
      : TURBO_SHIELD_STATE_ACTIVE;
  if (drifterState && drifterState.turboShieldState === resolvedState) {
    return false;
  }
  const previousState = Number.isFinite(Number(entity && entity.component_turboshield))
    ? Math.trunc(Number(entity && entity.component_turboshield))
    : -1;
  if (drifterState) {
    drifterState.turboShieldState = resolvedState;
  }
  entity.component_turboshield = resolvedState;
  if (scene && previousState !== resolvedState) {
    scene.broadcastSlimItemChanges([entity]);
  }
  return previousState !== resolvedState;
}

function resetDrifterCombatState(scene, entity, controller, nowMs = Date.now()) {
  if (!controller || !controller.drifterCombatState || !entity) {
    return;
  }
  const drifterState = controller.drifterCombatState;
  setNpcScanResolutionOverride(
    entity,
    toFiniteNumber(drifterState.baseScanResolution, entity && entity.scanResolution),
  );
  const shieldIsResistive = Number(entity.component_turboshield) === TURBO_SHIELD_STATE_RESISTIVE;
  // Losing a combat target does not restore the physical overshield or consume
  // its pending shot. Keep a breached shield armed until combat can resume.
  setNpcTurboShieldState(
    scene,
    entity,
    shieldIsResistive ? TURBO_SHIELD_STATE_RESISTIVE : TURBO_SHIELD_STATE_ACTIVE,
    drifterState,
  );
  drifterState.superweaponReady = false;
  drifterState.waitingForTurboShieldResistive = shieldIsResistive;
  drifterState.lastSuperweaponTargetID = 0;
  drifterState.pendingPoddingOwnerID = 0;
  drifterState.nextSuperweaponReadyAtMs = shieldIsResistive
    ? 0
    : toFiniteNumber(nowMs, Date.now()) + getDrifterSuperweaponCycleMs(entity);
}

function noteDrifterShieldDepleted(scene, entity, damageResult, nowMs = Date.now()) {
  const damage = damageResult && damageResult.data;
  if (
    !scene ||
    !entity ||
    !damageResult ||
    damageResult.success !== true ||
    !damage ||
    damage.destroyed === true ||
    toFiniteNumber(damage.beforeLayers && damage.beforeLayers.shield, 0) <= 0 ||
    toFiniteNumber(damage.afterLayers && damage.afterLayers.shield, 1) > 0 ||
    Number(entity.component_turboshield) !== TURBO_SHIELD_STATE_ACTIVE
  ) {
    return false;
  }

  const controller = getControllerByEntityID(entity.itemID);
  if (
    !controller ||
    !isDrifterNpcEntity(entity, resolveEffectiveBehaviorProfile(controller)) ||
    getNpcSuperweaponModules(entity).length <= 0
  ) {
    return false;
  }

  const drifterState = ensureDrifterCombatState(controller, entity, scene, nowMs);
  // The initial overshield can be breached once. Passive shield recharge and
  // another depletion must not manufacture a new turbo-shield phase cycle.
  if (drifterState.turboShieldDepletionConsumed === true) {
    return false;
  }
  drifterState.turboShieldDepletionConsumed = true;
  setNpcTurboShieldState(scene, entity, TURBO_SHIELD_STATE_RESISTIVE, drifterState);
  controller.nextThinkAtMs = Math.min(
    toFiniteNumber(controller.nextThinkAtMs, nowMs),
    toFiniteNumber(nowMs, Date.now()),
  );
  return true;
}

function resolveDrifterPendingPoddingOwnerID(controller) {
  return toPositiveInt(
    controller &&
      controller.drifterCombatState &&
      controller.drifterCombatState.pendingPoddingOwnerID,
    0,
  );
}

function resolveDrifterPackGroupKey(controller) {
  const groupedFields = [
    "startupRuleID",
    "spawnSiteID",
    "spawnGroupID",
    "selectionID",
    "operatorKind",
  ];
  for (const field of groupedFields) {
    const normalizedValue = String(controller && controller[field] || "").trim();
    if (normalizedValue) {
      return `${field}:${normalizedValue}`;
    }
  }
  return "";
}

function isSameDrifterPack(sourceController, candidateController, sourceEntity, candidateEntity) {
  if (
    !sourceController ||
    !candidateController ||
    sourceController.entityID === candidateController.entityID
  ) {
    return false;
  }

  const sourceGroupKey = resolveDrifterPackGroupKey(sourceController);
  const candidateGroupKey = resolveDrifterPackGroupKey(candidateController);
  if (sourceGroupKey && candidateGroupKey) {
    return sourceGroupKey === candidateGroupKey;
  }
  if (sourceGroupKey || candidateGroupKey) {
    return false;
  }

  const sourceFactionID = toPositiveInt(sourceEntity && sourceEntity.factionID, 0);
  const candidateFactionID = toPositiveInt(candidateEntity && candidateEntity.factionID, 0);
  if (
    sourceFactionID > 0 &&
    candidateFactionID > 0 &&
    sourceFactionID === candidateFactionID
  ) {
    return true;
  }

  const sourceCorporationID = toPositiveInt(sourceEntity && sourceEntity.corporationID, 0);
  const candidateCorporationID = toPositiveInt(candidateEntity && candidateEntity.corporationID, 0);
  return (
    sourceCorporationID > 0 &&
    candidateCorporationID > 0 &&
    sourceCorporationID === candidateCorporationID
  );
}

function listDrifterPackMembers(scene, controller, entity) {
  if (!scene || !controller || !entity) {
    return [];
  }

  const members = [{
    controller,
    entity,
  }];
  for (const candidateController of listControllersForScene(scene)) {
    const candidateEntityID = toPositiveInt(candidateController && candidateController.entityID, 0);
    if (!candidateEntityID || candidateEntityID === toPositiveInt(entity && entity.itemID, 0)) {
      continue;
    }
    const candidateEntity = scene.getEntityByID(candidateEntityID);
    if (
      !candidateEntity ||
      !isDrifterNpcEntity(
        candidateEntity,
        resolveEffectiveBehaviorProfile(candidateController),
      ) ||
      !isSameDrifterPack(controller, candidateController, entity, candidateEntity)
    ) {
      continue;
    }
    members.push({
      controller: candidateController,
      entity: candidateEntity,
    });
  }

  return members.sort((left, right) => (
    toPositiveInt(left && left.entity && left.entity.itemID, 0) -
    toPositiveInt(right && right.entity && right.entity.itemID, 0)
  ));
}

function buildDrifterReinforcementGroup(scene, controller, entity) {
  const members = listDrifterPackMembers(scene, controller, entity);
  return members.length > 0
    ? members
    : [{
      controller,
      entity,
    }];
}

function getRecentDrifterReinforcementRequestAtMs(scene, controller, entity) {
  let latestRequestAtMs = 0;
  for (const member of buildDrifterReinforcementGroup(scene, controller, entity)) {
    latestRequestAtMs = Math.max(
      latestRequestAtMs,
      toFiniteNumber(
        member &&
          member.controller &&
          member.controller.drifterCombatState &&
          member.controller.drifterCombatState.lastReinforcementRequestAtMs,
        0,
      ),
    );
  }
  return latestRequestAtMs;
}

function propagateDrifterReinforcementRequestState(scene, controller, entity, nowMs) {
  for (const member of buildDrifterReinforcementGroup(scene, controller, entity)) {
    const memberController = member && member.controller;
    const memberEntity = member && member.entity;
    if (!memberController || !memberEntity) {
      continue;
    }
    const memberState = ensureDrifterCombatState(
      memberController,
      memberEntity,
      scene,
      nowMs,
    );
    if (!memberState) {
      continue;
    }
    memberState.lastReinforcementRequestAtMs = nowMs;
  }
}

function maybeRequestDrifterReinforcements(scene, entity, controller, behaviorProfile, targetEntity, nowMs) {
  if (
    !scene ||
    !entity ||
    !controller ||
    !targetEntity ||
    !isDrifterNpcEntity(entity, behaviorProfile) ||
    !isDrifterReinforcementEnabled(behaviorProfile)
  ) {
    return {
      requested: false,
    };
  }

  const reinforcementDefinitions = Array.isArray(
    behaviorProfile && behaviorProfile.reinforcementDefinitions,
  )
    ? behaviorProfile.reinforcementDefinitions.filter((definition) => (
      definition &&
      definition.profile &&
      definition.behaviorProfile
    ))
    : [];
  if (reinforcementDefinitions.length <= 0) {
    return {
      requested: false,
    };
  }

  const recentAggressionWindowMs = Math.max(
    1_000,
    toFiniteNumber(
      behaviorProfile && behaviorProfile.reinforcementAggressionWindowMs,
      15_000,
    ),
  );
  const lastAggressedAtMs = toFiniteNumber(controller && controller.lastAggressedAtMs, 0);
  if (
    lastAggressedAtMs <= 0 ||
    (nowMs - lastAggressedAtMs) > recentAggressionWindowMs
  ) {
    return {
      requested: false,
    };
  }

  const cooldownMs = Math.max(
    1_000,
    toFiniteNumber(
      behaviorProfile && behaviorProfile.reinforcementCooldownMs,
      60_000,
    ),
  );
  const lastPackRequestAtMs = getRecentDrifterReinforcementRequestAtMs(
    scene,
    controller,
    entity,
  );
  if (
    lastPackRequestAtMs > 0 &&
    (nowMs - lastPackRequestAtMs) < cooldownMs
  ) {
    return {
      requested: false,
    };
  }

  const drifterState = ensureDrifterCombatState(controller, entity, scene, nowMs);
  if (!drifterState) {
    return {
      requested: false,
    };
  }
  const maxCalls = Math.max(
    1,
    toPositiveInt(
      behaviorProfile && behaviorProfile.maxReinforcementCalls,
      1,
    ),
  );
  if (toPositiveInt(drifterState.reinforcementRequestCount, 0) >= maxCalls) {
    return {
      requested: false,
    };
  }

  const targetID = toPositiveInt(targetEntity && targetEntity.itemID, 0);
  if (targetID <= 0) {
    return {
      requested: false,
    };
  }

  const selectionKind = String(
    controller.selectionKind ||
      behaviorProfile && behaviorProfile.reinforcementSelectionKind ||
      "reinforcement",
  ).trim() || "reinforcement";
  const selectionID = String(
    controller.selectionID ||
      behaviorProfile && behaviorProfile.reinforcementSelectionID ||
      `drifter-reinforcement:${toPositiveInt(entity && entity.itemID, 0)}`,
  ).trim();
  const selectionName = String(
    controller.selectionName ||
      behaviorProfile && behaviorProfile.reinforcementSelectionName ||
      "Drifter Reinforcements",
  ).trim() || "Drifter Reinforcements";

  const spawnResult = getNativeNpcService().spawnNativeDefinitionsInContext(
    {
      systemID: toPositiveInt(entity && entity.systemID, 0),
      scene,
      anchorEntity: targetEntity,
      preferredTargetID: targetID,
      anchorKind: "ship",
      anchorLabel: String(
        targetEntity && (
          targetEntity.itemName ||
          targetEntity.slimName
        ) || "Ship",
      ),
    },
    {
      data: {
        selectionKind,
        selectionID,
        selectionName,
        definitions: clonePlainValue(reinforcementDefinitions),
      },
      suggestions: [],
    },
    {
      transient: entity.transient === true,
      operatorKind: String(controller.operatorKind || "").trim() || "drifterspawn",
      preferredTargetID: targetID,
      runtimeKind: "nativeCombat",
      behaviorOverrides: {
        movementMode: "hold",
        autoAggro: true,
        targetPreference: "preferredTargetThenNearestPlayer",
        aggressionRangeMeters: Math.max(
          250_000,
          toFiniteNumber(behaviorProfile && behaviorProfile.aggressionRangeMeters, 0),
        ),
        autoActivateWeapons: true,
        returnToHomeWhenIdle: false,
        useChasePropulsion: false,
        drifterBehavior: true,
      },
      skipInitialBehaviorTick: true,
      spawnDistanceMeters: Math.max(
        5_000,
        toFiniteNumber(
          behaviorProfile && behaviorProfile.reinforcementSpawnDistanceMeters,
          35_000,
        ),
      ),
      formationSpacingMeters: Math.max(
        250,
        toFiniteNumber(
          behaviorProfile && behaviorProfile.reinforcementFormationSpacingMeters,
          1_500,
        ),
      ),
      selectionKind,
      selectionID,
      selectionName,
      anchorKind: "ship",
      anchorName: String(
        targetEntity && (
          targetEntity.itemName ||
          targetEntity.slimName
        ) || "Ship",
      ),
      anchorID: targetID,
    },
  );
  if (!(spawnResult && spawnResult.success)) {
    return {
      requested: false,
      errorMsg: spawnResult && spawnResult.errorMsg
        ? String(spawnResult.errorMsg)
        : "NPC_NATIVE_SPAWN_FAILED",
    };
  }

  drifterState.reinforcementRequestCount =
    toPositiveInt(drifterState.reinforcementRequestCount, 0) + 1;
  drifterState.lastReinforcementTargetID = targetID;
  propagateDrifterReinforcementRequestState(scene, controller, entity, nowMs);

  return {
    requested: true,
    spawnedCount:
      spawnResult &&
      spawnResult.data &&
      Array.isArray(spawnResult.data.spawned)
        ? spawnResult.data.spawned.length
        : 0,
  };
}

function resolveDrifterPackLeader(scene, controller, entity) {
  const members = listDrifterPackMembers(scene, controller, entity);
  return members[0] || null;
}

function resolveDrifterPursuitPoint(targetEntity) {
  if (!targetEntity) {
    return null;
  }
  if (targetEntity.targetPoint && typeof targetEntity.targetPoint === "object") {
    return cloneVector(targetEntity.targetPoint, targetEntity.position);
  }
  if (targetEntity.position && typeof targetEntity.position === "object") {
    return cloneVector(targetEntity.position);
  }
  return null;
}

function publishDrifterPursuitLocation(scene, entity, controller, targetEntity, nowMs) {
  const behaviorProfile = resolveEffectiveBehaviorProfile(controller);
  if (
    !scene ||
    !entity ||
    !controller ||
    !targetEntity ||
    !isDrifterNpcEntity(entity, behaviorProfile) ||
    !isDrifterPursuitWarpEnabled(behaviorProfile)
  ) {
    return;
  }

  const pursuitPoint = resolveDrifterPursuitPoint(targetEntity);
  if (!pursuitPoint) {
    return;
  }

  for (const member of listDrifterPackMembers(scene, controller, entity)) {
    const memberController = member && member.controller;
    const memberEntity = member && member.entity;
    if (!memberController || !memberEntity) {
      continue;
    }

    const drifterState = ensureDrifterCombatState(
      memberController,
      memberEntity,
      scene,
      nowMs,
    );
    if (!drifterState) {
      continue;
    }

    drifterState.lastPursuitPosition = pursuitPoint;
    drifterState.lastPursuitTargetID = toPositiveInt(targetEntity.itemID, 0);
    drifterState.lastPursuitPostedAtMs = nowMs;
    if (
      memberController.entityID !== controller.entityID &&
      toFiniteNumber(memberController.nextThinkAtMs, Number.MAX_SAFE_INTEGER) > nowMs
    ) {
      memberController.nextThinkAtMs = nowMs;
    }
  }
}

function clearDrifterCombatTravelState(drifterState) {
  if (!drifterState || typeof drifterState !== "object") {
    return;
  }
  drifterState.lastPursuitTargetID = 0;
  drifterState.lastPursuitPostedAtMs = 0;
  drifterState.lastPursuitPosition = null;
}

// Hunters act on dated sensor reports. A warp destination is never a sighting.

function listNpcFlightPackMembers(scene, entity) {
  const flightID = String(entity && entity.livingUniverseFlightID || "").trim();
  const members = [];
  if (!scene || !flightID || !(scene.dynamicEntities instanceof Map)) {
    return members;
  }
  for (const candidate of scene.dynamicEntities.values()) {
    if (
      !candidate ||
      candidate.kind !== "ship" ||
      String(candidate.livingUniverseFlightID || "").trim() !== flightID
    ) {
      continue;
    }
    const candidateController = getControllerByEntityID(
      toPositiveInt(candidate.itemID, 0),
    );
    if (candidateController) {
      members.push({ controller: candidateController, entity: candidate });
    }
  }
  return members;
}

function publishNpcPursuitSighting(scene, entity, controller, targetEntity, nowMs) {
  if (!scene || !entity || !controller ||
    !npcEngagementPolicy.huntsFleeingTargets(npcEngagementPolicy.resolvePosture(entity))) return;
  for (const member of listNpcFlightPackMembers(scene, entity)) {
    hunterIntel.register(scene, member.entity, member.controller, nowMs);
  }
  hunterIntel.sight(scene, entity, controller, targetEntity, nowMs);
}

function clearNpcPursuitState(controller, nowMs = Date.now()) {
  if (!controller) {
    return;
  }
  hunterIntel.clear(controller, nowMs);
  controller._npcPursuitPoint = null;
  controller._npcPursuitTargetID = 0;
  controller._npcPursuitPostedAtMs = 0;
  controller._npcPursuitCharacterID = 0;
  controller._npcPursuitPublishedAtMs = 0;
}

// Owner F1 R4: a Living Universe hull its flight's escape plan is taking out of a lost fight (combatEscape) locks nothing.
// A hull with a live pirate hunt order keeps its target: the hunt owns targeting (CPL ruling 3 Nov 2026). A hunt that
// gave up (returning, or its order is gone) no longer counts.
// SPEC-journey-leave-holds-fire (b20): the same hold also covers every C1 LEAVE (runtime flag c1Leaving), above all a flight
// on a journey, which has no escape plan (combatEscape stays false: its hulls leave by their own flee warp). A wing with a
// hull held by a warp SCRAMBLER (+2) stays and fights (owner A, 4 Nov 2026): no hold while the scram lasts.
function escapeDropsTarget(entity, now) {
  if (!entity || !entity.livingUniverseFlightID || pirateHuntOrders.live(entity, now)) return false;
  if (entity.combatEscape === true) return true;
  const episode = c1LeaveLive(entity);
  return Boolean(episode) && !c1LeaveHeld(episode);
}

// ---- the C1 leave episode (SPEC-journey-leave-holds-fire, b20) ----------------------------------------------------------
// livingCombatPilotsRuntime opens one episode per leaving flight and hands it to each leaving hull: the grid it leaves, the
// wing's ONE shared flee point (IPL ruling 3 Nov 2026: the wing lands together), its hulls, and its callbacks. Memory only (a
// WeakMap, so it goes with the hull; entity.c1Leaving is the plain flag), never saved, no timer. It ends on every exit the
// runtime calls (fight verdict, release, escape end, dropGrid) and here, lazily, where it is read: the hull is off the grid it
// left (its warp landed elsewhere, its journey landed, it jumped) or the C1 group of that grid is gone. A cancelled warp keeps
// it (the hull is still on the grid).
const c1Leaves = new WeakMap();
const C1_LEAVE_SCRAM_STATUS = 2;
const C1_LEAVE_GRID_METERS = 250_000;   // one bubble (destiny/visibility BUBBLE_RADIUS_METERS)

function beginC1Leave(entity, episode) {
  if (!entity || !episode) return false;
  c1Leaves.set(entity, episode);
  entity.c1Leaving = true;
  return true;
}

function endC1Leave(entity, reason) {
  if (!entity || entity.c1Leaving !== true) return false;
  const episode = c1Leaves.get(entity) || null;
  c1Leaves.delete(entity);
  entity.c1Leaving = false;
  if (episode && typeof episode.onEnd === "function") {
    try { episode.onEnd(entity, reason, episode); } catch (_) { /* the flag is down whatever the callback does */ }
  }
  return true;
}

function c1LeaveOf(entity) {
  return entity && entity.c1Leaving === true ? c1Leaves.get(entity) || null : null;
}

function c1LeaveLive(entity) {
  const episode = c1LeaveOf(entity);
  if (!episode) {
    if (entity && entity.c1Leaving === true) entity.c1Leaving = false;
    return null;
  }
  if (toPositiveInt(entity.systemID, 0) !== toPositiveInt(episode.systemID, 0)) {
    endC1Leave(entity, "left-grid");
    return null;
  }
  if (!isEntityWarping(entity) && episode.position && entity.position &&
      distance(entity.position, episode.position) > C1_LEAVE_GRID_METERS) {
    endC1Leave(entity, "left-grid");
    return null;
  }
  if (typeof episode.live === "function" && episode.live() !== true) {
    endC1Leave(entity, "group-ended");
    return null;
  }
  return episode;
}

// Is the leaving wing held by a scrambler? Only hulls still in this episode count.
function c1LeaveHeld(episode) {
  for (const hull of (episode && episode.hulls) || []) {
    if (c1Leaves.get(hull) !== episode) continue;
    if ((Number(hostileModuleRuntime.getEntityWarpScrambleStatus(hull)) || 0) >= C1_LEAVE_SCRAM_STATUS) return true;
  }
  return false;
}

// A leaving hull of a JOURNEY flight flies its leave here (a plan flight's hulls are flown by fighterEscape): no lock, no gun,
// no point (its drones are recalled by the drone sweep, which reads escapeDropsTarget, and before its warp), it aligns to the
// wing's shared flee point and warps there after the usual align delay (sender nbl-flee). While a scrambler holds the wing it
// is not flown here: the episode's onStay hands the wing its fighting set and the normal think fights. True = think handled.
function flyC1JourneyLeave(scene, entity, controller, behaviorProfile, threat, now) {
  if (!entity || entity.combatEscape === true || pirateHuntOrders.live(entity, now)) return false;
  const episode = c1LeaveLive(entity);
  if (!episode || episode.journey !== true) return false;
  const held = c1LeaveHeld(episode);
  if (held !== (episode.staying === true)) {
    episode.staying = held;
    if (typeof episode.onStay === "function") {
      try { episode.onStay(held, episode); } catch (_) { /* the think goes on */ }
    }
  }
  if (held) return false;
  clearNpcCombatState(scene, entity, controller, {
    deactivateWeapons: true,
    clearTargets: true,
    stopShip: false,
    deactivatePropulsion: false,
  });
  controller.currentTargetID = 0;
  controller.returningHome = false;
  if (isEntityWarping(entity)) {
    scheduleNextThink(controller, behaviorProfile, now);
    return true;
  }
  const subject = threat || scene.getEntityByID(toPositiveInt(episode.attackerID, 0)) || null;
  const fleeWarp = (subject || episode.fleePoint)
    ? tryNpcFleeWarp(scene, entity, controller, subject, now)
    : null;
  if (fleeWarp && fleeWarp.handled === true) {
    controller.nextThinkAtMs = Math.max(now + 50, toFiniteNumber(fleeWarp.nextThinkAtMs, now + 1_000));
    return true;
  }
  if (episode.fleePoint) {
    syncNpcMovement(scene, entity, subject || entity, { movementMode: "goto", gotoPoint: episode.fleePoint });
  } else if (subject) {
    syncNpcMovement(scene, entity, subject, { movementMode: "flee" });
  }
  const wakeAtMs = toFiniteNumber(fleeWarp && fleeWarp.nextThinkAtMs, 0);
  scheduleNextThink(controller, behaviorProfile, now, wakeAtMs > 0 ? wakeAtMs : null);
  return true;
}

function handlePirateHuntOrder(scene, entity, controller, now, engagedTarget = null) {
  const order = pirateHuntOrders.get(entity, now);
  if (!order) return false;
  if (order.mode === "committed") {
    return pirateHuntMovement.committed(scene, entity, controller, order, now, engagedTarget);
  }
  if (isEntityWarping(entity, scene)) return true;
  // Hunting needs support; defending against an actual attacker does not.
  if (pirateHuntOrders.retaliating(controller, now)) return false;
  // A HULL THAT IS NOT HUNTING IS STILL ALLOWED TO BE IN A FIGHT.
  //
  // Everything below stands the hull down -- guns off, targets dropped -- and
  // for the two retreat modes it then flee-warps. With a hostile on the grid
  // that is not a gang declining a hunt, it is a gang leaving mid-fight, which
  // is exactly what a player sees as "they warped off while I was shooting
  // them". `stalking` is the deliberate exception: a scout's job is to be seen
  // by nobody, and 100 km of separation is the job.
  if (engagedTarget && order.mode !== "stalking") return false;
  clearNpcCombatState(scene, entity, controller, {
    deactivateWeapons: true, clearTargets: true, stopShip: false, deactivatePropulsion: false,
  });
  const target = order.targetID && scene.getEntityByID(order.targetID);
  const visible = target && hunterIntel.canSee(entity, target, now);
  if (["returning", "regrouping"].includes(order.mode) && visible) {
    const warp = tryNpcFleeWarp(scene, entity, controller, target, now, "hunt-retreat");
    if (!warp.handled) {
      syncNpcMovement(scene, entity, target, { movementMode: "flee" });
      syncNpcFleePropulsion(scene, entity);
    }
  } else if (order.mode === "stalking") {
    if (visible) {
      syncNpcMovement(scene, entity, target, { movementMode: "orbit", orbitDistanceMeters: 100000 });
      syncNpcFleePropulsion(scene, entity);
    }
    else tryNpcPredatorPursuit(scene, entity, controller, now);
  }
  return true;
}

const pirateHuntMovement = createPirateHuntMovement({
  warp: (scene, entity, controller, destination, options = {}) => beginNpcWarpToPoint(scene, entity, controller,
    destination, { ...options, warpSender: options.warpSender || "hunt-move" }),
  canSee: (...args) => hunterIntel.canSee(...args),
  pointRange: entity => pirateHuntEquipment.movement(entity, { orbitDistanceMeters: 1000 }).orbitDistanceMeters,
});

function tryNpcPredatorPursuit(scene, entity, controller, nowMs) {
  const idle = { handled: false, nextThinkAtMs: null };
  if (
    !scene ||
    !entity ||
    !controller ||
    !npcEngagementPolicy.huntsFleeingTargets(npcEngagementPolicy.resolvePosture(entity))
  ) {
    return idle;
  }
  // The border is where the hunt stops, and it is checked on the hunter rather
  // than on the mark: a gang that followed a player to the edge of lowsec has
  // nothing left to chase the moment it is standing in empire space.
  if (
    !npcEngagementPolicy.isHuntingGround(
      npcEngagementPolicy.resolveEntitySystemID(entity, controller),
    )
  ) {
    clearNpcPursuitState(controller, nowMs);
    return idle;
  }

  const huntOrder = pirateHuntOrders.get(entity, nowMs);
  if (huntOrder && ["returning", "regrouping", "staging"].includes(huntOrder.mode)) return idle;
  const fix = hunterIntel.destination(scene, entity, controller, nowMs, huntOrder?.targetID);
  if (!fix || distance(entity.position, fix.position) <= NPC_PURSUIT_WARP_MIN_DISTANCE_METERS) return idle;
  // Home intel is not combat permission. Public scan destinations do not re-run canHunt;
  // ordinary pursuit must still admit the actual player. Live hunt orders keep their own authority.
  const report = fix.report;
  if (report.targetCharacterID && !report.targetActorID && !report.targetFlightID && !report.targetNpcCorporationID &&
      !pirateHuntOrders.live(entity, nowMs) && eligibleHomeReporter(entity)) {
    const target = scene.getEntityByID(report.targetID);
    if (!target || isLivingPlayerTargetWithoutHostility(entity, target, nowMs)) return idle;
  }
  // Before commitment, scouts inspect public landmarks at 100 km. A private
  // probe fix does not authorize a close warp onto a ship they will not fight.
  if (huntOrder?.mode === "stalking" && !["scan", "gate"].includes(fix.report.source)) return idle;
  const destination = huntOrder?.mode === "stalking" ? huntOffset(fix.position, entity.position, 100000) : fix.position;
  return beginNpcWarpToPoint(scene, entity, controller, destination, {
    stateObject: controller,
    cooldownField: "_npcPursuitWarpAtMs",
    cooldownMs: NPC_PURSUIT_WARP_COOLDOWN_MS,
    nowMs,
    warpSender: "nbl-pursuit",
  });
}

// Owner finding F1 (3 Nov 2026): a Living Universe hull whose C1 verdict is FIGHT (runtime flag c1Fight, set and cleared by
// livingCombatPilotsRuntime) holds the grid with its wing: no loop warp takes it away, whichever posture branch asks. The pirate
// hunt's own movement keeps its warps (it has its own rules about fights).
const C1_FIGHT_WARP_SENDERS = new Set(["hunt-move", "hunt-retreat"]);

function beginNpcWarpToPoint(scene, entity, controller, destination, options = {}) {
  if (
    (entity && entity.c1Fight === true && !C1_FIGHT_WARP_SENDERS.has(options.warpSender)) ||
    flightFliesHull(scene, entity) ||
    !scene ||
    !entity ||
    !controller ||
    !destination ||
    hostileModuleRuntime.isEntityWarpScrambled(entity) === true
  ) {
    return {
      success: false,
      handled: false,
      nextThinkAtMs: null,
    };
  }

  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const stateObject =
    options.stateObject && typeof options.stateObject === "object"
      ? options.stateObject
      : controller;
  const cooldownField = String(options.cooldownField || "").trim();
  const cooldownMs = Math.max(0, toFiniteNumber(options.cooldownMs, 0));
  const lastWarpAtMs = Math.max(
    0,
    toFiniteNumber(
      cooldownField && stateObject
        ? stateObject[cooldownField]
        : 0,
      0,
    ),
  );
  if (lastWarpAtMs > 0 && (nowMs - lastWarpAtMs) < cooldownMs) {
    return {
      success: false,
      handled: true,
      nextThinkAtMs: lastWarpAtMs + cooldownMs,
    };
  }

  if (isEntityWarping(entity, scene)) {
    return {
      success: true,
      handled: true,
      nextThinkAtMs: Math.max(
        nowMs + 1_000,
        toFiniteNumber(controller.nextThinkAtMs, nowMs + 1_000),
      ),
    };
  }

  let arrival = destination;
  if (entity.livingUniverseFlightID) {
    try { arrival = reserveArrivalPoints(scene, [entity], [destination], nowMs)[0]; }
    catch { return { success: false, handled: false, nextThinkAtMs: nowMs + 1000 }; }
  }
  // The warp is asked for first: one a sphere refuses leaves the NPC
  // as it was, as retail's NPCWarpTo does (behaviors/entity.py L52-72). The
  // warp itself replaces the NPC's movement (EntityWarpIn stops the Ball),
  // so no Stop goes before it: queued after it, a Stop would cancel it.
  const previousWarpAtMs = cooldownField && stateObject && typeof stateObject === "object"
    ? stateObject[cooldownField]
    : undefined;
  const warpResult = getNpcRuntime().warpToPoint(
    entity.itemID,
    arrival,
    {
      forceImmediateStart: false,
      broadcastWarpStartToVisibleSessions: true,
      // LU hulls already land on a reserved, spaced arrival point (reserveArrivalPoints above);
      // 261108.1's 20 km NPC warp jitter applies to stock NPCs only (CPL G3 binding).
      jitterRadiusMeters: entity.livingUniverseFlightID ? 0 : NPC_WARP_JITTER_RADIUS_METERS,
      // Refused when its queued order applies: the warp never
      // happened, so it costs no cooldown (npcRuntime wakes the NPC at once).
      onRefusedWhenApplied() {
        if (cooldownField && stateObject && typeof stateObject === "object") {
          stateObject[cooldownField] = previousWarpAtMs;
        }
      },
      // LU: who ordered this warp, for the [LivingWarp] line (owner F1, 3 Nov 2026).
      warpSender: options.warpSender,
    },
  );
  if (!(warpResult && warpResult.success)) {
    return {
      success: false,
      handled: false,
      nextThinkAtMs: null,
    };
  }
  deactivateNpcWeapons(scene, entity);
  deactivateNpcPropulsion(scene, entity);
  clearNpcTargetLocks(scene, entity);
  if (entity.livingUniverseFlightID) {
    require("./ambientTraffic/livingUniverseRuntime").getDefaultLivingUniverseRuntime({ create: false })
      ?.machines.recallHullDroneWing(entity);
  }

  if (cooldownField && stateObject && typeof stateObject === "object") {
    stateObject[cooldownField] = nowMs;
  }
  return {
    success: true,
    handled: true,
    nextThinkAtMs: toFiniteNumber(
      warpResult &&
      warpResult.data &&
      warpResult.data.ingressCompleteAtMs,
      nowMs + cooldownMs,
    ),
  };
}

function beginDrifterWarp(scene, entity, controller, destination, cooldownField, nowMs) {
  const drifterState = ensureDrifterCombatState(controller, entity, scene, nowMs);
  if (!drifterState) {
    return {
      success: false,
      handled: false,
      nextThinkAtMs: null,
    };
  }

  const cooldownMs =
    cooldownField === "lastRegroupWarpAtMs"
      ? DRIFTER_REGROUP_WARP_COOLDOWN_MS
      : DRIFTER_PURSUIT_WARP_COOLDOWN_MS;
  return beginNpcWarpToPoint(
    scene,
    entity,
    controller,
    destination,
    {
      stateObject: drifterState,
      cooldownField,
      cooldownMs,
      nowMs,
      warpSender: "nbl-drifter",
    },
  );
}

function tryDrifterPursuitOrRegroup(scene, entity, controller, behaviorProfile, nowMs) {
  if (!isDrifterNpcEntity(entity, behaviorProfile)) {
    return {
      handled: false,
      nextThinkAtMs: null,
    };
  }

  const drifterState = ensureDrifterCombatState(controller, entity, scene, nowMs);
  if (!drifterState) {
    return {
      handled: false,
      nextThinkAtMs: null,
    };
  }

  const lastPursuitPostedAtMs = Math.max(
    0,
    toFiniteNumber(drifterState.lastPursuitPostedAtMs, 0),
  );
  const pursuitEnabled = isDrifterPursuitWarpEnabled(behaviorProfile);
  const regroupEnabled = isDrifterPackRegroupEnabled(behaviorProfile);
  const pursuitPosition =
    drifterState.lastPursuitPosition &&
    typeof drifterState.lastPursuitPosition === "object"
      ? drifterState.lastPursuitPosition
      : null;
  if (
    pursuitEnabled &&
    pursuitPosition &&
    lastPursuitPostedAtMs > 0 &&
    (nowMs - lastPursuitPostedAtMs) <= DRIFTER_PURSUIT_LOCATION_MEMORY_MS &&
    distance(entity.position, pursuitPosition) > DRIFTER_WARP_MIN_DISTANCE_METERS
  ) {
    return beginDrifterWarp(
      scene,
      entity,
      controller,
      pursuitPosition,
      "lastPursuitWarpAtMs",
      nowMs,
    );
  }

  const leader = resolveDrifterPackLeader(scene, controller, entity);
  const leaderEntity = leader && leader.entity;
  if (
    regroupEnabled &&
    leader &&
    leaderEntity &&
    toPositiveInt(leaderEntity.itemID, 0) !== toPositiveInt(entity.itemID, 0) &&
    entity.bubbleID &&
    leaderEntity.bubbleID &&
    entity.bubbleID !== leaderEntity.bubbleID
  ) {
    const regroupDestination = resolveDrifterPursuitPoint(leaderEntity);
    if (
      regroupDestination &&
      distance(entity.position, regroupDestination) > DRIFTER_WARP_MIN_DISTANCE_METERS
    ) {
      return beginDrifterWarp(
        scene,
        entity,
        controller,
        regroupDestination,
        "lastRegroupWarpAtMs",
        nowMs,
      );
    }
  }

  return {
    handled: false,
    nextThinkAtMs: null,
  };
}

function activateNpcHostileModuleOnTarget(scene, entity, moduleEntry, targetEntity) {
  if (!scene || !entity || !moduleEntry || !moduleEntry.moduleItem || !targetEntity) {
    return false;
  }

  const moduleItem = moduleEntry.moduleItem;
  const activeEffect = getNpcCombatPort(scene).effect(entity, moduleItem && moduleItem.itemID);
  if (activeEffect && toPositiveInt(activeEffect.targetID, 0) === toPositiveInt(targetEntity.itemID, 0)) {
    return true;
  }
  if (activeEffect) {
    getNpcCombatPort(scene).deactivateGenericModule(entity, moduleItem.itemID, {
      reason: "npc",
      deferUntilCycle: false,
    });
  }
  const activationResult = getNpcCombatPort(scene).activateGenericModule(entity,
    moduleItem,
    moduleEntry.effectName || null,
    {
      targetID: targetEntity.itemID,
    },
  );
  return Boolean(activationResult && activationResult.success);
}

function syncDrifterCombatSystems(scene, entity, controller, behaviorProfile, targetEntity, options = {}) {
  const superweaponModule = getNpcSuperweaponModules(entity)[0] || null;
  const drifterBehaviorEnabled = isDrifterNpcEntity(entity, behaviorProfile);
  if (
    !scene ||
    !entity ||
    !controller ||
    !targetEntity ||
    (
      !drifterBehaviorEnabled &&
      !superweaponModule
    )
  ) {
    return {
      forceMaintainLock: false,
      suppressWeapons: false,
      suppressHostiles: false,
      nextThinkOverrideMs: null,
      preservedModuleIDs: [],
    };
  }

  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  if (drifterBehaviorEnabled) {
    maybeRequestDrifterReinforcements(
      scene,
      entity,
      controller,
      behaviorProfile,
      targetEntity,
      nowMs,
    );
  }

  if (!superweaponModule) {
    return {
      forceMaintainLock: false,
      suppressWeapons: false,
      suppressHostiles: false,
      nextThinkOverrideMs: null,
      preservedModuleIDs: [],
    };
  }

  const drifterState = ensureDrifterCombatState(controller, entity, scene, nowMs);
  if (!drifterState) {
    return {
      forceMaintainLock: false,
      suppressWeapons: false,
      suppressHostiles: false,
      nextThinkOverrideMs: null,
      preservedModuleIDs: [],
    };
  }

  const cycleMs = getDrifterSuperweaponCycleMs(entity);
  const activeSuperweaponEffect = getNpcCombatPort(scene).effect(entity, superweaponModule.itemID);
  const scrambleEntry = getNpcHostileModules(entity).find((entry) => {
    const effectName = String(entry && entry.effectName || "").trim().toLowerCase();
    return effectName === "warpscrambleforentity" || effectName === "behaviorwarpscramble";
  }) || null;
  const scrambleModuleID = toPositiveInt(
    scrambleEntry && scrambleEntry.moduleItem && scrambleEntry.moduleItem.itemID,
    0,
  );
  if (activeSuperweaponEffect) {
    setNpcTurboShieldState(scene, entity, TURBO_SHIELD_STATE_ACTIVE, drifterState);
    drifterState.superweaponReady = false;
    drifterState.waitingForTurboShieldResistive = true;
    drifterState.nextSuperweaponReadyAtMs = 0;
    setNpcScanResolutionOverride(entity, drifterState.baseScanResolution);
    stopNpcMovement(scene, entity);
    if (scrambleEntry) {
      activateNpcHostileModuleOnTarget(scene, entity, scrambleEntry, targetEntity);
    }
    deactivateNpcWeapons(scene, entity, {
      excludeModuleIDs: scrambleModuleID > 0 ? [scrambleModuleID] : [],
    });
    return {
      forceMaintainLock: true,
      suppressWeapons: true,
      suppressHostiles: true,
      nextThinkOverrideMs: Math.max(
        nowMs + 50,
        toFiniteNumber(
          activeSuperweaponEffect.deactivateAtMs,
          activeSuperweaponEffect.nextCycleAtMs,
        ),
      ),
      preservedModuleIDs: scrambleModuleID > 0 ? [scrambleModuleID] : [],
    };
  }

  // The extracted Drifter behavior enables the first shot, as well as later
  // shots, on the turbo-shield RESISTIVE state. The hull's superweapon duration
  // describes its activation; it must not arm a fresh, fully shielded Drifter.
  const waitingForShieldRearm = drifterBehaviorEnabled ||
    drifterState.waitingForTurboShieldResistive === true;
  const currentTurboShieldState = Number.isFinite(Number(entity && entity.component_turboshield))
    ? Math.trunc(Number(entity && entity.component_turboshield))
    : Math.trunc(Number(drifterState.turboShieldState));
  const superweaponReady = waitingForShieldRearm
    ? currentTurboShieldState === TURBO_SHIELD_STATE_RESISTIVE
    : toFiniteNumber(drifterState.nextSuperweaponReadyAtMs, 0) <= nowMs;
  drifterState.superweaponReady = superweaponReady;
  if (superweaponReady) {
    drifterState.waitingForTurboShieldResistive = false;
    setNpcTurboShieldState(scene, entity, TURBO_SHIELD_STATE_RESISTIVE, drifterState);
    setNpcScanResolutionOverride(
      entity,
      Math.max(
        toFiniteNumber(drifterState.baseScanResolution, 0),
        DRIFTER_SUPERWEAPON_SCAN_RESOLUTION,
      ),
    );
  } else if (!waitingForShieldRearm) {
    setNpcTurboShieldState(scene, entity, TURBO_SHIELD_STATE_ACTIVE, drifterState);
    setNpcScanResolutionOverride(entity, drifterState.baseScanResolution);
  } else {
    setNpcScanResolutionOverride(entity, drifterState.baseScanResolution);
  }

  if (!superweaponReady) {
    return {
      forceMaintainLock: false,
      suppressWeapons: false,
      suppressHostiles: false,
      nextThinkOverrideMs: waitingForShieldRearm
        ? null
        : toFiniteNumber(drifterState.nextSuperweaponReadyAtMs, null),
      preservedModuleIDs: [],
    };
  }

  const lockedTargets = scene.getTargetsForEntity(entity);
  const pendingTargetLocks = scene.getSortedPendingTargetLocks(entity);
  const hasDesiredLock = lockedTargets.includes(targetEntity.itemID);
  const pendingLock = pendingTargetLocks.find(
    (entry) => toPositiveInt(entry && entry.targetID, 0) === toPositiveInt(targetEntity.itemID, 0),
  ) || null;
  if (!hasDesiredLock) {
    return {
      forceMaintainLock: true,
      suppressWeapons: false,
      suppressHostiles: false,
      nextThinkOverrideMs: pendingLock
        ? toFiniteNumber(pendingLock.completeAtMs, null)
        : nowMs + DRIFTER_SUPERWEAPON_RETRY_MS,
      preservedModuleIDs: [],
    };
  }

  if (scrambleEntry) {
    activateNpcHostileModuleOnTarget(scene, entity, scrambleEntry, targetEntity);
  }

  deactivateNpcWeapons(scene, entity, {
    excludeModuleIDs: scrambleModuleID > 0 ? [scrambleModuleID] : [],
  });
  stopNpcMovement(scene, entity);

  const activationResult = getNpcCombatPort(scene).activateGenericModule(entity,
    superweaponModule,
    String(superweaponModule.npcEffectName || "").trim() || null,
    {
      targetID: targetEntity.itemID,
    },
  );
  if (!(activationResult && activationResult.success)) {
    return {
      forceMaintainLock: true,
      suppressWeapons: true,
      suppressHostiles: true,
      nextThinkOverrideMs: nowMs + DRIFTER_SUPERWEAPON_RETRY_MS,
      preservedModuleIDs: scrambleModuleID > 0 ? [scrambleModuleID] : [],
    };
  }

  drifterState.superweaponReady = false;
  drifterState.waitingForTurboShieldResistive = true;
  drifterState.nextSuperweaponReadyAtMs = 0;
  drifterState.turboShieldDepletionConsumed = true;
  drifterState.lastSuperweaponTargetID = toPositiveInt(targetEntity.itemID, 0);
  drifterState.pendingPoddingOwnerID =
    resolveCombatActorClass(targetEntity) === "player"
      ? toPositiveInt(targetEntity.ownerID, 0)
      : 0;
  setNpcTurboShieldState(scene, entity, TURBO_SHIELD_STATE_ACTIVE, drifterState);
  setNpcScanResolutionOverride(entity, drifterState.baseScanResolution);

  const refreshedEffect = getNpcCombatPort(scene).effect(entity, superweaponModule.itemID);
  return {
    forceMaintainLock: true,
    suppressWeapons: true,
    suppressHostiles: true,
    nextThinkOverrideMs: refreshedEffect
      ? Math.max(
          nowMs + 50,
          toFiniteNumber(refreshedEffect.deactivateAtMs, refreshedEffect.nextCycleAtMs),
        )
      : nowMs + cycleMs,
    preservedModuleIDs: scrambleModuleID > 0 ? [scrambleModuleID] : [],
  };
}

function resolveCombatActorClass(entity) {
  if (!entity) {
    return null;
  }
  if (entity.flashpointRole === "observatory") return "npc";
  if (
    ["protected", "dread", "array", "objective"].includes(entity.homefrontRole)
  )
    return "npc";

  if (entity.kind === "drone") {
    return "drone";
  }

  if (entity.kind !== "ship") {
    return null;
  }

  if (
    entity.session &&
    toPositiveInt(entity.session.characterID, 0) > 0
  ) {
    return "player";
  }

  const npcEntityType = String(entity.npcEntityType || "").trim().toLowerCase();
  if (npcEntityType === ENTITY_TYPE.CONCORD) {
    return ENTITY_TYPE.CONCORD;
  }
  if (npcEntityType === ENTITY_TYPE.NPC) {
    return ENTITY_TYPE.NPC;
  }

  return null;
}

function getEntityCharacterID(entity) {
  if (!entity || (entity.kind !== "ship" && entity.kind !== "drone")) {
    return 0;
  }

  return toPositiveInt(
    entity.session && entity.session.characterID
      ? entity.session.characterID
      : entity.controllerOwnerID ?? entity.ownerID ?? entity.pilotCharacterID ?? entity.characterID,
    0,
  );
}

function isPlayerShip(entity) {
  return resolveCombatActorClass(entity) === "player";
}

function isIgnoredInvulnerablePlayer(target) {
  const targetClass = resolveCombatActorClass(target);
  if (targetClass !== ENTITY_TYPE.PLAYER && targetClass !== ENTITY_TYPE.DRONE) {
    return false;
  }

  return isCharacterInvulnerable(getEntityCharacterID(target));
}

function resolveAutoAggroTargetClasses(behaviorProfile) {
  const explicitClasses = normalizeTargetClassList(
    behaviorProfile && behaviorProfile.autoAggroTargetClasses,
  );
  if (
    explicitClasses.length > 0 ||
    (
      behaviorProfile &&
      Object.prototype.hasOwnProperty.call(behaviorProfile, "autoAggroTargetClasses")
    )
  ) {
    return explicitClasses;
  }

  const targetPreference = String(
    behaviorProfile && behaviorProfile.targetPreference || "preferredTargetThenNearestPlayer",
  )
    .trim()
    .toLowerCase();
  switch (targetPreference) {
    case "none":
    case "preferredtargetonly":
      return [];
    case "nearestnpc":
    case "preferredtargetthennearestnpc":
    case "preferredtargetthennearestrat":
      return [ENTITY_TYPE.NPC];
    case "preferredtargetthennearestnonconcord":
      return [ENTITY_TYPE.PLAYER, ENTITY_TYPE.NPC];
    case "nearesteligible":
    case "preferredtargetthennearesteligible":
      return [ENTITY_TYPE.PLAYER, ENTITY_TYPE.NPC, ENTITY_TYPE.CONCORD];
    case "nearestplayer":
    case "preferredtargetthennearestplayer":
    default:
      return ["player"];
  }
}

function resolveProximityAggroTargetClasses(behaviorProfile) {
  const explicitClasses = normalizeTargetClassList(
    behaviorProfile && behaviorProfile.proximityAggroTargetClasses,
  );
  if (
    explicitClasses.length > 0 ||
    (
      behaviorProfile &&
      Object.prototype.hasOwnProperty.call(behaviorProfile, "proximityAggroTargetClasses")
    )
  ) {
    return explicitClasses;
  }
  return resolveAutoAggroTargetClasses(behaviorProfile);
}

function normalizeChanceFraction(value, fallback = 0) {
  const numeric = toFiniteNumber(value, fallback);
  const fraction = numeric > 1 && numeric <= 100
    ? numeric / 100
    : numeric;
  return Math.max(0, Math.min(1, fraction));
}

function normalizeBehaviorOverrides(overrides) {
  if (!overrides || typeof overrides !== "object") {
    return {};
  }

  const normalized = {};
  const booleanFields = [
    "autoAggro",
    "autoActivateWeapons",
    "returnToHomeWhenIdle",
    "allowPodKill",
    "allowFriendlyNpcTargets",
    "idleAnchorOrbit",
    "useChasePropulsion",
    "allowTargetSwitching",
    "useSdeChaseVelocity",
    "warpOffWhenTargeted",
    "allowEscape", // pilot brain: the owning feature lets this hull warp off before it dies
  ];
  for (const field of booleanFields) {
    if (overrides[field] !== undefined) {
      normalized[field] = overrides[field] === true;
    }
  }

  const numericFields = [
    "thinkIntervalMs",
    "orbitDistanceMeters",
    "followRangeMeters",
    "aggressionRangeMeters",
    "proximityAggroRangeMeters",
    "leashRangeMeters",
    "homeArrivalMeters",
    "idleAnchorOrbitDistanceMeters",
    "chasePropulsionActivateDistanceMeters",
    "chasePropulsionDeactivateDistanceMeters",
    "ignoreDronesBelowSignatureRadius",
    "targetSwitchIntervalMs",
    "targetSwitchChanceToNotSwitch",
    "cruiseSpeedMetersPerSecond",
    "chaseMaxVelocityMetersPerSecond",
    "chaseMaxDistanceMeters",
    "chaseMaxDelayMs",
    "chaseMaxDelayChance",
    "chaseMaxDurationMs",
    "chaseMaxDurationChance",
    "idleApproachPlayerRangeMeters",
  ];
  for (const field of numericFields) {
    if (overrides[field] !== undefined) {
      normalized[field] = Math.max(0, toFiniteNumber(overrides[field], 0));
    }
  }
  if (normalized.targetSwitchChanceToNotSwitch !== undefined) {
    normalized.targetSwitchChanceToNotSwitch = normalizeChanceFraction(
      normalized.targetSwitchChanceToNotSwitch,
      0,
    );
  }
  if (normalized.chaseMaxDelayChance !== undefined) {
    normalized.chaseMaxDelayChance = normalizeChanceFraction(
      normalized.chaseMaxDelayChance,
      0,
    );
  }
  if (normalized.chaseMaxDurationChance !== undefined) {
    normalized.chaseMaxDurationChance = normalizeChanceFraction(
      normalized.chaseMaxDurationChance,
      1,
    );
  }

  if (overrides.movementMode !== undefined) {
    normalized.movementMode = String(overrides.movementMode || "").trim().toLowerCase() || "orbit";
  }
  if (overrides.targetPreference !== undefined) {
    normalized.targetPreference =
      String(overrides.targetPreference || "").trim() ||
      "preferredTargetThenNearestPlayer";
  }
  if (overrides.autoAggroTargetClasses !== undefined) {
    normalized.autoAggroTargetClasses = normalizeTargetClassList(
      overrides.autoAggroTargetClasses,
    );
  }
  if (overrides.proximityAggroTargetClasses !== undefined) {
    normalized.proximityAggroTargetClasses = normalizeTargetClassList(
      overrides.proximityAggroTargetClasses,
    );
  }
  if (overrides.syntheticChasePropulsionTier !== undefined) {
    const normalizedTier = String(
      overrides.syntheticChasePropulsionTier || "",
    ).trim().toLowerCase();
    if (
      normalizedTier === "small" ||
      normalizedTier === "medium" ||
      normalizedTier === "large"
    ) {
      normalized.syntheticChasePropulsionTier = normalizedTier;
    }
  }

  return normalized;
}

function resolveEffectiveBehaviorProfile(controller) {
  return {
    ...(controller && controller.behaviorProfile ? controller.behaviorProfile : {}),
    ...normalizeBehaviorOverrides(controller && controller.behaviorOverrides),
  };
}

function isCapsuleEntity(entity) {
  return Boolean(
    entity &&
    entity.kind === "ship" &&
    toPositiveInt(entity.groupID, 0) === CAPSULE_GROUP_ID,
  );
}

function isEntityInActiveWarp(entity) {
  return Boolean(
    entity &&
      entity.kind === "ship" &&
      isEntityInCanonicalActiveWarp(entity),
  );
}

function isEntityCloakedForCombatTargeting(entity) {
  return toPositiveInt(
    entity && (
      entity.isCloaked ??
      entity.cloakMode ??
      entity.cloaked
    ),
    0,
  ) > 0;
}

function isTargetWithinEntityVisibilityScope(entity, target) {
  return canEntitiesInteractLocally(entity, target);
}

function isValidManualMovementTarget(entity, target) {
  return Boolean(
    entity &&
    target &&
    target.itemID !== entity.itemID &&
    target.position,
  );
}

function findNearestCombatTarget(scene, entity, maxRangeMeters, options = {}) {
  const maxRange = Math.max(0, toFiniteNumber(maxRangeMeters, 0));
  const allowedTargetClasses = normalizeTargetClassList(
    options.allowedTargetClasses,
  );
  if (allowedTargetClasses.length === 0) {
    return null;
  }

  let bestTarget = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const candidate of scene.dynamicEntities.values()) {
    const candidateClass = resolveCombatActorClass(candidate);
    if (
      (
        !allowedTargetClasses.includes(candidateClass) &&
        !isDeclaredHostileNpcPair(entity, candidate)
      ) ||
      !isValidCombatTarget(entity, candidate, options)
    ) {
      continue;
    }
    if (entity.bubbleID && candidate.bubbleID && entity.bubbleID !== candidate.bubbleID) {
      continue;
    }

    const candidateDistance = getSurfaceDistance(entity, candidate);
    if (maxRange > 0 && candidateDistance > maxRange) {
      continue;
    }
    const currentTargetID = toPositiveInt(
      options.currentTargetID ?? options.preferredTargetID,
      0,
    );
    const candidateScore =
      candidateDistance -
      (
        currentTargetID > 0 &&
        toPositiveInt(candidate && candidate.itemID, 0) === currentTargetID
          ? 1_000
          : 0
      ) -
      (candidateClass === "player" ? 250 : 0);
    if (candidateScore < bestScore) {
      bestScore = candidateScore;
      bestTarget = candidate;
    }
  }

  return bestTarget;
}

function hasOwnField(object, fieldName) {
  return Boolean(
    object &&
    typeof object === "object" &&
    Object.prototype.hasOwnProperty.call(object, fieldName)
  );
}

function resolveNpcTargetSwitchPolicy(behaviorProfile) {
  const explicit = hasOwnField(behaviorProfile, "allowTargetSwitching");
  const enabled = explicit && behaviorProfile.allowTargetSwitching === true;
  return {
    explicit,
    enabled,
    intervalMs: enabled
      ? Math.max(
          0,
          toFiniteNumber(
            behaviorProfile && behaviorProfile.targetSwitchIntervalMs,
            NPC_TARGET_SWITCH_INTERVAL_MS,
          ),
        )
      : 0,
    chanceToNotSwitch: enabled
      ? normalizeChanceFraction(
          behaviorProfile && behaviorProfile.targetSwitchChanceToNotSwitch,
          0,
        )
      : 0,
  };
}

function isValidBehaviorCombatTarget(
  entity,
  target,
  allowedTargetClasses,
  maxRangeMeters,
  options = {},
) {
  const targetClass = resolveCombatActorClass(target);
  if (
    allowedTargetClasses.length > 0 &&
    !allowedTargetClasses.includes(targetClass)
  ) {
    return false;
  }
  if (!isValidCombatTarget(entity, target, options)) {
    return false;
  }
  const maxRange = Math.max(0, toFiniteNumber(maxRangeMeters, 0));
  return maxRange <= 0 || getSurfaceDistance(entity, target) <= maxRange;
}

function scheduleNpcTargetSwitchCheck(controller, policy, nowMs) {
  if (!controller || !(policy && policy.enabled)) {
    return;
  }
  const intervalMs = Math.max(0, toFiniteNumber(policy.intervalMs, 0));
  controller._nextNpcTargetSwitchAtMs =
    intervalMs > 0 ? nowMs + intervalMs : nowMs;
}

function recordNpcBehaviorTargetSelection(
  controller,
  policy,
  nowMs,
  previousTargetID,
  nextTargetID,
) {
  if (!(controller && policy && policy.enabled)) {
    return;
  }
  const previousID = toPositiveInt(previousTargetID, 0);
  const nextID = toPositiveInt(nextTargetID, 0);
  if (previousID > 0 && nextID > 0 && previousID !== nextID) {
    controller._lastNpcTargetSwitchAtMs = nowMs;
  }
  if (nextID > 0) {
    scheduleNpcTargetSwitchCheck(controller, policy, nowMs);
  }
}

function resolveNpcChaseVelocityPolicy(behaviorProfile) {
  const explicit = hasOwnField(behaviorProfile, "useSdeChaseVelocity");
  const enabled = explicit && behaviorProfile.useSdeChaseVelocity === true;
  const cruiseSpeed = Math.max(
    0,
    toFiniteNumber(behaviorProfile && behaviorProfile.cruiseSpeedMetersPerSecond, 0),
  );
  const chaseMaxVelocity = Math.max(
    0,
    toFiniteNumber(behaviorProfile && behaviorProfile.chaseMaxVelocityMetersPerSecond, 0),
  );
  const chaseDistance = Math.max(
    0,
    toFiniteNumber(behaviorProfile && behaviorProfile.chaseMaxDistanceMeters, 0),
  );
  return {
    explicit,
    enabled:
      enabled &&
      cruiseSpeed > 0 &&
      chaseMaxVelocity > cruiseSpeed &&
      chaseDistance > 0 &&
      behaviorProfile.useChasePropulsion !== true,
    cruiseSpeed,
    chaseMaxVelocity,
    chaseDistance,
    maxDelayMs: Math.max(
      0,
      toFiniteNumber(behaviorProfile && behaviorProfile.chaseMaxDelayMs, 0),
    ),
    maxDelayChance: normalizeChanceFraction(
      behaviorProfile && behaviorProfile.chaseMaxDelayChance,
      0,
    ),
    maxDurationMs: Math.max(
      0,
      toFiniteNumber(behaviorProfile && behaviorProfile.chaseMaxDurationMs, 0),
    ),
    maxDurationChance: normalizeChanceFraction(
      behaviorProfile && behaviorProfile.chaseMaxDurationChance,
      1,
    ),
  };
}

function rollChance(chance) {
  const normalizedChance = normalizeChanceFraction(chance, 0);
  if (normalizedChance <= 0) {
    return false;
  }
  if (normalizedChance >= 1) {
    return true;
  }
  return random() < normalizedChance;
}

// The speed modifiers an NPC's chase and cruise speeds are taken through:
// webs and other hostile effects on it, and its Abyssal pocket's weather (Dark
// Matter's max-velocity bonus). The speed an NPC is set to and the speed a
// think compares it with both read this one list, so they agree and a think
// at an unchanged speed queues nothing.
function collectNpcChaseSpeedModifierEntries(entity) {
  return [
    ...hostileModuleRuntime.collectModifierEntriesForTarget(entity),
    ...require("../../abyssal").weatherPolicy
      .collectAbyssalNpcShipAttributeModifierEntriesForEntity(entity),
  ];
}

// The max speed an NPC has in `mode` ("chase" or "cruise"), after webs,
// weather and other speed modifiers on it; 0 when the policy gives none.
function resolveNpcChaseModeMaxVelocity(entity, mode, policy) {
  if (!entity || !(policy && policy.enabled)) {
    return 0;
  }
  const desiredMaxVelocity =
    mode === "chase"
      ? policy.chaseMaxVelocity
      : policy.cruiseSpeed;
  if (desiredMaxVelocity <= 0) {
    return 0;
  }
  return resolveNpcChaseMaxVelocity(
    desiredMaxVelocity,
    collectNpcChaseSpeedModifierEntries(entity),
  );
}

function setNpcChaseVelocityMode(entity, mode, policy) {
  if (!entity || !(policy && policy.enabled)) {
    return false;
  }
  const normalizedMode = mode === "chase" ? "chase" : "cruise";
  const desiredMaxVelocity =
    normalizedMode === "chase"
      ? policy.chaseMaxVelocity
      : policy.cruiseSpeed;
  if (desiredMaxVelocity <= 0) {
    return false;
  }

  const effectiveMaxVelocity = resolveNpcChaseMaxVelocity(
    desiredMaxVelocity,
    collectNpcChaseSpeedModifierEntries(entity),
  );
  const previousMaxVelocity = toFiniteNumber(entity.maxVelocity, 0);
  applyNpcChaseMaxVelocityCommand(entity, effectiveMaxVelocity);
  entity._npcSdeChaseVelocityMode = normalizedMode;
  entity._npcSdeCruiseSpeedMetersPerSecond = policy.cruiseSpeed;
  entity._npcSdeChaseMaxVelocityMetersPerSecond = policy.chaseMaxVelocity;
  return Math.abs(previousMaxVelocity - effectiveMaxVelocity) > 0.001;
}

function broadcastNpcChaseVelocityChange(scene, entity, previousState = {}) {
  if (
    scene &&
    typeof scene.broadcastShipPrimeUpdates === "function" &&
    entity &&
    entity.kind === "ship"
  ) {
    scene.broadcastShipPrimeUpdates(entity, {
      previousState,
    });
  }
}

function applyNpcChaseVelocityMode(scene, entity, mode, policy) {
  // A max speed change is movement: it waits in the Movement queue and
  // applies at the next Destiny tick. Nothing is queued when the NPC is
  // already in this mode and nothing else waits for it.
  const modeMaxVelocity = resolveNpcChaseModeMaxVelocity(entity, mode, policy);
  if (
    modeMaxVelocity > 0 &&
    typeof (scene && scene.queueMovementChange) === "function" &&
    (
      entity._npcSdeChaseVelocityMode !== (mode === "chase" ? "chase" : "cruise") ||
      (typeof scene.hasQueuedMovementChange === "function" && scene.hasQueuedMovementChange(entity)) ||
      Math.abs(toFiniteNumber(entity.maxVelocity, 0) - modeMaxVelocity) > 0.001
    ) &&
    scene.queueMovementChange(
      entity,
      "npcChaseVelocity",
      () => applyNpcChaseVelocityMode(scene, entity, mode, policy),
    )
  ) {
    return true;
  }
  const previousState = {
    inertia: entity && entity.inertia,
    mass: entity && entity.mass,
    maxVelocity: entity && entity.maxVelocity,
  };
  const changed = setNpcChaseVelocityMode(entity, mode, policy);
  if (changed) {
    broadcastNpcChaseVelocityChange(scene, entity, previousState);
  }
  return changed;
}

function syncNpcChaseVelocity(scene, entity, controller, behaviorProfile, target) {
  if (flightFliesHull(scene, entity)) return { active: false, mode: "flight", changed: false };
  if (String(entity?.dungeonEncounterKey || "").startsWith("fw-open:") &&
      !require("../../services/faction/fwOpenRuntime").hasPlayerPropulsion(scene, entity)) {
    behaviorProfile = { ...behaviorProfile, useSdeChaseVelocity: false };
    const cruise = resolveNpcChaseVelocityPolicy(behaviorProfile);
    if (cruise.cruiseSpeed > 0 && behaviorProfile.useChasePropulsion !== true) {
      applyNpcChaseVelocityMode(scene, entity, "cruise", { ...cruise, enabled: true });
    }
  }
  const policy = resolveNpcChaseVelocityPolicy(behaviorProfile);
  if (!policy.explicit) {
    return {
      active: false,
      mode: "unmanaged",
      changed: false,
    };
  }

  if (!(policy && policy.enabled)) {
    if (controller) {
      delete controller._npcChasePendingUntilMs;
      delete controller._npcChaseActiveUntilMs;
      delete controller._npcChaseTargetID;
    }
    return {
      active: false,
      mode: "disabled",
      // Disabling SDE chase after it has already changed a live Ball must
      // release that speed through the ordinary movement/prime-update owner.
      // Other disabled policies and actors never managed by SDE stay untouched.
      changed: behaviorProfile.useSdeChaseVelocity === false && behaviorProfile.useChasePropulsion !== true && entity?._npcSdeChaseVelocityMode === "chase" && policy.cruiseSpeed > 0
        ? applyNpcChaseVelocityMode(scene, entity, "cruise", { ...policy, enabled: true })
        : false,
    };
  }

  const nowMs = Math.max(
    0,
    toFiniteNumber(
      scene && scene.getCurrentSimTimeMs && scene.getCurrentSimTimeMs(),
      Date.now(),
    ),
  );
  const targetID = toPositiveInt(target && target.itemID, 0);
  if (!target || !targetID) {
    if (controller) {
      delete controller._npcChasePendingUntilMs;
      delete controller._npcChaseActiveUntilMs;
      delete controller._npcChaseTargetID;
    }
    return {
      active: false,
      mode: "cruise",
      changed: applyNpcChaseVelocityMode(scene, entity, "cruise", policy),
    };
  }

  if (
    controller &&
    toPositiveInt(controller._npcChaseTargetID, 0) > 0 &&
    toPositiveInt(controller._npcChaseTargetID, 0) !== targetID
  ) {
    delete controller._npcChasePendingUntilMs;
    delete controller._npcChaseActiveUntilMs;
  }
  if (controller) {
    controller._npcChaseTargetID = targetID;
  }

  const surfaceDistanceMeters = getSurfaceDistance(entity, target);
  if (surfaceDistanceMeters <= policy.chaseDistance) {
    if (controller) {
      delete controller._npcChasePendingUntilMs;
      delete controller._npcChaseActiveUntilMs;
    }
    return {
      active: false,
      mode: "cruise",
      changed: applyNpcChaseVelocityMode(scene, entity, "cruise", policy),
    };
  }

  const activeUntilMs = toFiniteNumber(controller && controller._npcChaseActiveUntilMs, 0);
  if (activeUntilMs > nowMs) {
    return {
      active: true,
      mode: "chase",
      changed: applyNpcChaseVelocityMode(scene, entity, "chase", policy),
    };
  }
  if (controller && activeUntilMs > 0 && activeUntilMs <= nowMs) {
    delete controller._npcChaseActiveUntilMs;
  }

  const pendingUntilMs = toFiniteNumber(controller && controller._npcChasePendingUntilMs, 0);
  if (pendingUntilMs > nowMs) {
    return {
      active: false,
      mode: "pending",
      changed: applyNpcChaseVelocityMode(scene, entity, "cruise", policy),
    };
  }

  if (pendingUntilMs <= 0 && rollChance(policy.maxDelayChance)) {
    const nextPendingUntilMs = nowMs + policy.maxDelayMs;
    if (controller && nextPendingUntilMs > nowMs) {
      controller._npcChasePendingUntilMs = nextPendingUntilMs;
      return {
        active: false,
        mode: "pending",
        changed: applyNpcChaseVelocityMode(scene, entity, "cruise", policy),
      };
    }
  }
  if (controller) {
    delete controller._npcChasePendingUntilMs;
  }

  const durationMs =
    policy.maxDurationMs > 0 && rollChance(policy.maxDurationChance)
      ? policy.maxDurationMs
      : 0;
  if (controller) {
    controller._npcChaseActiveUntilMs =
      durationMs > 0 ? nowMs + durationMs : Number.MAX_SAFE_INTEGER;
    controller._lastNpcChaseStartedAtMs = nowMs;
  }
  return {
    active: true,
    mode: "chase",
    changed: applyNpcChaseVelocityMode(scene, entity, "chase", policy),
  };
}

function resolveCurrentBehaviorTargetGate(
  scene,
  controller,
  entity,
  behaviorProfile,
  allowedTargetClasses,
  maxRangeMeters,
  options = {},
) {
  const policy = resolveNpcTargetSwitchPolicy(behaviorProfile);
  if (!policy.explicit) {
    return {
      handled: false,
      policy,
      currentTarget: null,
    };
  }

  const currentTargetID = toPositiveInt(controller && controller.currentTargetID, 0);
  const currentTarget = currentTargetID > 0 && scene
    ? scene.getEntityByID(currentTargetID)
    : null;
  if (
    !isValidBehaviorCombatTarget(
      entity,
      currentTarget,
      allowedTargetClasses,
      maxRangeMeters,
      options,
    )
  ) {
    return {
      handled: false,
      policy,
      currentTarget: null,
    };
  }

  if (!policy.enabled) {
    return {
      handled: true,
      policy,
      currentTarget,
      target: currentTarget,
    };
  }

  const nowMs = Math.max(0, toFiniteNumber(options.nowMs, Date.now()));
  const intervalMs = Math.max(0, toFiniteNumber(policy.intervalMs, 0));
  if (intervalMs <= 0) {
    return {
      handled: false,
      policy,
      currentTarget,
    };
  }

  const nextSwitchAtMs = toFiniteNumber(
    controller && controller._nextNpcTargetSwitchAtMs,
    0,
  );
  if (nextSwitchAtMs <= 0) {
    scheduleNpcTargetSwitchCheck(controller, policy, nowMs);
    return {
      handled: true,
      policy,
      currentTarget,
      target: currentTarget,
    };
  }
  if (nextSwitchAtMs > nowMs) {
    return {
      handled: true,
      policy,
      currentTarget,
      target: currentTarget,
    };
  }

  const chanceToNotSwitch = normalizeChanceFraction(policy.chanceToNotSwitch, 0);
  const randomRoll =
    chanceToNotSwitch > 0 && chanceToNotSwitch < 1
      ? random()
      : null;
  if (
    chanceToNotSwitch >= 1 ||
    (
      randomRoll !== null &&
      randomRoll < chanceToNotSwitch
    )
  ) {
    controller._lastNpcTargetSwitchSkippedAtMs = nowMs;
    controller._lastNpcTargetSwitchRoll =
      randomRoll === null ? null : Math.round(randomRoll * 1_000_000) / 1_000_000;
    scheduleNpcTargetSwitchCheck(controller, policy, nowMs);
    return {
      handled: true,
      policy,
      currentTarget,
      target: currentTarget,
    };
  }

  controller._lastNpcTargetSwitchRoll =
    randomRoll === null ? null : Math.round(randomRoll * 1_000_000) / 1_000_000;
  return {
    handled: false,
    policy,
    currentTarget,
  };
}

function hasActiveEffectName(entity, effectName) {
  const normalizedEffectName = String(effectName || "").trim().toLowerCase();
  if (!normalizedEffectName) {
    return false;
  }

  for (const effectState of readNpcEffects(entity)) {
    const activeEffectName = String(
      effectState && effectState.effectName || "",
    ).trim().toLowerCase();
    if (activeEffectName === normalizedEffectName) {
      return true;
    }
  }

  return false;
}

function resolveCombatOwnerID(entity) {
  if (!entity || typeof entity !== "object") {
    return 0;
  }
  return toPositiveInt(
    entity.ownerID,
    toPositiveInt(
      entity.pilotCharacterID,
      toPositiveInt(entity.characterID, 0),
    ),
  );
}

function scoreDrifterTarget(entity, controller, candidate, options = {}) {
  const candidateID = toPositiveInt(candidate && candidate.itemID, 0);
  const candidateOwnerID = resolveCombatOwnerID(candidate);
  const currentTargetID = toPositiveInt(controller && controller.currentTargetID, 0);
  const preferredTargetID = toPositiveInt(options.retaliationTargetID ?? controller?.preferredTargetID, 0);
  const preferredTargetOwnerID = toPositiveInt(options.preferredTargetOwnerID, 0);
  const lastAggressorID = toPositiveInt(options.retaliationTargetID ?? controller?.lastAggressorID, 0);
  const lastAggressorOwnerID = toPositiveInt(options.lastAggressorOwnerID, 0);
  const lastAggressedAtMs = toFiniteNumber(controller && controller.lastAggressedAtMs, 0);
  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const distanceMeters = Math.max(
    0,
    toFiniteNumber(
      options.getSurfaceDistance
        ? options.getSurfaceDistance(entity, candidate)
        : 0,
      0,
    ),
  );
  const drifterState =
    options.drifterState && typeof options.drifterState === "object"
      ? options.drifterState
      : {};
  const lastSuperweaponTargetID = toPositiveInt(
    drifterState.lastSuperweaponTargetID,
    0,
  );
  const pendingPoddingOwnerID = toPositiveInt(
    drifterState.pendingPoddingOwnerID,
    0,
  );
  const guardAnchorEntity =
    options.guardAnchorEntity && typeof options.guardAnchorEntity === "object"
      ? options.guardAnchorEntity
      : null;
  const guardPriorityRadiusMeters = Math.max(
    0,
    toFiniteNumber(options.guardPriorityRadiusMeters, 0),
  );
  const ignoreCurrentTargetBias = options.ignoreCurrentTargetBias === true;
  const entosisPriorityEnabled = options.entosisPriorityEnabled !== false;

  let score = 0;
  if (!ignoreCurrentTargetBias && candidateID === currentTargetID) {
    score += 3_000;
  }
  if (candidateID === preferredTargetID) {
    score += 2_200;
  }
  if (
    preferredTargetOwnerID > 0 &&
    candidateOwnerID === preferredTargetOwnerID &&
    candidateID !== preferredTargetID
  ) {
    score += 3_000;
  }
  if (
    candidateID === lastAggressorID &&
    lastAggressedAtMs > 0 &&
    (nowMs - lastAggressedAtMs) <= DRIFTER_RECENT_AGGRESSION_MEMORY_MS
  ) {
    score += 2_600;
  }
  if (
    lastAggressorOwnerID > 0 &&
    candidateOwnerID === lastAggressorOwnerID &&
    candidateID !== lastAggressorID &&
    lastAggressedAtMs > 0 &&
    (nowMs - lastAggressedAtMs) <= DRIFTER_RECENT_AGGRESSION_MEMORY_MS
  ) {
    // Preserve the Drifter grudge against the same owner even if the original
    // ship entity disappeared and the pilot came back on a new hull.
    score += 5_000;
  }
  if (candidateID === lastSuperweaponTargetID) {
    score += 1_700;
  }
  if (
    pendingPoddingOwnerID > 0 &&
    isCapsuleEntity(candidate) &&
    toPositiveInt(candidate && candidate.ownerID, 0) === pendingPoddingOwnerID
  ) {
    score += 6_500;
  }
  if (entosisPriorityEnabled && hasActiveEffectName(candidate, "entosislink")) {
    score += 3_500;
  }
  if (
    guardAnchorEntity &&
    guardAnchorEntity.position &&
    candidate &&
    candidate.position &&
    guardPriorityRadiusMeters > 0
  ) {
    const guardDistanceMeters = Math.max(
      0,
      toFiniteNumber(
        options.getSurfaceDistance
          ? options.getSurfaceDistance(guardAnchorEntity, candidate)
          : getSurfaceDistance(guardAnchorEntity, candidate),
        0,
      ),
    );
    if (guardDistanceMeters <= guardPriorityRadiusMeters) {
      const normalizedGuardPriority = Math.max(
        0,
        1 - (guardDistanceMeters / guardPriorityRadiusMeters),
      );
      score += DRIFTER_GUARD_PRIORITY_BASE_SCORE +
        Math.round(normalizedGuardPriority * DRIFTER_GUARD_PRIORITY_BONUS_SCORE);
      if (entosisPriorityEnabled && hasActiveEffectName(candidate, "entosislink")) {
        score += DRIFTER_GUARD_ENTOSIS_PRIORITY_SCORE;
      }
    }
  }
  if (
    String(
      options.resolveCombatActorClass
        ? options.resolveCombatActorClass(candidate)
        : "",
    ).trim().toLowerCase() === "player"
  ) {
    score += 600;
  }

  score += Math.max(0, 400 - Math.round(distanceMeters / 1000));

  return {
    candidate,
    score,
    distanceMeters,
  };
}

function selectBestScoredCombatTarget(scoredCandidates = []) {
  return [...scoredCandidates]
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      if (left.distanceMeters !== right.distanceMeters) {
        return left.distanceMeters - right.distanceMeters;
      }
      return (
        toPositiveInt(left && left.candidate && left.candidate.itemID, 0) -
        toPositiveInt(right && right.candidate && right.candidate.itemID, 0)
      );
    })[0] || null;
}

function resolveDrifterBehaviorTarget(scene, entity, controller, behaviorProfile, options = {}) {
  if (!scene || !entity || !controller || !isDrifterNpcEntity(entity, behaviorProfile)) {
    return null;
  }

  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const aggressionRangeMeters = Math.max(
    0,
    toFiniteNumber(options.aggressionRangeMeters, 0),
  );
  const allowedTargetClasses = normalizeTargetClassList(options.allowedTargetClasses);
  if (allowedTargetClasses.length <= 0) {
    return null;
  }

  const drifterState = ensureDrifterCombatState(controller, entity, scene, nowMs);
  const allowedCapsuleOwnerID = resolveDrifterPendingPoddingOwnerID(controller);
  const allowPodKill =
    options.allowPodKill === true ||
    allowedCapsuleOwnerID > 0;
  const recentAggressionMemoryActive =
    toFiniteNumber(controller && controller.lastAggressedAtMs, 0) > 0 &&
    (nowMs - toFiniteNumber(controller && controller.lastAggressedAtMs, 0)) <=
      DRIFTER_RECENT_AGGRESSION_MEMORY_MS;
  const currentTargetID = toPositiveInt(controller.currentTargetID, 0);
  const currentTarget = currentTargetID > 0
    ? scene.getEntityByID(currentTargetID)
    : null;
  const currentTargetInActiveWarp = isEntityInActiveWarp(currentTarget);
  const pursuitEnabled = isDrifterPursuitWarpEnabled(behaviorProfile);
  const entosisPriorityEnabled = isDrifterEntosisPriorityEnabled(behaviorProfile);
  const recentPursuitForCurrentTarget = Boolean(
    pursuitEnabled &&
    currentTargetInActiveWarp &&
    drifterState &&
    toPositiveInt(drifterState.lastPursuitTargetID, 0) === currentTargetID &&
    toFiniteNumber(drifterState.lastPursuitPostedAtMs, 0) > 0 &&
    (nowMs - toFiniteNumber(drifterState.lastPursuitPostedAtMs, 0)) <=
      DRIFTER_PURSUIT_LOCATION_MEMORY_MS
  );

  const isEligibleTarget = (candidate) => {
    if (!candidate) {
      return false;
    }
    if (
      options.isValidCombatTarget &&
      options.isValidCombatTarget(entity, candidate, {
        allowPodKill,
        allowedCapsuleOwnerID,
      }) !== true
    ) {
      return false;
    }
    const candidateClass = String(
      options.resolveCombatActorClass
        ? options.resolveCombatActorClass(candidate)
        : "",
    ).trim().toLowerCase();
    if (!allowedTargetClasses.includes(candidateClass)) {
      return false;
    }
    if (entity.bubbleID && candidate.bubbleID && entity.bubbleID !== candidate.bubbleID) {
      return false;
    }
    if (
      aggressionRangeMeters > 0 &&
      options.getSurfaceDistance &&
      toFiniteNumber(options.getSurfaceDistance(entity, candidate), 0) > aggressionRangeMeters
    ) {
      return false;
    }
    return true;
  };
  if (allowedCapsuleOwnerID > 0) {
    let matchingOwnerCapsuleExists = false;
    for (const candidate of scene.dynamicEntities.values()) {
      if (
        candidate &&
        isCapsuleEntity(candidate) &&
        toPositiveInt(candidate.ownerID, 0) === allowedCapsuleOwnerID &&
        isEligibleTarget(candidate)
      ) {
        matchingOwnerCapsuleExists = true;
        break;
      }
    }
    if (!matchingOwnerCapsuleExists) {
      drifterState.pendingPoddingOwnerID = 0;
    }
  }
  const preferredTargetEntity = toPositiveInt(controller.preferredTargetID, 0) > 0
    ? scene.getEntityByID(toPositiveInt(controller.preferredTargetID, 0))
    : null;
  const lastAggressorEntity = toPositiveInt(controller.lastAggressorID, 0) > 0
    ? scene.getEntityByID(toPositiveInt(controller.lastAggressorID, 0))
    : null;
  const preferredTargetOwnerFallbackID =
    npcThreatMemory.has(controller) || (preferredTargetEntity && isEligibleTarget(preferredTargetEntity))
      ? 0
      : toPositiveInt(controller.preferredTargetOwnerID, 0);
  const lastAggressorOwnerFallbackID =
    !npcThreatMemory.has(controller) &&
    recentAggressionMemoryActive &&
    !(lastAggressorEntity && isEligibleTarget(lastAggressorEntity))
      ? toPositiveInt(controller.lastAggressorOwnerID, 0)
      : 0;

  const nextTargetSwitchAtMs = Math.max(
    0,
    toFiniteNumber(
      drifterState && drifterState.nextTargetSwitchAtMs,
      toFiniteNumber(drifterState && drifterState.lastTargetSwitchAtMs, 0) +
        DRIFTER_TARGET_SWITCH_INTERVAL_MS,
    ),
  );
  if (
    currentTarget &&
    isEligibleTarget(currentTarget) &&
    nextTargetSwitchAtMs > nowMs
  ) {
    return currentTarget;
  }

  if (recentPursuitForCurrentTarget) {
    publishDrifterPursuitLocation(
      scene,
      entity,
      controller,
      currentTarget,
      nowMs,
    );
    return null;
  }

  const switchingWindowExpired =
    currentTarget &&
    isEligibleTarget(currentTarget) &&
    nextTargetSwitchAtMs > 0 &&
    nextTargetSwitchAtMs <= nowMs;
  const guardAnchorEntity =
    behaviorProfile && behaviorProfile.idleAnchorOrbit === true
      ? resolveIdleAnchorEntity(scene, controller, entity)
      : null;
  const guardPriorityRadiusMeters = guardAnchorEntity
    ? Math.max(
        DRIFTER_GUARD_PRIORITY_MIN_RADIUS_METERS,
        toFiniteNumber(behaviorProfile && behaviorProfile.idleAnchorOrbitDistanceMeters, 0) + 5_000,
      )
    : 0;
  // `undefined` means the memory holds nothing at all and the scorer may fall back to the
  // controller's own preferred-target field. `0` means it holds a list and nobody on it is
  // eligible, which is an answer: do not score a stale one.
  const retaliationTargetID = npcThreatMemory.has(controller)
    ? npcThreatMemory.select(controller, scene, nowMs, isEligibleTarget)?.target.itemID || 0
    : undefined;
  const scoredCandidates = [];
  for (const candidate of scene.dynamicEntities.values()) {
    if (!isEligibleTarget(candidate)) {
      continue;
    }
    scoredCandidates.push(
      scoreDrifterTarget(entity, controller, candidate, {
        retaliationTargetID,
        nowMs,
        drifterState,
        getSurfaceDistance: options.getSurfaceDistance,
        resolveCombatActorClass: options.resolveCombatActorClass,
        preferredTargetOwnerID: preferredTargetOwnerFallbackID,
        lastAggressorOwnerID: lastAggressorOwnerFallbackID,
        guardAnchorEntity,
        guardPriorityRadiusMeters,
        entosisPriorityEnabled,
        ignoreCurrentTargetBias:
          switchingWindowExpired &&
          toPositiveInt(candidate && candidate.itemID, 0) === currentTargetID,
      }),
    );
  }
  const bestCandidate = selectBestScoredCombatTarget(scoredCandidates);
  if (!bestCandidate) {
    return currentTarget && isEligibleTarget(currentTarget) ? currentTarget : null;
  }

  const shouldKeepCurrentTarget = Boolean(
    currentTarget &&
    isEligibleTarget(currentTarget) &&
    bestCandidate.candidate.itemID !== currentTarget.itemID,
  );
  const entosisCandidate = switchingWindowExpired && entosisPriorityEnabled
    ? selectBestScoredCombatTarget(
        scoredCandidates.filter((entry) => hasActiveEffectName(entry && entry.candidate, "entosislink")),
      )
    : null;
  const currentTargetHasEntosis = hasActiveEffectName(currentTarget, "entosislink");
  const preferredSwitchCandidate =
    entosisCandidate &&
    entosisCandidate.candidate &&
    toPositiveInt(entosisCandidate.candidate.itemID, 0) > 0 &&
    !currentTargetHasEntosis
      ? entosisCandidate
      : bestCandidate;
  if (shouldKeepCurrentTarget) {
    const currentScore = scoreDrifterTarget(entity, controller, currentTarget, {
      retaliationTargetID,
      nowMs,
      drifterState,
      getSurfaceDistance: options.getSurfaceDistance,
      resolveCombatActorClass: options.resolveCombatActorClass,
      preferredTargetOwnerID: preferredTargetOwnerFallbackID,
      lastAggressorOwnerID: lastAggressorOwnerFallbackID,
      guardAnchorEntity,
      guardPriorityRadiusMeters,
      entosisPriorityEnabled,
      ignoreCurrentTargetBias: switchingWindowExpired,
    });
    if (
      preferredSwitchCandidate.candidate.itemID !== currentTarget.itemID &&
      hasActiveEffectName(preferredSwitchCandidate.candidate, "entosislink") &&
      !currentTargetHasEntosis
    ) {
      // CCP's Drifter aggression monitors explicitly elevate active entosis
      // users into the combat target set. Once the target-switch cadence gate
      // has expired, keep that escalation authoritative instead of letting the
      // stale current-target bias hold the Drifter on an unrelated ship.
    } else if (
      preferredSwitchCandidate.score <= currentScore.score + DRIFTER_TARGET_SWITCH_SCORE_MARGIN
    ) {
      if (drifterState) {
        drifterState.nextTargetSwitchAtMs = nowMs + DRIFTER_TARGET_SWITCH_INTERVAL_MS;
      }
      return currentTarget;
    }
  }

  if (drifterState) {
    drifterState.lastTargetID = toPositiveInt(preferredSwitchCandidate.candidate.itemID, 0);
    drifterState.lastTargetSwitchAtMs = nowMs;
    drifterState.nextTargetSwitchAtMs = nowMs + DRIFTER_TARGET_SWITCH_INTERVAL_MS;
  }
  const bestCandidateOwnerID = resolveCombatOwnerID(preferredSwitchCandidate.candidate);
  if (
    preferredTargetOwnerFallbackID > 0 &&
    bestCandidateOwnerID === preferredTargetOwnerFallbackID
  ) {
    controller.preferredTargetID = toPositiveInt(preferredSwitchCandidate.candidate.itemID, 0);
  }
  if (
    lastAggressorOwnerFallbackID > 0 &&
    bestCandidateOwnerID === lastAggressorOwnerFallbackID
  ) {
    controller.lastAggressorID = toPositiveInt(preferredSwitchCandidate.candidate.itemID, 0);
  }
  return preferredSwitchCandidate.candidate;
}


// The order shape lives in npcOrders now, closed-set and free of scene. This
// stays as the name the rest of this file already calls.
function normalizeManualOrder(order) {
  return npcOrders.normalizeOrder(order);
}

// An NPC that is actively being shot must fight back even when the attacker
// sits outside `aggressionRangeMeters`. That field is an SDE-derived *attack*
// range with a hard 30 km floor (scripts/Parity/import-npc-rat-full-sde-drafts
// .js clamps `attackRange = max(30000, ...)`, which is why 3,165 of 5,608
// profiles sit exactly on 30,000) — it is not a "did I notice you" radius.
// Without this, an NPC that spawned further from the player than its own attack
// range is a permanent punching bag: `noteIncomingAggression` sets
// `preferredTargetID`, but every acquisition path below re-gates that target on
// `aggressionRangeMeters` and discards it. Leash range still bounds the
// response so a sniped NPC does not cross the system.
function resolveRetaliationTarget(
  scene,
  controller,
  entity,
  behaviorProfile,
  allowedTargetClasses,
  nowMs,
  options = {},
) {
  return npcThreatMemory.select(controller, scene, nowMs, target =>
    isValidBehaviorCombatTarget(entity, target, allowedTargetClasses,
      Math.max(0, toFiniteNumber(behaviorProfile && behaviorProfile.leashRangeMeters, 0)),
      options))?.target || null;
}

function resolveBehaviorTarget(scene, controller, entity, behaviorProfile) {
  const nowMs = scene && scene.getCurrentSimTimeMs ? scene.getCurrentSimTimeMs() : Date.now();
  // Abyssal NPCs shoot capsules, as on retail: a pilot who lost the hull in a
  // run stays a target until the exit or the timer.
  // SP (livingGank): so does a hull on a null-sec gank, once its unlock time (set by the gank runtime) has passed.
  const allowPodKill = behaviorProfile.allowPodKill === true ||
    toPositiveInt(entity && entity.evejsAbyssalInstanceID, 0) > 0 ||
    (entity && entity.gankPodUnlockSimMs > 0 && nowMs >= entity.gankPodUnlockSimMs);
  const aggressionRangeMeters = resolveNpcAcquisitionRangeMeters(
    behaviorProfile,
    behaviorProfile.aggressionRangeMeters,
  );
  const preferredTarget = scene.getEntityByID(toPositiveInt(controller.preferredTargetID, 0));
  const proximityAggroRangeMeters = Math.max(
    0,
    toFiniteNumber(behaviorProfile.proximityAggroRangeMeters, 0),
  );
  if (behaviorProfile.autoAggro === false) {
    if (npcThreatMemory.has(controller)) {
      const retaliation = npcThreatMemory.select(controller, scene, nowMs, target =>
        isValidCombatTarget(entity, target, { allowPodKill,
          ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius }) &&
        (!behaviorProfile.leashRangeMeters ||
          getSurfaceDistance(entity, target) <= behaviorProfile.leashRangeMeters));
      if (retaliation) {
        const targetingOptions = { nowMs, allowPodKill,
          aggressionRangeMeters: Math.max(0, toFiniteNumber(behaviorProfile.leashRangeMeters, 0)),
          allowedTargetClasses: [ENTITY_TYPE.PLAYER, ENTITY_TYPE.NPC, ENTITY_TYPE.CONCORD, "drone"],
          isValidCombatTarget, resolveCombatActorClass, getSurfaceDistance };
        if (entity.capitalNpc === true) {
          return resolveCapitalBehaviorTarget(scene, entity, controller, behaviorProfile, targetingOptions);
        }
        if (isDrifterNpcEntity(entity, behaviorProfile)) {
          return resolveDrifterBehaviorTarget(scene, entity, controller, behaviorProfile, targetingOptions);
        }
        const gate = resolveCurrentBehaviorTargetGate(scene, controller, entity, behaviorProfile,
          [], targetingOptions.aggressionRangeMeters, targetingOptions);
        if (gate.handled) return gate.target;
        recordNpcBehaviorTargetSelection(controller, gate.policy, nowMs,
          gate.currentTarget?.itemID, retaliation.target.itemID);
        return retaliation.target;
      }
    }
    if (
      !npcThreatMemory.has(controller) &&
      isValidCombatTarget(entity, preferredTarget, {
        allowPodKill,
        ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
      }) &&
      (
        aggressionRangeMeters <= 0 ||
        getSurfaceDistance(entity, preferredTarget) <= aggressionRangeMeters
      )
    ) {
      return preferredTarget;
    }

    if (proximityAggroRangeMeters <= 0) {
      return null;
    }

    const proximityAggroTargetClasses = resolveProximityAggroTargetClasses(behaviorProfile);
    if (proximityAggroTargetClasses.length <= 0) {
      return null;
    }

    if (entity && entity.capitalNpc === true) {
      return resolveCapitalBehaviorTarget(
        scene,
        entity,
        controller,
        behaviorProfile,
        {
          nowMs,
          allowPodKill,
          aggressionRangeMeters: proximityAggroRangeMeters,
          allowedTargetClasses: proximityAggroTargetClasses,
          isValidCombatTarget,
          resolveCombatActorClass,
          getSurfaceDistance,
        },
      );
    }

    if (isDrifterNpcEntity(entity, behaviorProfile)) {
      return resolveDrifterBehaviorTarget(
        scene,
        entity,
        controller,
        behaviorProfile,
        {
          nowMs,
          allowPodKill,
          aggressionRangeMeters: proximityAggroRangeMeters,
          allowedTargetClasses: proximityAggroTargetClasses,
          isValidCombatTarget,
          resolveCombatActorClass,
          getSurfaceDistance,
        },
      );
    }

    const gate = resolveCurrentBehaviorTargetGate(
      scene,
      controller,
      entity,
      behaviorProfile,
      proximityAggroTargetClasses,
      proximityAggroRangeMeters,
      {
        nowMs,
        allowPodKill,
        ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
      },
    );
    if (gate.handled) {
      return gate.target;
    }

    const target = findNearestCombatTarget(scene, entity, proximityAggroRangeMeters, {
      allowPodKill,
      allowedTargetClasses: proximityAggroTargetClasses,
      currentTargetID: controller.currentTargetID,
      ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
    });
    recordNpcBehaviorTargetSelection(
      controller,
      gate.policy,
      nowMs,
      gate.currentTarget && gate.currentTarget.itemID,
      target && target.itemID,
    );
    return target;
  }

  const autoAggroTargetClasses = resolveAutoAggroTargetClasses(behaviorProfile);
  if (npcEngagementPolicy.huntsFleeingTargets(npcEngagementPolicy.resolvePosture(entity)) &&
    autoAggroTargetClasses.includes("player") && !autoAggroTargetClasses.includes("npc")) {
    autoAggroTargetClasses.push("npc");
  }
  if (autoAggroTargetClasses.length === 0) {
    return null;
  }

  if (entity && entity.capitalNpc === true) {
    return resolveCapitalBehaviorTarget(
      scene,
      entity,
      controller,
      behaviorProfile,
      {
        nowMs,
        allowPodKill,
        aggressionRangeMeters,
        allowedTargetClasses: autoAggroTargetClasses,
        isValidCombatTarget,
        resolveCombatActorClass,
        getSurfaceDistance,
      },
    );
  }

  if (isDrifterNpcEntity(entity, behaviorProfile)) {
    return resolveDrifterBehaviorTarget(
      scene,
      entity,
      controller,
      behaviorProfile,
      {
        nowMs,
        allowPodKill,
        aggressionRangeMeters,
        allowedTargetClasses: autoAggroTargetClasses,
        isValidCombatTarget,
        resolveCombatActorClass,
        getSurfaceDistance,
        },
      );
  }

  const gate = resolveCurrentBehaviorTargetGate(
    scene,
    controller,
    entity,
    behaviorProfile,
    autoAggroTargetClasses,
    aggressionRangeMeters,
    {
      nowMs,
      allowPodKill,
      ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
    },
  );
  if (gate.handled) {
    return gate.target;
  }

  const retaliationTarget = resolveRetaliationTarget(
    scene,
    controller,
    entity,
    behaviorProfile,
    autoAggroTargetClasses,
    nowMs,
    {
      allowPodKill,
      ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
    },
  );
  if (retaliationTarget) {
    recordNpcBehaviorTargetSelection(
      controller,
      gate.policy,
      nowMs,
      gate.currentTarget && gate.currentTarget.itemID,
      retaliationTarget.itemID,
    );
    return retaliationTarget;
  }

  if (
    !gate.currentTarget &&
    !npcThreatMemory.has(controller) &&
    isValidBehaviorCombatTarget(
      entity,
      preferredTarget,
      autoAggroTargetClasses,
      aggressionRangeMeters,
      {
        allowPodKill,
        ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
      },
    )
  ) {
    recordNpcBehaviorTargetSelection(
      controller,
      gate.policy,
      nowMs,
      0,
      preferredTarget && preferredTarget.itemID,
    );
    return preferredTarget;
  }

  const target = findNearestCombatTarget(scene, entity, aggressionRangeMeters, {
    allowPodKill,
    allowedTargetClasses: autoAggroTargetClasses,
    currentTargetID: controller.currentTargetID,
    ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
  });
  recordNpcBehaviorTargetSelection(
    controller,
    gate.policy,
    nowMs,
    gate.currentTarget && gate.currentTarget.itemID,
    target && target.itemID,
  );
  return target;
}

// Which target this think is about, decided by the order's row rather than by
// five type comparisons in a row. The rules the table names:
//
//   "combat"    the order names a hull to shoot. Gone from the scene means the
//               order is stale, so it is dropped and the profile takes over.
//   "movement"  the order names a thing to fly against. A ship still has to be
//               a legal combat target; a station or a wreck does not. Anything
//               unusable leaves the hull holding its order and acquiring
//               nothing, rather than reverting to the profile.
//   "assist"    the order names a friendly. Never a combat target -- the
//               assistance lane in the idle path is what acts on it.
//   "none"      the order names nothing to point at.
function resolveDesiredTarget(scene, controller, entity, behaviorProfile, intent) {
  if (!intent || !intent.kind) {
    return resolveBehaviorTarget(scene, controller, entity, behaviorProfile);
  }
  const { allowPodKill } = intent;

  if (intent.targetRule === "none" || intent.targetRule === "assist") {
    return null;
  }

  // A target rule with nothing named falls through to the profile: an attack
  // order with no targetID is "fight whatever you would have fought".
  if (intent.targetID <= 0) {
    return resolveBehaviorTarget(scene, controller, entity, behaviorProfile);
  }

  const orderedTarget = scene.getEntityByID(intent.targetID);

  if (intent.targetRule === "movement") {
    if (!isValidManualMovementTarget(entity, orderedTarget)) {
      return null;
    }
    if (orderedTarget.kind === "ship") {
      return isValidCombatTarget(entity, orderedTarget, { allowPodKill })
        ? orderedTarget
        : null;
    }
    return orderedTarget;
  }

  if (!orderedTarget) {
    if (intent.onMissing === "behavior") {
      controller.manualOrder = null;
      return resolveBehaviorTarget(scene, controller, entity, behaviorProfile);
    }
    return null;
  }
  return isValidCombatTarget(entity, orderedTarget, { allowPodKill })
    ? orderedTarget
    : null;
}

function deactivateNpcWeapons(scene, entity, options = {}) {
  return npcCombatExecution.deactivate(scene, entity, options);
}




function clearNpcTargetLocks(scene, entity) {
  return npcCombatExecution.clearLocks(scene, entity);
}

// Whether a movement change waits in the Movement queue for the NPC. Its
// mode then reads what it did before the change, not what it will be doing
// when this order applies, so an order is never skipped because the mode
// already matches: it goes out, and the last one wins. The
// commands themselves skip a redundant order when it applies.
function hasPendingNpcMovement(scene, entity) {
  return Boolean(
    scene &&
    typeof scene.hasQueuedMovementChange === "function" &&
    scene.hasQueuedMovementChange(entity),
  );
}

// LU (IPL, 1 Nov 2026): while a worker hull's flight runs its escape ladder (livingFlightEscape renews a short lease on
// the hull), the flight flies it: align, warp, burn, jump, dock. The think keeps its locks, targets and modules but
// gives it no movement and no propulsion of its own (live E4/E5: the woken hull was stopped every tick).
function flightFliesHull(scene, entity) {
  return npcEngagementPolicy.flightOwnsMovement(entity,
    toFiniteNumber(scene && scene.getCurrentSimTimeMs && scene.getCurrentSimTimeMs(), Date.now()), scene);
}

function stopNpcMovement(scene, entity, commandSource = "combat.stop") {
  if (flightFliesHull(scene, entity)) return;
  if (
    entity.mode !== "STOP" ||
    hasPendingNpcMovement(scene, entity)
  ) {
    getNpcCombatPort(scene).stop(entity, { commandSource });
  }
}

function clearNpcCombatState(scene, entity, controller, options = {}) {
  resetDrifterCombatState(
    scene,
    entity,
    controller,
    toFiniteNumber(options.nowMs, Date.now()),
  );
  if (options.deactivateWeapons !== false) {
    deactivateNpcWeapons(scene, entity);
  }
  if (options.deactivatePropulsion !== false) {
    deactivateNpcPropulsion(scene, entity);
  }
  if (options.clearTargets !== false) {
    clearNpcTargetLocks(scene, entity);
  }
  if (options.stopShip !== false) {
    stopNpcMovement(scene, entity);
  }
  controller.currentTargetID = 0;
  controller.returningHome = false;
}

// The movement half of an order, which the kind's row supplies the default mode
// for. Kept as a named function because the tests and the capital doctrine both
// ask for a directive without a whole intent in hand.
function deactivateNpcControllerCombat(scene, entity, controller, options = {}) {
  if (!scene || !entity || !controller) {
    return {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }
  clearNpcCombatState(scene, entity, controller, {
    nowMs: options.nowMs,
    deactivateWeapons: true,
    deactivatePropulsion: true,
    clearTargets: true,
    stopShip: true,
  });
  const pausedReason =
    String(options.reason || "dependant_inactive").trim() || "dependant_inactive";
  const lifecycleState =
    String(options.lifecycleState || "dependant_inactive").trim() ||
    "dependant_inactive";
  controller.manualOrder = null;
  controller.preferredTargetID = 0;
  controller.preferredTargetOwnerID = 0;
  controller.controllerPaused = true;
  controller.controllerLifecycleState = lifecycleState;
  controller.pausedReason = pausedReason;
  controller.nextThinkAtMs = Number.MAX_SAFE_INTEGER;
  entity.evejsNpcControllerLifecycleState = lifecycleState;
  entity.evejsNpcControllerPausedReason = pausedReason;
  return {
    success: true,
    data: controller,
  };
}

function resolveMovementDirective(manualOrder, behaviorProfile) {
  return npcOrders.resolveOrderIntent(manualOrder, behaviorProfile).movement;
}

// Fly relative to one entity while shooting another.
//
// Everything below resolves exactly one target per think and hands it to
// movement, propulsion and weapons alike, so "keep at range on my fleet
// commander while my guns are on the called target" had no way to be
// expressed: a hull could anchor on a friend (idleAnchorOrbit, no targets at
// all) or it could be thrown at an enemy, never both. That is what made a
// fleet under orders read as ten ships all pointing the same way rather than a
// ball of hulls around its commander.
//
// A manual order may now name a `movementAnchorID`. When it resolves to a live
// ship, that ship -- not the target -- is what the hull flies against and burns
// its prop mod to keep up with, at `movementAnchorRangeMeters`, which is the
// client's own "Keep at Range" command. Targeting, locking and weapons are
// untouched and stay on the order's target. An anchor that dies or was never
// there leaves the order flying against its target exactly as before, so
// nothing that does not set the field can notice this.
function resolveMovementAnchorEntity(scene, entity, manualOrder) {
  const anchorID = toPositiveInt(manualOrder && manualOrder.movementAnchorID, 0);
  if (!scene || !anchorID || anchorID === toPositiveInt(entity && entity.itemID, 0)) {
    return null;
  }
  const anchorEntity = scene.getEntityByID(anchorID);
  return anchorEntity && anchorEntity.kind === "ship" ? anchorEntity : null;
}

// The order kinds that mean something with no combat target in the scene.
//
// Every path below "acquired nothing" tears the hull's combat state down and
// sends it home. That is right for an attack order whose target died and wrong
// for an order whose whole content is a destination or a friendly -- a hull
// told to fly to a point would arrive at the point, be found targetless on the
// next think, and be walked back to its spawn. Rows that set
// `standaloneMovement` are flown here instead.
//
// Returns true when it handled the think.
function syncStandaloneOrderMovement(scene, entity, controller, intent, behaviorProfile) {
  if (intent.kind === "goto") {
    if (!intent.movement.gotoPoint) {
      return false;
    }
    syncNpcMovement(scene, entity, null, {
      ...intent.movement,
      movementMode: "goto",
    });
    return true;
  }

  if (intent.kind === "repair") {
    const patient = intent.assistTargetID > 0
      ? scene.getEntityByID(intent.assistTargetID)
      : null;
    // The lane still runs when the named friendly is gone: a logi hull whose
    // patient died reps whoever else needs it. The order stays standing.
    const maintained = npcCombatExecution.assistWithoutTarget(scene, entity, controller, intent);
    if (patient && patient.position) {
      syncNpcMovement(scene, entity, patient, intent.movement);
      syncNpcPropulsion(scene, entity, patient, behaviorProfile);
    }
    return maintained || Boolean(patient);
  }

  return false;
}
function resolveMovementAnchorDirective(manualOrder, movementDirective) {
  const keepAtRangeMeters = Math.max(
    0,
    toFiniteNumber(manualOrder && manualOrder.movementAnchorRangeMeters, 0),
  );
  return {
    ...movementDirective,
    movementMode: "follow",
    followRangeMeters: keepAtRangeMeters,
  };
}

// b21 item 1: a living logistics hull flies with the friend it repairs, never against the hostile it may also be shooting at.
// ONE validated plan, shared by the think with a hostile and the think without one, so neither path can anchor on the enemy:
//   patient  a damaged friend (running cycle, then repair order, then worst-off wing-mate), even beyond rep reach -- the hull
//            follows it at 0.7 x its rep reach and the lane (npcModuleLanes) activates the repairer once it is in range;
//   centre   nobody needs repairs: stay at the wing's centre;
//   hold     nobody else is left: stay where it is.
// Null for every other hull, and for a hull whose movement something else owns (the C1 escape, a flee profile, an order).
function resolveLogisticsMovementPlan(scene, entity, controller, intent) {
  if (!npcFightFlying.eligible(entity) || npcFightFlying.roleOf(entity) !== "logistics") {
    return null;
  }
  const anchor = resolveLogisticsAnchor(scene, entity, controller, {
    preferredTargetID: intent && intent.assistTargetID,
  });
  const plan = anchor && fightRangePlan({ repRangeMeters: anchor.reachMeters, role: "logistics" });
  if (!plan) {
    return null;
  }
  const followRangeMeters = plan.distanceMeters;
  if (anchor.patient) {
    return {
      kind: "patient",
      subject: anchor.patient,
      directive: { movementMode: "follow", followRangeMeters },
    };
  }
  if (anchor.centre && anchor.wingCount > 0) {
    // Already inside the band around the wing's centre: stay, so the hull is not re-ordered as the centre drifts.
    const here = entity.position || { x: 0, y: 0, z: 0 };
    const inside = Math.hypot(
      toFiniteNumber(here.x, 0) - anchor.centre.x,
      toFiniteNumber(here.y, 0) - anchor.centre.y,
      toFiniteNumber(here.z, 0) - anchor.centre.z,
    ) <= followRangeMeters;
    return {
      kind: "centre",
      subject: null,
      directive: inside
        ? { movementMode: "hold" }
        : { movementMode: "goto", gotoPoint: anchor.centre },
    };
  }
  return { kind: "hold", subject: null, directive: { movementMode: "hold" } };
}

// A movement command that is silently refused looks exactly like an NPC that
// "will not approach": the controller keeps re-issuing it every think while the
// entity stays on whatever vector it already had. Neither followBall nor orbit
// was ever checked, so record the outcome with the distance it was chasing.
function logNpcMovementCommand(scene, entity, target, command, rangeMeters, result) {
  // followBall and orbit return nothing at all on the success path, so an absent
  // result is not a failure. Only an explicit `success: false` is.
  if (!result || typeof result !== "object" || result.success !== false) {
    return;
  }
  logNpcCombatDebug("npc.movement.command-rejected", () => ({
    entity: summarizeNpcCombatEntity(entity),
    target: summarizeNpcCombatEntity(target),
    command,
    rangeMeters: Math.round(toFiniteNumber(rangeMeters, 0)),
    surfaceDistanceMeters: Math.round(getSurfaceDistance(entity, target)),
    errorMsg: String((result && result.errorMsg) || "NO_RESULT"),
    sceneKey: String((scene && scene.sceneKey) || ""),
  }));
}

// The two distances at which an orbit order stops and starts being an orbit.
//
// Handed an orbit for a target further out than `reacquireMeters`,
// syncNpcMovement below does not fly an orbit at all -- it issues `followBall`,
// a straight-line close to a keep-at-range point. `settleMeters` is the
// narrower band it holds once it is already following.
//
// Named and exported because mod code has to hand movement back to the engine
// at exactly these distances or the two fight each other and the hull churns
// modes -- and the only way to learn them used to be reading the expressions
// out of the loop body and retyping the literals into another file. Two copies
// of an undocumented constant, one of them in stock EveJS that gets hand-merged
// at each upstream release.
function resolveOrbitBandThresholds(orbitDistanceMeters = 0) {
  const radius = Math.max(0, toFiniteNumber(orbitDistanceMeters, 0));
  return {
    reacquireMeters: radius + Math.max(5_000, radius * 0.5),
    settleMeters: radius + Math.max(1_000, radius * 0.2),
  };
}

// A point directly away from the thing shooting at us, far enough out that the
// hull never arrives and re-decides. Null when either position is missing, or
// when the two hulls are exactly co-located and there is no "away" to pick.
function resolveNpcFleeRunPoint(entity, target, runDistanceMeters = NPC_FLEE_RUN_DISTANCE_METERS) {
  const origin = entity && entity.position;
  const threat = target && target.position;
  if (!origin || !threat) {
    return null;
  }
  const away = {
    x: toFiniteNumber(origin.x, 0) - toFiniteNumber(threat.x, 0),
    y: toFiniteNumber(origin.y, 0) - toFiniteNumber(threat.y, 0),
    z: toFiniteNumber(origin.z, 0) - toFiniteNumber(threat.z, 0),
  };
  const magnitude = Math.sqrt((away.x * away.x) + (away.y * away.y) + (away.z * away.z));
  if (!(magnitude > 0)) {
    return null;
  }
  const runDistance = Math.max(1, toFiniteNumber(runDistanceMeters, NPC_FLEE_RUN_DISTANCE_METERS));
  return {
    x: toFiniteNumber(origin.x, 0) + ((away.x / magnitude) * runDistance),
    y: toFiniteNumber(origin.y, 0) + ((away.y / magnitude) * runDistance),
    z: toFiniteNumber(origin.z, 0) + ((away.z / magnitude) * runDistance),
  };
}

// Does this hull run rather than trade? Movement mode is the signal rather than
// a flag of its own, because it is the thing the posture already writes and the
// thing a GM order can override: a hull told to orbit is not fleeing, whatever
// its posture says, and one told to flee is fleeing whatever it is.
function isFleeingMovementDirective(movementDirective) {
  const mode = String(movementDirective && movementDirective.movementMode || "");
  return mode === "flee" || mode === NPC_ALIGN_OUT_MODE;
}

// #85: the exit a hull that has decided to leave is pointed at. "alignout" is "flee" with a
// destination: where "flee" flies away from the threat, this flies at a NAMED point (the
// order's gotoPoint -- a mining fleet's origin anchor) with the guns still live, and warps
// there once aligned. A hull that is held (warp scrambled) cannot take the warp, so it stays
// pointed at its exit and keeps fighting until the tackle breaks. Null when the directive is
// not an align-out or names no usable point, in which case the mode flies as a plain "flee".
function resolveNpcAlignOutPoint(movementDirective) {
  if (String(movementDirective && movementDirective.movementMode || "") !== NPC_ALIGN_OUT_MODE) {
    return null;
  }
  const point = movementDirective && movementDirective.gotoPoint;
  if (!point) {
    return null;
  }
  const x = Number(point.x);
  const y = Number(point.y);
  const z = Number(point.z);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

// The warp half of fleeing. Returns { handled, nextThinkAtMs } like every other
// travel helper here; `handled: false` means "still burning, carry on with the
// think" rather than "refused".
//
// The align delay is measured from the first think in which this hull was both
// fleeing and had something to flee from, which is stamped here rather than by
// the aggression hook: a hull can be fleeing a target it acquired by proximity
// without a shot having been fired at it yet.
function tryNpcFleeWarp(scene, entity, controller, target, nowMs, warpSender = "nbl-flee", exitPoint = null) {
  // A C1 leave flies the wing to its ONE shared flee point (SPEC-journey-leave-holds-fire, IPL ruling 3 Nov 2026).
  const sharedPoint = warpSender === "nbl-flee" ? c1LeaveOf(entity)?.fleePoint || null : null;
  if (!scene || !entity || !controller || (!target && !sharedPoint && !exitPoint)) {
    return { handled: false, nextThinkAtMs: null };
  }
  // A Living Universe hauler or miner leaves by its flight: through its gate, into a station
  // or to a celestial (livingFlightEscape). This warp went 10,000,000 km into empty space,
  // which the owner ruled out (28 Oct 2026), and it would race the flight's own warp.
  if (npcEngagementPolicy.fleesByFlight(entity)) {
    return { handled: false, nextThinkAtMs: null };
  }
  const alignStartedAtMs = toFiniteNumber(controller._npcFleeAlignStartedAtMs, 0);
  if (alignStartedAtMs <= 0) {
    controller._npcFleeAlignStartedAtMs = nowMs;
    return { handled: false, nextThinkAtMs: nowMs + NPC_FLEE_WARP_DELAY_MS };
  }
  if (nowMs - alignStartedAtMs < NPC_FLEE_WARP_DELAY_MS) {
    return {
      handled: false,
      nextThinkAtMs: alignStartedAtMs + NPC_FLEE_WARP_DELAY_MS,
    };
  }

  // #85: an align-out names its own exit; it outranks the wing's shared point and the run-away point.
  const destination = exitPoint || sharedPoint || resolveNpcFleeRunPoint(
    entity,
    target,
    NPC_FLEE_WARP_DISTANCE_METERS,
  );
  if (!destination) {
    return { handled: false, nextThinkAtMs: null };
  }
  return beginNpcWarpToPoint(scene, entity, controller, destination, {
    stateObject: controller,
    cooldownField: "_npcFleeWarpAtMs",
    cooldownMs: NPC_FLEE_WARP_COOLDOWN_MS,
    nowMs,
    warpSender,
  });
}

function clearNpcFleeState(controller) {
  if (controller && toFiniteNumber(controller._npcFleeAlignStartedAtMs, 0) > 0) {
    controller._npcFleeAlignStartedAtMs = 0;
  }
}

function syncNpcMovement(scene, entity, target, movementDirective) {
  if (flightFliesHull(scene, entity)) return;

  const movementMode = String(movementDirective && movementDirective.movementMode || "orbit");
  if (movementMode === "hold" || movementMode === "stop") {
    stopNpcMovement(scene, entity);
    return;
  }
  // #85: an align-out already committed to a warp must not be re-ordered (a goto cancels the warp).
  const alignOutPoint = movementMode === NPC_ALIGN_OUT_MODE ? resolveNpcAlignOutPoint(movementDirective) : null;
  if (movementMode === NPC_ALIGN_OUT_MODE && isEntityWarping(entity, scene)) return;
  const gotoPoint = alignOutPoint || (movementDirective && movementDirective.gotoPoint);
  if ((movementMode === "goto" || alignOutPoint) && gotoPoint) {
    const currentPoint = entity.targetPoint || null;
    if (
      entity.mode !== "GOTO" ||
      !currentPoint ||
      Math.abs(toFiniteNumber(currentPoint.x, 0) - gotoPoint.x) > 1 ||
      Math.abs(toFiniteNumber(currentPoint.y, 0) - gotoPoint.y) > 1 ||
      Math.abs(toFiniteNumber(currentPoint.z, 0) - gotoPoint.z) > 1
    ) {
      logNpcMovementCommand(
        scene,
        entity,
        target,
        "gotoPoint",
        0,
        getNpcCombatPort(scene).gotoPoint(entity, gotoPoint, {
          queueHistorySafeContract: true,
          suppressFreshAcquireReplay: true,
        }),
      );
    }
    return;
  }
  // "flee" is the only mode that flies AWAY from its subject, so it is the only
  // one that computes a point rather than naming an entity. It reuses gotoPoint
  // rather than inventing a mode in the destiny layer: the run point is a place,
  // and a place is what gotoPoint takes.
  // An align-out that names no usable exit point flies as a plain flee.
  if (movementMode === "flee" || movementMode === NPC_ALIGN_OUT_MODE) {
    // Already committed to a warp (the flight's escape warp aligns first): a run order
    // here would cancel it.
    if (isEntityWarping(entity, scene)) return;
    const runPoint = resolveNpcFleeRunPoint(entity, target);
    if (!runPoint) {
      stopNpcMovement(scene, entity);
      return;
    }
    const currentPoint = entity.targetPoint || null;
    if (
      entity.mode !== "GOTO" ||
      !currentPoint ||
      distance(currentPoint, runPoint) > NPC_FLEE_RUN_REISSUE_METERS
    ) {
      logNpcMovementCommand(
        scene,
        entity,
        target,
        "fleePoint",
        NPC_FLEE_RUN_DISTANCE_METERS,
        getNpcCombatPort(scene).gotoPoint(entity, runPoint, {
          queueHistorySafeContract: true,
          suppressFreshAcquireReplay: true,
        }),
      );
    }
    return;
  }
  if (movementMode === "follow") {
    const followRangeMeters = Math.max(
      0,
      toFiniteNumber(movementDirective && movementDirective.followRangeMeters, 0),
    );
    if (
      hasPendingNpcMovement(scene, entity) ||
      entity.mode !== "FOLLOW" ||
      toPositiveInt(entity.targetEntityID, 0) !== toPositiveInt(target.itemID, 0) ||
      Math.abs(toFiniteNumber(entity.followRange, 0) - followRangeMeters) > 1
    ) {
      logNpcMovementCommand(
        scene,
        entity,
        target,
        "followBall",
        followRangeMeters,
        getNpcCombatPort(scene).followBall(entity, target.itemID, followRangeMeters, {
          queueHistorySafeContract: true,
          suppressFreshAcquireReplay: true,
        }),
      );
    }
    return;
  }

  const orbitDistanceMeters = Math.max(
    0,
    toFiniteNumber(movementDirective && movementDirective.orbitDistanceMeters, 0),
  );
  const surfaceDistanceMeters = getSurfaceDistance(entity, target);
  const sameTarget =
    toPositiveInt(entity.targetEntityID, 0) === toPositiveInt(target.itemID, 0);
  const followRangeMatchesOrbit =
    Math.abs(toFiniteNumber(entity.followRange, 0) - orbitDistanceMeters) <= 1;
  const currentlyFollowingOrbitBand =
    entity.mode === "FOLLOW" &&
    sameTarget &&
    followRangeMatchesOrbit;
  const {
    reacquireMeters: orbitReacquireDistanceMeters,
    settleMeters: orbitSettleDistanceMeters,
  } = resolveOrbitBandThresholds(orbitDistanceMeters);
  if (
    surfaceDistanceMeters > orbitReacquireDistanceMeters ||
    (
      currentlyFollowingOrbitBand &&
      surfaceDistanceMeters > orbitSettleDistanceMeters
    )
  ) {
    if (
      hasPendingNpcMovement(scene, entity) ||
      entity.mode !== "FOLLOW" ||
      toPositiveInt(entity.targetEntityID, 0) !== toPositiveInt(target.itemID, 0) ||
      Math.abs(toFiniteNumber(entity.followRange, 0) - orbitDistanceMeters) > 1
    ) {
      // CCP-style orbit commands still spend most of their time in "close the
      // gap first" behavior when the target opens range. Keeping our NPCs on a
      // pure orbit vector that far outside the requested band lets some hulls
      // spiral inefficiently or even grow range after abrupt target movement.
      // Re-enter follow until we are back near the requested orbit band, then
      // hand the ship back to orbit mode. `client/jolt9.txt` showed that
      // returning to orbit as soon as the ship is merely "not far anymore"
      // creates visible FOLLOW -> ORBIT churn, so keep FOLLOW latched until we
      // are genuinely near the requested orbit band.
      logNpcMovementCommand(
        scene,
        entity,
        target,
        "followBall.orbitBand",
        orbitDistanceMeters,
        getNpcCombatPort(scene).followBall(entity, target.itemID, orbitDistanceMeters, {
          queueHistorySafeContract: true,
          suppressFreshAcquireReplay: true,
        }),
      );
    }
    return;
  }
  if (
    hasPendingNpcMovement(scene, entity) ||
    entity.mode !== "ORBIT" ||
    toPositiveInt(entity.targetEntityID, 0) !== toPositiveInt(target.itemID, 0) ||
    Math.abs(toFiniteNumber(entity.orbitDistance, 0) - orbitDistanceMeters) > 1
  ) {
    logNpcMovementCommand(
      scene,
      entity,
      target,
      "orbit",
      orbitDistanceMeters,
      getNpcCombatPort(scene).orbit(entity, target.itemID, orbitDistanceMeters, {
        queueHistorySafeContract: true,
        suppressFreshAcquireReplay: true,
        // An assigned orbit plane rides through to the Carbon planner; an
        // absent one leaves the command exactly as it always was.
        ...(movementDirective && movementDirective.orbitPlaneNormal
          ? {
              orbitPlaneNormal: movementDirective.orbitPlaneNormal,
              orbitDirection: movementDirective.orbitDirection || 1,
            }
          : {}),
      }),
    );
  }
}

function deactivateNpcPropulsion(scene, entity) {
  if (!scene || !entity) {
    return;
  }


  const now = toFiniteNumber(
    scene.getCurrentSimTimeMs && scene.getCurrentSimTimeMs(),
    Date.now(),
  );
  for (const effectState of getNpcCombatPort(scene).effects(entity)) {
    if (!effectState) {
      continue;
    }
    if (
      effectState.effectName !== PROPULSION_EFFECT_AFTERBURNER &&
      effectState.effectName !== PROPULSION_EFFECT_MICROWARPDRIVE
    ) {
      continue;
    }
    if (effectState.npcSyntheticPropulsion === true) {
      getNpcCombatPort(scene).removeSyntheticEffect(entity, effectState.moduleID);
      scene.refreshShipEntityDerivedState(entity, {
        broadcast: true,
        broadcastOptions: buildNpcSyntheticPropulsionBroadcastOptions(),
      });
      if (effectState.guid) {
        scene.broadcastSpecialFx(
          entity.itemID,
          effectState.guid,
          buildNpcSyntheticPropulsionFxOptions({
            moduleID: null,
            moduleTypeID: null,
            start: false,
            active: false,
            duration: effectState.durationMs,
          }),
          entity,
        );
      }
      continue;
    }
    // The pilot brain runs this hull's fitted propulsion.
    if (pilotBrainOwnsPropulsion(entity)) {
      continue;
    }
    getNpcCombatPort(scene).deactivatePropulsionModule(entity,
      toPositiveInt(effectState.moduleID, 0),
      {
        reason: "npc",
        deferUntilCycle: false,
      },
    );
  }
}

function activateNpcSyntheticPropulsion(scene, entity, behaviorProfile) {
  if (!scene || !entity) {
    return false;
  }

  const template = resolveSyntheticChasePropulsionTemplate(behaviorProfile);
  if (!template) {
    return false;
  }


  for (const effectState of getNpcCombatPort(scene).effects(entity)) {
    if (
      effectState &&
      effectState.npcSyntheticPropulsion === true &&
      effectState.effectName === template.effectName
    ) {
      return true;
    }
  }

  const now = toFiniteNumber(
    scene.getCurrentSimTimeMs && scene.getCurrentSimTimeMs(),
    Date.now(),
  );
  const effectState = {
    moduleID: -Math.max(1, toPositiveInt(entity.itemID, 0)),
    effectName: template.effectName,
    groupID: 0,
    typeID: 0,
    startedAtMs: now,
    durationMs: NPC_SYNTHETIC_PROPULSION_DURATION_MS,
    nextCycleAtMs: now + NPC_SYNTHETIC_PROPULSION_DURATION_MS,
    capNeed: 0,
    speedFactor: toFiniteNumber(template.speedFactor, 0),
    speedBoostFactor: toFiniteNumber(template.speedBoostFactor, 0),
    massAddition: toFiniteNumber(template.massAddition, 0),
    signatureRadiusBonus: toFiniteNumber(template.signatureRadiusBonus, 0),
    reactivationDelayMs: 0,
    guid: String(template.guid || ""),
    repeat: null,
    consequenceDelivery: "continuous",
    deactivationRequestedAtMs: 0,
    deactivateAtMs: 0,
    stopReason: null,
    npcSyntheticPropulsion: true,
  };
  getNpcCombatPort(scene).setSyntheticEffect(entity, effectState);
  scene.refreshShipEntityDerivedState(entity, {
    broadcast: true,
    broadcastOptions: buildNpcSyntheticPropulsionBroadcastOptions(),
  });
  if (effectState.guid) {
    scene.broadcastSpecialFx(
      entity.itemID,
      effectState.guid,
      buildNpcSyntheticPropulsionFxOptions({
        moduleID: null,
        moduleTypeID: null,
        start: true,
        active: true,
        duration: effectState.durationMs,
      }),
      entity,
    );
  }
  return true;
}

function syncNpcPropulsion(scene, entity, target, behaviorProfile) {
  if (!scene || !entity) {
    return;
  }
  // The pilot brain runs this hull's fitted propulsion.
  if (pilotBrainOwnsPropulsion(entity)) {
    return;
  }

  if (behaviorProfile.useFightPropulsion === true) {
    syncNpcFightPropulsion(scene, entity, target, behaviorProfile);
    return;
  }

  if (behaviorProfile.useChasePropulsion !== true ||
      (String(entity.dungeonEncounterKey || "").startsWith("fw-open:") &&
        !require("../../services/faction/fwOpenRuntime").hasPlayerPropulsion(scene, entity))) {
    deactivateNpcPropulsion(scene, entity);
    return;
  }
  if (!target) return;

  const propulsionModules = getNpcPropulsionModules(entity);
  if (propulsionModules.length === 0) {
    const activateDistanceMeters = Math.max(
      0,
      toFiniteNumber(behaviorProfile.chasePropulsionActivateDistanceMeters, 10_000),
    );
    const deactivateDistanceMeters = Math.max(
      0,
      toFiniteNumber(
        behaviorProfile.chasePropulsionDeactivateDistanceMeters,
        activateDistanceMeters,
      ),
    );
    const surfaceDistanceMeters = getSurfaceDistance(entity, target);
    if (surfaceDistanceMeters <= deactivateDistanceMeters) {
      deactivateNpcPropulsion(scene, entity);
      return;
    }
    if (surfaceDistanceMeters <= activateDistanceMeters) {
      return;
    }
    activateNpcSyntheticPropulsion(scene, entity, behaviorProfile);
    return;
  }

  const activateDistanceMeters = Math.max(
    0,
    toFiniteNumber(behaviorProfile.chasePropulsionActivateDistanceMeters, 10_000),
  );
  const deactivateDistanceMeters = Math.max(
    0,
    toFiniteNumber(
      behaviorProfile.chasePropulsionDeactivateDistanceMeters,
      activateDistanceMeters,
    ),
  );
  const surfaceDistanceMeters = getSurfaceDistance(entity, target);
  const preferredPropulsion = propulsionModules[0];
  const preferredModuleID = toPositiveInt(
    preferredPropulsion && preferredPropulsion.moduleItem && preferredPropulsion.moduleItem.itemID,
    0,
  );
  const activePropulsionEffects = getNpcCombatPort(scene).effects(entity).filter((effectState) => (
      effectState &&
      (
        effectState.effectName === PROPULSION_EFFECT_AFTERBURNER ||
        effectState.effectName === PROPULSION_EFFECT_MICROWARPDRIVE
      )
    ));
  const hasPreferredPropulsionActive = activePropulsionEffects.some((effectState) => (
    toPositiveInt(effectState && effectState.moduleID, 0) === preferredModuleID
  ));

  if (surfaceDistanceMeters <= deactivateDistanceMeters) {
    if (activePropulsionEffects.length > 0) {
      deactivateNpcPropulsion(scene, entity);
    }
    return;
  }

  if (surfaceDistanceMeters <= activateDistanceMeters) {
    return;
  }

  if (hasPreferredPropulsionActive) {
    return;
  }

  if (activePropulsionEffects.length > 0) {
    deactivateNpcPropulsion(scene, entity);
    return;
  }


  getNpcCombatPort(scene).activatePropulsionModule(entity,
    preferredPropulsion.moduleItem,
    preferredPropulsion.effectName,
    {
      repeat: null,
    },
  );
}

// Is this hull flying as a tackler this think, and if so at what orbit?
//
// A wing's named tackler is one unless its order says `tackle: false` (a spare
// tackler once every target is held); an order saying `tackle: true` makes one;
// a pirate hunt's tackle role is one. Only against a ship, only on an orbit
// directive -- a follow, goto, hold or flee is somebody else's decision -- and
// only with a tackle module fitted, because an orbit at "0.7 of nothing" is not
// a tackle.
function resolveTacklerOrbitMeters(entity, manualOrder, target, movementDirective, nowMs) {
  if (!entity || !target || target.kind !== "ship") return 0;
  const mode = String(movementDirective && movementDirective.movementMode || "").trim();
  if (mode && mode !== "orbit" && mode !== "keepRange") return 0;
  const ordered = manualOrder && manualOrder.tackle;
  const tackler = ordered === true ||
    (ordered !== false && (npcTackle.isWingTackler(entity) || npcFightFlying.isTackler(entity))) ||
    pirateHuntOrders.get(entity, nowMs)?.role === "tackle";
  return tackler ? npcTackle.tacklerOrbitMeters(entity) : 0;
}

// The fight drive of a living fighter group's non-tackler hulls (C4, combat-w2; design sec 5).
//
// Lit while the target is farther than the hull's band + 20%; an MWD is cut inside the band (a 500% signature is a liability
// at range, and a scram kills it anyway), an afterburner may stay. Between the two edges nothing changes. Hysteresis: a hull
// toggles its drive at most once per PROP_TOGGLE_MS (fightRoles.propAllowed), so a hull riding the edge does not flicker.
// A hull with no prop mod falls back to the chase lane's synthetic boost on the same band.
function syncNpcFightPropulsion(scene, entity, target, behaviorProfile) {
  const band = Math.max(0, toFiniteNumber(behaviorProfile.fightBandMeters, 0));
  const nowMs = toFiniteNumber(behaviorProfile.fightNowMs, Date.now());
  const propulsionModules = getNpcPropulsionModules(entity);
  if (propulsionModules.length === 0) {
    syncNpcPropulsion(scene, entity, target, {
      ...behaviorProfile,
      useFightPropulsion: false,
      useChasePropulsion: true,
      chasePropulsionActivateDistanceMeters: band * 1.2,
      chasePropulsionDeactivateDistanceMeters: band,
    });
    return;
  }
  const port = getNpcCombatPort(scene);
  const surfaceDistanceMeters = getSurfaceDistance(entity, target);
  const active = port.effects(entity).filter((effectState) => (
    effectState &&
    (
      effectState.effectName === PROPULSION_EFFECT_AFTERBURNER ||
      effectState.effectName === PROPULSION_EFFECT_MICROWARPDRIVE
    )
  ));
  if (surfaceDistanceMeters <= band) {
    const mwd = active.filter((effectState) => effectState.effectName === PROPULSION_EFFECT_MICROWARPDRIVE);
    if (mwd.length > 0 && npcFightFlying.propAllowed(entity, nowMs)) {
      for (const effectState of mwd) {
        port.deactivatePropulsionModule(entity, toPositiveInt(effectState.moduleID, 0), {
          reason: "npc",
          deferUntilCycle: false,
        });
      }
      npcFightFlying.propToggled(entity, nowMs);
    }
    return;
  }
  if (surfaceDistanceMeters > band * 1.2 && active.length === 0 && npcFightFlying.propAllowed(entity, nowMs)) {
    const choice = propulsionModules[0];
    port.activatePropulsionModule(entity, choice.moduleItem, choice.effectName, { repeat: null });
    npcFightFlying.propToggled(entity, nowMs);
  }
}

// The tackler's drive (owner, 28 Oct 2026; EVE University tackling rules).
//
// Lit while closing on the orbit band. Once inside it an MWD is cut -- it is
// dead under the target's scram anyway, and a 500% signature is a liability --
// while an afterburner may stay lit, because transversal is the tackler's tank.
// An MWD that was cut is relit only once the target has opened past the band's
// reacquire edge, so a tackler riding the band edge does not flicker its drive.
// A hull with no prop mod falls back to the chase lane's synthetic boost on the
// same band.
function syncNpcTacklerPropulsion(scene, entity, target, behaviorProfile, orbitMeters) {
  if (!scene || !entity || !target) {
    return;
  }
  // The pilot brain runs this hull's fitted propulsion.
  if (pilotBrainOwnsPropulsion(entity)) {
    return;
  }
  const { reacquireMeters, settleMeters } = resolveOrbitBandThresholds(orbitMeters);
  const propulsionModules = getNpcPropulsionModules(entity);
  if (propulsionModules.length === 0) {
    syncNpcPropulsion(scene, entity, target, {
      ...behaviorProfile,
      useChasePropulsion: true,
      chasePropulsionActivateDistanceMeters: settleMeters,
      chasePropulsionDeactivateDistanceMeters: settleMeters,
    });
    return;
  }
  const port = getNpcCombatPort(scene);
  const surfaceDistanceMeters = getSurfaceDistance(entity, target);
  const active = port.effects(entity).filter((effectState) => (
    effectState &&
    (
      effectState.effectName === PROPULSION_EFFECT_AFTERBURNER ||
      effectState.effectName === PROPULSION_EFFECT_MICROWARPDRIVE
    )
  ));
  if (surfaceDistanceMeters <= settleMeters) {
    for (const effectState of active) {
      if (effectState.effectName !== PROPULSION_EFFECT_MICROWARPDRIVE) continue;
      port.deactivatePropulsionModule(entity, toPositiveInt(effectState.moduleID, 0), {
        reason: "npc",
        deferUntilCycle: false,
      });
    }
    return;
  }
  if (active.length > 0) {
    return;
  }
  const afterburner = propulsionModules.find((entry) => (
    entry.effectName === PROPULSION_EFFECT_AFTERBURNER
  ));
  const choice = surfaceDistanceMeters > reacquireMeters || !afterburner
    ? propulsionModules[0]
    : afterburner;
  if (
    choice.effectName === PROPULSION_EFFECT_MICROWARPDRIVE &&
    surfaceDistanceMeters <= reacquireMeters
  ) {
    return;
  }
  port.activatePropulsionModule(entity, choice.moduleItem, choice.effectName, {
    repeat: null,
  });
}

// The propulsion lane, inverted.
//
// syncNpcPropulsion lights the drive when the target is FAR and cuts it when it
// is near, because it exists to close range. A hull running away wants exactly
// the opposite and wants it unconditionally, so it gets its own two dozen lines
// rather than a flag threaded through that one -- see the lane table in
// docs/NPC-ENGINE.md, where propulsion is already the lane with no shared
// teardown and the most surprising gate.
//
// Real fitted modules only. The synthetic fallback in the chase lane exists to
// give rats with no prop mod a plausible chase speed; handing the same free
// boost to every fleeing freighter would make them uncatchable by a hull that
// can see they have no afterburner.
function syncNpcFleePropulsion(scene, entity) {
  if (!scene || !entity) {
    return;
  }
  // The pilot brain runs this hull's fitted propulsion.
  if (pilotBrainOwnsPropulsion(entity)) {
    return;
  }
  const propulsionModules = getNpcPropulsionModules(entity);
  if (propulsionModules.length === 0) {
    return;
  }
  const hasPropulsionActive = getNpcCombatPort(scene).effects(entity).some((effectState) => (
      effectState &&
      (
        effectState.effectName === PROPULSION_EFFECT_AFTERBURNER ||
        effectState.effectName === PROPULSION_EFFECT_MICROWARPDRIVE
      )
    ));
  if (hasPropulsionActive) {
    return;
  }
  const preferredPropulsion = propulsionModules[0];
  getNpcCombatPort(scene).activatePropulsionModule(entity,
    preferredPropulsion.moduleItem,
    preferredPropulsion.effectName,
    {
      repeat: null,
    },
  );
}


function syncNpcReturnHome(scene, entity, controller, behaviorProfile, now) {
  if (flightFliesHull(scene, entity)) {
    controller.returningHome = false;
    return;
  }

  const homePosition = controller && controller.homePosition;
  if (!homePosition || behaviorProfile.returnToHomeWhenIdle === false) {
    controller.returningHome = false;
    stopNpcMovement(scene, entity, "returnHome");
    return;
  }

  const arrivalMeters = Math.max(
    250,
    toFiniteNumber(behaviorProfile.homeArrivalMeters, 1500),
  );
  const distanceToHome = distance(entity.position, homePosition);
  if (distanceToHome <= arrivalMeters) {
    controller.returningHome = false;
    stopNpcMovement(scene, entity, "returnHome");
    return;
  }

  const homeDirection = normalizeVector(
    subtractVectors(homePosition, entity.position),
    entity.direction || controller.homeDirection || { x: 1, y: 0, z: 0 },
  );
  const shouldRefreshCommand =
    hasPendingNpcMovement(scene, entity) ||
    entity.mode !== "GOTO" ||
    toFiniteNumber(controller.lastHomeCommandAtMs, 0) + 1_000 <= now ||
    isDirectionChangeSignificant(controller.lastHomeDirection || null, homeDirection);

  controller.returningHome = true;
  if (!shouldRefreshCommand) {
    return;
  }

  getNpcCombatPort(scene).gotoDirection(entity, homeDirection, {
    commandSource: "returnHome",
    queueHistorySafeContract: true,
    suppressFreshAcquireReplay: true,
  });
  controller.lastHomeCommandAtMs = now;
  controller.lastHomeDirection = homeDirection;
}

// A career mission leader (e.g. Wolf in the Military career's part 3) flies toward a pilot on
// his grid from far off without targeting him: idleApproachPlayerRangeMeters only moves the
// NPC, at its cruise speed. With warpOffWhenTargeted he warps off his grid as soon as a pilot
// starts to lock him, so he is never engaged (EVE University wiki: "will warp off before you
// can engage it"), and is removed once he lands.
function isNpcTargetedByPlayer(scene, entity) {
  const entityID = toPositiveInt(entity && entity.itemID, 0);
  if (typeof scene.getTargetersForEntity === "function" &&
    scene.getTargetersForEntity(entity).some((sourceID) =>
      resolveCombatActorClass(scene.getEntityByID(sourceID)) === "player")) {
    return true;
  }
  if (typeof scene.getSortedPendingTargetLocks !== "function") {
    return false;
  }
  for (const candidate of scene.dynamicEntities.values()) {
    if (resolveCombatActorClass(candidate) === "player" &&
      scene.getSortedPendingTargetLocks(candidate).some((lock) => toPositiveInt(lock && lock.targetID, 0) === entityID)) {
      return true;
    }
  }
  return false;
}

function syncNpcIdleApproachPlayer(scene, entity, controller, behaviorProfile, nowMs) {
  const approachRangeMeters = Math.max(
    0,
    toFiniteNumber(behaviorProfile && behaviorProfile.idleApproachPlayerRangeMeters, 0),
  );
  if (approachRangeMeters <= 0) {
    return false;
  }
  if (controller.warpedOffFromPlayer === true) {
    // The warp applies at the next Destiny tick: he is gone once he was seen in warp and
    // has left it. A warp refused when it applied leaves him as he was, to try again.
    if (isEntityInActiveWarp(entity)) {
      controller.warpOffSeenInWarp = true;
    } else if (controller.warpOffSeenInWarp === true) {
      getNativeNpcService().destroyNativeNpcController(controller, { scene });
    } else if (!hasPendingNpcMovement(scene, entity)) {
      controller.warpedOffFromPlayer = false;
    }
    return true;
  }
  const player = findNearestCombatTarget(scene, entity, approachRangeMeters, {
    allowedTargetClasses: ["player"],
  });
  if (!player) {
    return false;
  }
  if (behaviorProfile.warpOffWhenTargeted === true && isNpcTargetedByPlayer(scene, entity)) {
    // One grid bubble box straight away from the pilot leaves his grid whatever the boxes.
    const away = normalizeVector(subtractVectors(entity.position, player.position), { x: 1, y: 0, z: 0 });
    const destination = {
      x: entity.position.x + away.x * GRID_BUBBLE_BOX_METERS,
      y: entity.position.y + away.y * GRID_BUBBLE_BOX_METERS,
      z: entity.position.z + away.z * GRID_BUBBLE_BOX_METERS,
    };
    const warp = beginNpcWarpToPoint(scene, entity, controller, destination, { nowMs });
    if (warp && warp.success) {
      controller.warpedOffFromPlayer = true;
    }
    return true;
  }
  syncNpcMovement(scene, entity, player, {
    movementMode: "follow",
    followRangeMeters: Math.max(0, toFiniteNumber(behaviorProfile.followRangeMeters, 0)),
  });
  controller.returningHome = false;
  return true;
}

function resolveIdleAnchorEntity(scene, controller, entity) {
  const anchorID = toPositiveInt(controller && controller.anchorID, 0);
  if (!scene || !anchorID || anchorID === toPositiveInt(entity && entity.itemID, 0)) {
    return null;
  }

  return scene.getEntityByID(anchorID);
}

function resolveIdleAnchorOrbitDistance(entity, controller, anchorEntity, behaviorProfile) {
  const explicitDistance = Math.max(
    0,
    toFiniteNumber(behaviorProfile && behaviorProfile.idleAnchorOrbitDistanceMeters, 0),
  );
  if (explicitDistance > 0) {
    return explicitDistance;
  }

  const homePosition = controller && controller.homePosition;
  if (homePosition && anchorEntity && anchorEntity.position) {
    const derivedSurfaceDistance = Math.max(
      0,
      distance(homePosition, anchorEntity.position) -
        toFiniteNumber(entity && entity.radius, 0) -
        toFiniteNumber(anchorEntity && anchorEntity.radius, 0),
    );
    if (derivedSurfaceDistance > 0) {
      return derivedSurfaceDistance;
    }
  }

  return Math.max(
    2_500,
    toFiniteNumber(behaviorProfile && behaviorProfile.orbitDistanceMeters, 0),
  );
}

function syncNpcIdleAnchorOrbit(scene, entity, controller, behaviorProfile) {
  if (flightFliesHull(scene, entity)) return true;
  if (behaviorProfile.idleAnchorOrbit !== true) {
    return false;
  }

  const anchorEntity = resolveIdleAnchorEntity(scene, controller, entity);
  if (!anchorEntity) {
    return false;
  }

  const orbitDistanceMeters = resolveIdleAnchorOrbitDistance(
    entity,
    controller,
    anchorEntity,
    behaviorProfile,
  );
  if (orbitDistanceMeters <= 0) {
    return false;
  }

  if (
    hasPendingNpcMovement(scene, entity) ||
    entity.mode !== "ORBIT" ||
    toPositiveInt(entity.targetEntityID, 0) !== toPositiveInt(anchorEntity.itemID, 0) ||
    Math.abs(toFiniteNumber(entity.orbitDistance, 0) - orbitDistanceMeters) > 1
  ) {
    getNpcCombatPort(scene).orbit(entity,
      anchorEntity.itemID,
      orbitDistanceMeters,
      {
        queueHistorySafeContract: true,
        suppressFreshAcquireReplay: true,
      },
    );
  }

  controller.returningHome = false;

  // An anchored ship that fell behind its anchor burns its prop mod to catch
  // up, and shuts it off once it closes -- the same hysteresis chase
  // propulsion applies against a combat target. The idle branch skips its
  // usual propulsion teardown when both flags are on; see the
  // clearNpcCombatState call in tickController.
  if (behaviorProfile.useChasePropulsion === true) {
    syncNpcPropulsion(scene, entity, anchorEntity, behaviorProfile);
  }
  return true;
}

function tryNpcIdleAnchorWarp(scene, entity, controller, behaviorProfile, nowMs) {
  if (!scene || !entity || !controller || behaviorProfile.idleAnchorOrbit !== true) {
    return {
      handled: false,
      nextThinkAtMs: null,
    };
  }

  const anchorEntity = resolveIdleAnchorEntity(scene, controller, entity);
  if (!anchorEntity) {
    return {
      handled: false,
      nextThinkAtMs: null,
    };
  }

  if (
    toPositiveInt(entity.bubbleID, 0) > 0 &&
    toPositiveInt(anchorEntity.bubbleID, 0) > 0 &&
    toPositiveInt(entity.bubbleID, 0) === toPositiveInt(anchorEntity.bubbleID, 0)
  ) {
    return {
      handled: false,
      nextThinkAtMs: null,
    };
  }

  const anchorDestination = resolveDrifterPursuitPoint(anchorEntity);
  if (
    !anchorDestination ||
    distance(entity.position, anchorDestination) <= NPC_IDLE_ANCHOR_WARP_MIN_DISTANCE_METERS
  ) {
    return {
      handled: false,
      nextThinkAtMs: null,
    };
  }

  return beginNpcWarpToPoint(
    scene,
    entity,
    controller,
    anchorDestination,
    {
      cooldownField: "lastIdleAnchorWarpAtMs",
      cooldownMs: NPC_IDLE_ANCHOR_WARP_COOLDOWN_MS,
      nowMs,
      warpSender: "nbl-idle-anchor",
    },
  );
}

// Committed to a warp, which is broader than the canonical
// `isEntityInActiveWarp`: a hull whose warp order still waits in the scene's
// movement queue (EveJS 261028's Destiny tick applies it at the next tick) has
// not entered warp yet but must not be given a movement command either. This is
// the guard `beginNpcWarpToPoint` applies before starting one, named so the two
// cannot drift apart. Without a scene only mode WARP can answer; pendingWarp and
// warpState are what pre-261028 entities and test fakes carry.
function isEntityWarping(entity, scene = null) {
  return Boolean(
    entity &&
    (
      entity.mode === "WARP" ||
      (scene && typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity)) ||
      entity.pendingWarp ||
      entity.warpState
    ),
  );
}

// Deterministic per-hull offset so a wing warping to one point lands as a
// loose formation instead of three hulls sharing a coordinate. Derived from
// itemID, so the same hull always takes the same slot in the formation.
function resolveManualFollowWarpOffset(entity, point) {
  const itemID = toPositiveInt(entity && entity.itemID, 0);
  if (!point) {
    return null;
  }
  if (!itemID) {
    // No stable identity to derive a slot from; warping to the point itself
    // beats warping to the origin of the system.
    return cloneVector(point, point);
  }
  const angle = (itemID % 360) * (Math.PI / 180);
  return {
    x: toFiniteNumber(point.x, 0) +
      (Math.cos(angle) * NPC_MANUAL_FOLLOW_WARP_SPREAD_METERS),
    y: toFiniteNumber(point.y, 0) +
      (((itemID % 7) - 3) * (NPC_MANUAL_FOLLOW_WARP_SPREAD_METERS / 4)),
    z: toFiniteNumber(point.z, 0) +
      (Math.sin(angle) * NPC_MANUAL_FOLLOW_WARP_SPREAD_METERS),
  };
}

// Sublight follow closes a 2.5 km band; it does not close the 30 AU a warp
// crosses, which is why an escort ordered to follow a player who warps burns
// after them forever and never arrives. A follow order carrying
// `warpFollowRangeMeters` warps instead, aimed at the target's own warp
// destination when it has one -- so the wing leaves with its employer rather
// than after them.
//
// The decision is kept separate from the warp so it can be read, and tested,
// without a scene: where should this hull warp to in order to stay with what
// it is following, if anywhere?
function resolveManualFollowWarpDestination(entity, manualOrder, targetEntity) {
  const warpFollowRangeMeters = Math.max(
    0,
    toFiniteNumber(manualOrder && manualOrder.warpFollowRangeMeters, 0),
  );
  if (
    !entity ||
    !targetEntity ||
    warpFollowRangeMeters <= 0 ||
    !npcOrders.orderWarpFollows(manualOrder)
  ) {
    return null;
  }

  // Aligning is not leaving. Every subwarp command sets `targetPoint`, and
  // aligning to a celestial sets it to that celestial, so reading the pursuit
  // point unconditionally sent the wing 30 AU away the moment its employer
  // turned their ship -- before they had committed to anything. Only a warp
  // reads a destination: pending, preparing, or in flight.
  //
  // In warp it is the same pursuit point the Drifter packs use, which is what
  // makes the wing leave with its employer instead of chasing the hole they
  // left behind. Sublight it is where the employer actually is, so a wing that
  // missed a warp still catches up.
  const pursuitPoint = isEntityWarping(targetEntity)
    ? resolveDrifterPursuitPoint(targetEntity)
    : (
      targetEntity.position && typeof targetEntity.position === "object"
        ? cloneVector(targetEntity.position)
        : null
    );
  if (
    !pursuitPoint ||
    distance(entity.position, pursuitPoint) <= warpFollowRangeMeters
  ) {
    return null;
  }
  // A heavy lands at its weapon range, on the side it comes from, instead of beside its target (the order says how far).
  const arrivalRangeMeters = Math.max(0, toFiniteNumber(manualOrder.warpArrivalRangeMeters, 0));
  if (arrivalRangeMeters > 0) {
    const gap = distance(entity.position, pursuitPoint) || 1;
    const standOff = arrivalRangeMeters / gap;
    return resolveManualFollowWarpOffset(entity, {
      x: toFiniteNumber(pursuitPoint.x, 0) + (toFiniteNumber(entity.position.x, 0) - toFiniteNumber(pursuitPoint.x, 0)) * standOff,
      y: toFiniteNumber(pursuitPoint.y, 0) + (toFiniteNumber(entity.position.y, 0) - toFiniteNumber(pursuitPoint.y, 0)) * standOff,
      z: toFiniteNumber(pursuitPoint.z, 0) + (toFiniteNumber(entity.position.z, 0) - toFiniteNumber(pursuitPoint.z, 0)) * standOff,
    });
  }
  return resolveManualFollowWarpOffset(entity, pursuitPoint);
}

// Runs before target resolution on purpose. `isValidCombatTarget` discards a
// target that is itself in warp, so by the time a follow order has resolved a
// desired target the one case this exists for -- the employer warping off --
// has already been thrown away.
function tryManualFollowWarp(scene, entity, controller, manualOrder, nowMs) {
  if (
    !scene ||
    !entity ||
    !controller ||
    Math.max(0, toFiniteNumber(manualOrder && manualOrder.warpFollowRangeMeters, 0)) <= 0
  ) {
    return { handled: false, nextThinkAtMs: null };
  }

  // Mid-warp there is nothing to decide, and letting the rest of the tick run
  // would issue a movement command that cancels the warp in flight.
  if (isEntityWarping(entity, scene)) {
    return { handled: true, nextThinkAtMs: nowMs + 1_000 };
  }

  const destination = resolveManualFollowWarpDestination(
    entity,
    manualOrder,
    scene.getEntityByID(toPositiveInt(manualOrder && manualOrder.targetID, 0)),
  );
  if (!destination) {
    return { handled: false, nextThinkAtMs: null };
  }

  return beginNpcWarpToPoint(
    scene,
    entity,
    controller,
    destination,
    {
      cooldownField: "lastManualFollowWarpAtMs",
      cooldownMs: NPC_MANUAL_FOLLOW_WARP_COOLDOWN_MS,
      nowMs,
      warpSender: "nbl-follow",
    },
  );
}

// b20 fight-wing-range step-0 diag (kept, LU Perf: once per hull per fight episode, a WeakSet on the hull; the episode ends when
// the C1 fight flag drops). A hull of a FIGHT wing that will not fight says why, once:
//   [LivingFight] think-skip flight= ship= reason=<noTarget:admission|range|warp|none|gate:<skip>|leash> beyondLeash=0|1 homeKm= owns=0|1
const fightDiagLogged = new WeakSet();
function noteFightThinkDiag(scene, entity, controller, behaviorProfile, desiredTarget, gateSkip, now) {
  if (fightDiagLogged.has(entity) || isEntityWarping(entity)) return;   // a hull in warp is the flight's to fly
  const beyondLeash = isBeyondLeash(entity, controller, behaviorProfile);
  let reason = null;
  if (!desiredTarget) {
    const aim = scene.getEntityByID(toPositiveInt(controller.preferredTargetID, 0));
    if (!aim) return;   // no aim: nothing this wing was asked to fight
    const range = resolveNpcAcquisitionRangeMeters(behaviorProfile, behaviorProfile.aggressionRangeMeters);
    reason = isEntityWarping(aim) ? "noTarget:warp"
      : !isValidCombatTarget(entity, aim) ? "noTarget:admission"
        : range > 0 && getSurfaceDistance(entity, aim) > range ? "noTarget:range" : "noTarget:none";
  } else if (gateSkip) {
    reason = `gate:${gateSkip}`;
  } else if (beyondLeash) {
    reason = "leash";
  }
  if (!reason) return;
  fightDiagLogged.add(entity);
  const home = controller.homePosition;
  log.info(
    `[LivingFight] think-skip flight=${entity.livingUniverseFlightID} ship=${toPositiveInt(entity.itemID, 0)} reason=${reason} ` +
      `beyondLeash=${beyondLeash ? 1 : 0} homeKm=${home ? (distance(entity.position, home) / 1000).toFixed(1) : "none"} ` +
      `owns=${flightFliesHull(scene, entity) ? 1 : 0}`,
  );
}

// LU Perf (b20 fight-wing-range): focus() runs for unordered LU fighters on every think now, and it asks admission for the group
// primary whenever the hull's own pick differs. The answer is kept per hull for 1 s or until the primary changes (WeakMap on the
// hull, memory only). focusAdmissionReads counts the real reads (LU Perf work row).
// The C4 group is system-wide (one per system + side + faction), so the primary may be on another grid: a hull takes it only
// when it is on the hull's own grid (LU Fights b20: the primary must never pull a wing off its fight).
const focusAdmission = new WeakMap();
const FOCUS_ADMISSION_TTL_MS = 1_000;
const FOCUS_SAME_GRID_METERS = 250_000;
function onSameGrid(hull, candidate) {
  if (hull.bubbleID && candidate.bubbleID) return hull.bubbleID === candidate.bubbleID;
  return getSurfaceDistance(hull, candidate) <= FOCUS_SAME_GRID_METERS;
}
const focusAdmissionStats = { reads: 0 };
function focusAdmits(hull, candidate, nowMs) {
  const id = toPositiveInt(candidate && candidate.itemID, 0);
  const cached = focusAdmission.get(hull);
  if (cached && cached.primaryID === id && nowMs - cached.atMs < FOCUS_ADMISSION_TTL_MS && nowMs >= cached.atMs) return cached.ok;
  focusAdmissionStats.reads += 1;
  const ok = Boolean(candidate) && onSameGrid(hull, candidate) && isValidCombatTarget(hull, candidate);
  focusAdmission.set(hull, { primaryID: id, atMs: nowMs, ok });
  return ok;
}

function isBeyondLeash(entity, controller, behaviorProfile) {
  const leashRangeMeters = Math.max(
    0,
    toFiniteNumber(behaviorProfile.leashRangeMeters, 0),
  );
  if (leashRangeMeters <= 0) {
    return false;
  }

  // A living hull under an explicit order (a called guard, a chase that may warp) is exempt: the order, not the spawn
  // point, says where it should be. Ordinary combat keeps the spawn leash.
  if (entity.livingUniverseFlightID && controller && controller.manualOrder) return false;

  if (controller && controller.homePosition) {
    return distance(entity.position, controller.homePosition) > leashRangeMeters;
  }

  return false;
}

// Lock and weapon permission are lane gates on the order's row now; these two
// remain as the names the older call sites and tests use.
function shouldMaintainLock(manualOrder) {
  return npcOrders.resolveOrderIntent(manualOrder).lanes.lock;
}

function shouldAllowWeapons(manualOrder, behaviorProfile) {
  return npcOrders.resolveOrderIntent(manualOrder, behaviorProfile).lanes.weapons;
}

// resolveStableCombatThinkNotBeforeMs / isNpcEntityMissileLaunchDue (261115.2)
// live in npcCombatExecution.js with the rest of LU's combat think.

function scheduleNextThink(controller, behaviorProfile, now, forcedAtMs = null, options = {}) {
  const defaultNextThinkAtMs =
    now + Math.max(50, toFiniteNumber(behaviorProfile.thinkIntervalMs, 250));
  const normalizedForcedAtMs = toFiniteNumber(forcedAtMs, 0);
  const notBeforeMs = toFiniteNumber(options && options.notBeforeMs, 0);
  if (normalizedForcedAtMs > now) {
    controller.nextThinkAtMs = Math.min(defaultNextThinkAtMs, normalizedForcedAtMs);
    return;
  }
  controller.nextThinkAtMs =
    notBeforeMs > now
      ? Math.max(defaultNextThinkAtMs, notBeforeMs)
      : defaultNextThinkAtMs;
}

// The engage decision was previously invisible: `[NpcController]` is only
// emitted on the FIRST combat tick, so an NPC that never acquires a target
// produces no log line at all and "spawned and idled" is indistinguishable from
// "never spawned". Emit one line the first time a controller resolves no
// target, carrying the numbers needed to tell an out-of-range spawn apart from
// a rejected candidate. Once per controller lifetime, so the unbounded scan
// below is not a per-tick cost.
function logNpcIdleAcquisitionDiagnostics(
  scene,
  entity,
  controller,
  behaviorProfile,
  nowMs = 0,
) {
  // Once per controller LIFETIME hid the case that matters: a rat that spawns
  // before the player arrives logs "no_candidate" at spawn and then never
  // reports again, so a later idle is invisible. Re-state the reason on a
  // throttle instead — but only while verbose debug is on, because a populated
  // system full of out-of-range rats would otherwise repeat this forever at
  // info level. The first line per controller stays unconditional.
  const alreadyLogged = controller._npcIdleAcquisitionLogged === true;
  const resolvedNowMs = toFiniteNumber(nowMs, 0);
  const lastLoggedAtMs = toFiniteNumber(controller._npcIdleAcquisitionLoggedAtMs, 0);
  if (alreadyLogged) {
    if (!isNpcCombatDebugEnabled()) {
      return;
    }
    if (
      resolvedNowMs <= 0 ||
      lastLoggedAtMs <= 0 ||
      resolvedNowMs - lastLoggedAtMs < NPC_IDLE_DIAGNOSTIC_THROTTLE_MS
    ) {
      return;
    }
  }
  controller._npcIdleAcquisitionLogged = true;
  controller._npcIdleAcquisitionLoggedAtMs = resolvedNowMs;

  const usesProximityAggro = behaviorProfile.autoAggro === false;
  const allowedTargetClasses = usesProximityAggro
    ? resolveProximityAggroTargetClasses(behaviorProfile)
    : resolveAutoAggroTargetClasses(behaviorProfile);
  // Mirror the acquisition floor resolveBehaviorTarget applies, or the reported
  // range will not match the radius the decision actually used.
  const aggressionRangeMeters = usesProximityAggro
    ? Math.max(0, toFiniteNumber(behaviorProfile.proximityAggroRangeMeters, 0))
    : resolveNpcAcquisitionRangeMeters(
      behaviorProfile,
      behaviorProfile.aggressionRangeMeters,
    );
  // The pod rule the decision itself uses (resolveBehaviorTarget): an Abyssal
  // NPC shoots capsules whatever its profile says. And the order it holds, which
  // resolveDesiredTarget follows before any of this, with the order's own pod
  // rule.
  const allowPodKill = behaviorProfile.allowPodKill === true ||
    toPositiveInt(entity && entity.evejsAbyssalInstanceID, 0) > 0;
  const manualOrder = controller && controller.manualOrder;
  const orderText = manualOrder
    ? ` manualOrder=${String(manualOrder.type || "none")}:${toPositiveInt(manualOrder.targetID, 0)}` +
      `:allowPodKill=${manualOrder.allowPodKill === true}`
    : " manualOrder=none";
  // maxRangeMeters=0 means "unbounded" in findNearestCombatTarget, so this
  // reports the candidate the NPC *would* have taken if range allowed it.
  const nearest = findNearestCombatTarget(scene, entity, 0, {
    allowPodKill,
    allowedTargetClasses,
    ignoreDronesBelowSignatureRadius: behaviorProfile.ignoreDronesBelowSignatureRadius,
  });
  const nearestDistanceMeters = nearest
    ? Math.round(getSurfaceDistance(entity, nearest))
    : -1;

  let reason = "no_candidate";
  if (allowedTargetClasses.length === 0) {
    reason = "no_target_classes";
  } else if (nearest) {
    reason =
      aggressionRangeMeters > 0 && nearestDistanceMeters > aggressionRangeMeters
        ? "out_of_aggro_range"
        : "candidate_rejected";
  }

  // "no_candidate" conflated two very different states: nothing to shoot on the
  // grid, versus a ship sitting right there that every gate refused. Name the
  // gate. Only runs on the idle path, which is already throttled.
  let rejection = "";
  if (!nearest) {
    let closest = null;
    let closestDistance = Number.POSITIVE_INFINITY;
    let shipLikeCount = 0;
    for (const candidate of scene.dynamicEntities.values()) {
      if (
        !candidate ||
        candidate === entity ||
        (candidate.kind !== "ship" && candidate.kind !== "drone")
      ) {
        continue;
      }
      shipLikeCount += 1;
      const candidateDistance = getSurfaceDistance(entity, candidate);
      if (candidateDistance < closestDistance) {
        closestDistance = candidateDistance;
        closest = candidate;
      }
    }
    if (!closest) {
      rejection =
        ` sceneEntities=${scene.dynamicEntities.size} shipLike=0` +
        ` gate=nothing_on_grid sceneKey=${String(scene.sceneKey || "")}`;
    } else {
      const closestClass = String(resolveCombatActorClass(closest) || "none");
      const gates = [
        ["classNotAllowed", !allowedTargetClasses.includes(closestClass)],
        ["visibilityScope", !isTargetWithinEntityVisibilityScope(entity, closest)],
        ["bubbleMismatch", Boolean(
          entity.bubbleID && closest.bubbleID && entity.bubbleID !== closest.bubbleID,
        )],
        ["targetWarping", isEntityInActiveWarp(closest)],
        ["targetCloaked", isEntityCloakedForCombatTargeting(closest)],
        ["friendly", isFriendlyCombatTarget(entity, closest)],
        ["invulnerable", isIgnoredInvulnerablePlayer(closest)],
        ["capsuleNoPodKill", Boolean(isCapsuleEntity(closest) && !allowPodKill)],
      ]
        .filter(([, tripped]) => tripped === true)
        .map(([name]) => name);
      rejection =
        ` sceneEntities=${scene.dynamicEntities.size} shipLike=${shipLikeCount}` +
        ` closest=${toPositiveInt(closest.itemID, 0)}` +
        ` closestClass=${closestClass}` +
        ` closestDistanceMeters=${Math.round(closestDistance)}` +
        ` closestHasSession=${Boolean(closest.session)}` +
        ` gate=${gates.length > 0 ? gates.join("+") : "none_identified"}` +
        ` sceneKey=${String(scene.sceneKey || "")}`;
    }
  }

  log.info(
    `[NpcEngage] npc=${toPositiveInt(controller.entityID, 0)} decision=idle ` +
      `profile=${String(behaviorProfile.behaviorProfileID || "none")} ` +
      `autoAggro=${behaviorProfile.autoAggro !== false} ` +
      `aggressionRangeMeters=${aggressionRangeMeters} ` +
      `nearestCandidate=${nearest ? toPositiveInt(nearest.itemID, 0) : 0} ` +
      `nearestDistanceMeters=${nearestDistanceMeters} ` +
      `reason=${reason}${rejection}${orderText}`,
  );
}

// Pilot brain (_secondary/pilotBrain): governed hulls of an opted-in operator kind run their
// fitted tank, capacitor booster and propulsion, and may warp off before dying. Every other NPC
// takes none of these paths. A hull with nothing to run and no allowEscape flag costs one lookup.
let pilotBrainBinding;
function getPilotBrain() {
  if (pilotBrainBinding === undefined) {
    try {
      pilotBrainBinding = require(path.join(__dirname, "../../_secondary/pilotBrain/engineBinding"));
    } catch (error) {
      pilotBrainBinding = null;
      log.warn(`[PilotBrain] unavailable: ${error && error.message}`);
    }
  }
  return pilotBrainBinding;
}

function pilotBrainOwnsPropulsion(entity) {
  const brain = getPilotBrain();
  try {
    return Boolean(brain && brain.ownsPropulsion(entity));
  } catch (_) {
    return false;
  }
}

// One controller think of one hull: the brain scans the hull's fit at most once between these
// two. Both are a field write; end runs in tickController's finally.
function pilotBrainBeginThink(entity) {
  const brain = pilotBrainBinding;
  if (!brain) {
    return;
  }
  try {
    brain.beginThink(entity);
  } catch (_) {}
}

function pilotBrainEndThink() {
  const brain = pilotBrainBinding;
  if (!brain) {
    return;
  }
  try {
    brain.endThink();
  } catch (_) {}
}

// A tick or stand-down that threw: counted, logged once per hull and error text.
function pilotBrainFailed(brain, entity, what, error) {
  try {
    if (brain.noteError(entity && entity.itemID, error)) {
      log.warn(`[PilotBrain] ${what} failed for ${entity && entity.itemID}: ${error && error.message} (logged once per hull and error)`);
    }
  } catch (_) {}
}

// A paused controller never ticks: stop what the brain started on its hull.
function pilotBrainStandDownPaused(controller) {
  const brain = pilotBrainBinding;
  if (!brain || !controller) {
    return;
  }
  try {
    brain.standDown(controller.entityID, "controller-paused");
  } catch (error) {
    pilotBrainFailed(brain, { itemID: controller.entityID }, "stand-down", error);
  }
}

function runPilotBrain(scene, controller, entity, now) {
  const brain = getPilotBrain();
  if (!brain) {
    return;
  }
  try {
    if (!brain.isPilotBrainHull(entity)) {
      // Left the brain's care (setting off, kind disabled): stop what it started.
      brain.standDown(entity && entity.itemID, "not-governed");
      return;
    }
    const behaviorProfile = resolveEffectiveBehaviorProfile(controller);
    const manualOrder = normalizeManualOrder(controller.manualOrder);
    const targetID = toPositiveInt(controller.currentTargetID, 0);
    const target = targetID > 0 ? scene.getEntityByID(targetID) || null : null;
    brain.tick(scene, entity, controller, now, {
      behaviorProfile,
      manualOrder,
      movementDirective: resolveMovementDirective(manualOrder, behaviorProfile),
      target,
      surfaceDistanceMeters: target ? getSurfaceDistance(entity, target) : null,
      inWarp: isEntityInActiveWarp(entity),
      pseudoSession: buildNpcPseudoSession(entity),
    });
  } catch (error) {
    pilotBrainFailed(brain, entity, "tick", error);
  }
}

// An escaping hull (the profile's allowEscape) is the brain's until its owner releases it: its
// stock think does not run, so no manual order, target or idle behaviour turns it back. Its
// weapons and locks drop; while it leaves, the ship is not stopped (a stop would cancel the
// align), at its safe spot it is held still. The brain run that follows keeps its tank on.
function pilotBrainEscapeThink(scene, controller, entity, now) {
  const brain = pilotBrainBinding;
  if (!brain || typeof brain.escapeHold !== "function") {
    return false;
  }
  try {
    // The profile is resolved only for a hull that is escaping.
    const hold = brain.escapeHold(entity, () => resolveEffectiveBehaviorProfile(controller));
    if (!hold) {
      return false;
    }
    clearNpcCombatState(scene, entity, controller, {
      deactivateWeapons: true,
      clearTargets: true,
      stopShip: hold === "safe",
    });
    scheduleNextThink(controller, resolveEffectiveBehaviorProfile(controller), now);
    return true;
  } catch (error) {
    pilotBrainFailed(brain, entity, "escape hold", error);
    return false;
  }
}

function tickController(scene, controller, now) {
  const entity = scene.getEntityByID(controller.entityID);
  if (entity?.capsuleerSafeReturnID) return;
  if (!entity || entity.kind !== "ship") {
    unregisterController(controller.entityID);
    return;
  }
  pilotBrainBeginThink(entity);
  let boundaryDirection = null;
  try {
    const escapeHeld = pilotBrainEscapeThink(scene, controller, entity, now);
    boundaryDirection = escapeHeld ? null : resolveAbyssalNpcBoundaryDirection(scene, entity, controller);
    if (!escapeHeld) {
      tickControllerBehavior(scene, controller, entity, now, Boolean(boundaryDirection));
    }
    runPilotBrain(scene, controller, entity, now);
  } finally {
    // Even when the stock think throws, the brain's per-think fit scan ends with it.
    pilotBrainEndThink();
  }
  // Completing an idle think is forward progress too. Combat timestamps only
  // advance after acquiring an eligible target and cannot prove scheduler health.
  controller.lastBehaviorTickAtMs = now;
  if (boundaryDirection) {
    // A queued change applies only at the next Destiny tick, and until then
    // the Ball's mode reads as it was. While any movement change waits, the
    // steering order goes out again, so it is the last order and wins, as the
    // NPC's other movement syncs do.
    if (
      hasPendingNpcMovement(scene, entity) ||
      entity.mode !== "GOTO" || toFiniteNumber(entity.speedFraction, 0) <= 0 ||
      isDirectionChangeSignificant(controller.lastAbyssalBoundaryDirection, boundaryDirection)
    ) {
      scene.gotoDirection(buildNpcPseudoSession(entity), boundaryDirection, {
        queueHistorySafeContract: true,
        suppressFreshAcquireReplay: true,
      });
      controller.lastAbyssalBoundaryDirection = boundaryDirection;
    }
  } else {
    controller.lastAbyssalBoundaryDirection = null;
  }
}

// The manual order "warpOff": leave the grid by warp, one grid bubble box away from
// order.awayFromPosition (or straight ahead), and be removed once landed (a career friend who
// says he is leaving). An ordinary warp order, as a pilot's: the ship turns and speeds up to
// align, then enters warp (an entity warp-in would skip that and jump at once). It applies at
// the next Destiny tick; one refused when it applied leaves the NPC as it was, to try again.
// Returns "ordered", "leaving", "removed" or "waiting".
function syncNpcWarpOff(scene, entity, controller, order) {
  const leaving = isEntityInActiveWarp(entity);
  if (controller.warpOffOrdered === true) {
    if (leaving) {
      controller.warpOffSeenLeaving = true;
      return "leaving";
    }
    // Alignment can still be canceled by tackle. Only an actual flight proves
    // that a later STOP is a landing rather than an interrupted departure.
    if (String(entity.mode || "").toUpperCase() === "WARP") return "waiting";
    if (controller.warpOffSeenLeaving === true) {
      getNativeNpcService().destroyNativeNpcController(controller, { scene });
      return "removed";
    }
    if (hasPendingNpcMovement(scene, entity)) return "waiting";
    controller.warpOffOrdered = false;
  }
  if (typeof scene.warpDynamicEntityToPoint !== "function") return "waiting";
  const from = order && order.awayFromPosition;
  const away = normalizeVector(from ? subtractVectors(entity.position, from) : entity.direction || { x: 1, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 });
  const warp = scene.warpDynamicEntityToPoint(entity, {
    x: entity.position.x + away.x * GRID_BUBBLE_BOX_METERS,
    y: entity.position.y + away.y * GRID_BUBBLE_BOX_METERS,
    z: entity.position.z + away.z * GRID_BUBBLE_BOX_METERS,
  });
  if (!warp || !warp.success) return "waiting";
  controller.warpOffOrdered = true;
  return "ordered";
}

// The manual order "align": turn toward order.direction and speed up along it, as a pilot
// aligning for a warp (the AIR rescue fleet while the pilot aligns for its fleet warp). A warp
// in flight or queued is left alone, and once the NPC has been in warp and is out of it again
// the order ends. Returns "ordered", "aligning", "warping" or "ended".
function syncNpcAlign(scene, entity, controller, order) {
  if (String(entity.mode || "").toUpperCase() === "WARP") {
    controller.alignSawWarp = true;
    return "warping";
  }
  if (typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity)) {
    return "warping";
  }
  if (controller.alignSawWarp === true) {
    controller.manualOrder = null;
    delete controller.alignSawWarp;
    delete controller.lastAlignDirection;
    return "ended";
  }
  const direction = normalizeVector(order && order.direction, entity.direction || { x: 1, y: 0, z: 0 });
  if (
    entity.mode === "GOTO" &&
    !hasPendingNpcMovement(scene, entity) &&
    !isDirectionChangeSignificant(controller.lastAlignDirection || null, direction)
  ) {
    return "aligning";
  }
  scene.gotoDirection(buildNpcPseudoSession(entity), direction, {
    queueHistorySafeContract: true,
    suppressFreshAcquireReplay: true,
  });
  controller.lastAlignDirection = direction;
  return "ordered";
}

function tickControllerBehavior(scene, controller, entity, now, avoidingBoundary = false) {
  const behaviorProfile = resolveEffectiveBehaviorProfile(controller);
  if (pirateHuntOrders.get(entity, now)?.mode === "committed") {
    // A hunt travels away from its spawn anchor. The coordinator owns its
    // pursuit budget and return journey; a spawn leash must not cancel combat
    // after the fleet arrives beside its prey.
    behaviorProfile.leashRangeMeters = 0;
    behaviorProfile.returnToHomeWhenIdle = false;
  }
  const manualOrder = normalizeManualOrder(controller.manualOrder);
  if (!manualOrder && controller.manualOrder) {
    controller.manualOrder = null;
  }
  // One resolution per think. Everything below reads this; nothing re-reads the
  // raw order.
  const intent = npcOrders.resolveOrderIntent(manualOrder, behaviorProfile);

  // A scripted NPC (the AIR tutorial's scene ships) is moved, targeted and fitted by its scene
  // alone, order by order as on TQ: its brain leaves it as it is.
  if (manualOrder && manualOrder.type === "scripted") {
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }

  if (intent.earlyExit === "stop") {
    clearNpcCombatState(scene, entity, controller, {
      deactivateWeapons: true,
      clearTargets: true,
      stopShip: !avoidingBoundary,
    });
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }

  if (intent.earlyExit === "warpOff") {
    clearNpcCombatState(scene, entity, controller, { deactivateWeapons: true, clearTargets: true, stopShip: false });
    if (syncNpcWarpOff(scene, entity, controller, manualOrder) !== "removed") {
      scheduleNextThink(controller, behaviorProfile, now);
    }
    return;
  }

  if (intent.earlyExit === "align") {
    clearNpcCombatState(scene, entity, controller, { deactivateWeapons: true, clearTargets: true, stopShip: false });
    // Once ended, the next think is the NPC's own behaviour again.
    syncNpcAlign(scene, entity, controller, manualOrder);
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }

  if (intent.earlyExit === "returnHome") {
    clearNpcCombatState(scene, entity, controller, {
      deactivateWeapons: true,
      clearTargets: true,
      stopShip: false,
    });
    if (!avoidingBoundary) {
      syncNpcReturnHome(scene, entity, controller, behaviorProfile, now);
    }
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }

  // Before target resolution and before the leash: a hull under a warp-follow
  // order belongs with whoever hired it, not back at the position it spawned
  // on -- and the employer it is chasing is usually in warp, which every
  // target-resolution path rejects.
  const manualFollowWarp = tryManualFollowWarp(
    scene,
    entity,
    controller,
    manualOrder,
    now,
  );
  if (manualFollowWarp && manualFollowWarp.handled === true) {
    controller.nextThinkAtMs = Math.max(
      now + 50,
      toFiniteNumber(manualFollowWarp.nextThinkAtMs, now + 1_000),
    );
    controller.returningHome = false;
    return;
  }

  // One think measured at ~67 ms against the ~50 µs docs/FLEET-SCALE.md
  // predicted, and the 3-controller/2 ms budget cannot interrupt one in
  // progress. These three phases split the think so the cost has a name.
  if (npcEngagementPolicy.resolvePosture(entity)) {
    hunterIntel.register(scene, entity, controller, now);
    if ((npcEngagementPolicy.huntsFleeingTargets(npcEngagementPolicy.resolvePosture(entity)) || runsHomeSensorPass(entity, controller)) &&
      npcEngagementPolicy.isHuntingGround(npcEngagementPolicy.resolveEntitySystemID(entity, controller))) {
      const previousSensorPass = homeReportSensorPass;
      homeReportSensorPass = scene.sessions instanceof Map && scene.sessions.size > 0;
      try { hunterIntel.update(scene, entity, controller, now); }
      finally { homeReportSensorPass = previousSensorPass; }
    }
  }
  // Rift conservators must fly into their 5 km transfer range. Treating them
  // like offensive ships made them chase pilots while their arrays drained.
  if (entity.homefrontRole === "batterySupport" && !manualOrder) {
    const module = getNpcAssistanceModules(entity).find(
      (entry) => entry.definition.family === "remoteCapacitor",
    );
    const array =
      module &&
      findNearestNpcAssistanceTarget(
        scene,
        entity,
        controller,
        "remoteCapacitor",
      );
    if (array) {
      const range = estimateNpcAssistanceEffectiveRange(
        entity,
        module.moduleItem,
      );
      if (!avoidingBoundary) {
        syncNpcMovement(scene, entity, array, {
          movementMode: "follow",
          followRangeMeters: Math.max(0, range * 0.8),
        });
      }
      syncNpcAssistanceModules(scene, entity, controller);
      controller.returningHome = false;
      scheduleNextThink(controller, behaviorProfile, now);
      return;
    }
  }

  // Target resolution moved above the hunt-order gate so the gate can tell a
  // gang declining a hunt from a gang walking out of a fight. It is the same
  // work in the same think for every other hull; only a living pirate used to
  // skip it, and skipping it was the defect.
  const __thinkTargetStart = tickProfiler.now();
  let desiredTarget = resolveDesiredTarget(
    scene,
    controller,
    entity,
    behaviorProfile,
    intent,
  );
  // C4: every fighter of a group flies against the group's ONE primary (first hostile that tackles / kills a friend, else the
  // strongest). Only a hull that is fighting (not fleeing / leaving) takes part; an ordered target stays the
  // order's; a called wing (manual order) with nothing in acquisition range still gets the primary, so a call target on the
  // grid is never left idle as out_of_aggro_range (owner report #4).
  // b20 fight-wing-range (owner Z30S-A): with no order resolveOrderIntent answers kind null + targetRule "none", so this gate
  // skipped EVERY unordered LU fighter (patrol / police wings fighting on their own): no group primary, no engage-> line. The
  // none/assist rules mean "no C4" only for a real order (goto / stop / returnHome, repair). eligible() keeps it to LU fighters.
  const c4Fighter = npcFightFlying.eligible(entity, Boolean(pirateHuntOrders.get(entity, now)));
  const c4GateSkip = !c4Fighter ? null
    : entity.combatEscape === true ? "combatEscape"
      : intent.kind && intent.targetRule === "none" ? "targetRule:none"
        : intent.kind && intent.targetRule === "assist" ? "targetRule:assist"
          : behaviorProfile.movementMode === "flee" ? "flee" : null;
  if (
    c4Fighter && !c4GateSkip &&
    (desiredTarget || controller.manualOrder)
  ) {
    desiredTarget = npcFightFlying.focus(scene, entity, desiredTarget, {
      ordered: intent.targetID > 0 && Boolean(desiredTarget),
      called: Boolean(controller.manualOrder),   // #398: a called wing never gets c1Fight (armForFight skips manual orders)
      validTarget: (hull, candidate) => focusAdmits(hull, candidate, now),
    }) || desiredTarget;
  }
  // C3 (combat-w4): a camp's reserve tackler holds back completely while the camp holds: no target, no point, no guns.
  if (desiredTarget && npcFightFlying.isReserve(entity)) desiredTarget = null;
  // Owner F1 R4 (SPEC-wing-cohesion-F1): a Living Universe fighter its flight's escape plan is taking out of a lost fight
  // (combatEscape, the C1 leave verdict) locks nothing: a leaving wing does not shoot, and a lock is the first half of a shot.
  const leaveThreat = desiredTarget;
  if (desiredTarget && escapeDropsTarget(entity, now)) desiredTarget = null;
  if (entity.c1Fight === true) noteFightThinkDiag(scene, entity, controller, behaviorProfile, desiredTarget, c4GateSkip, now);
  else fightDiagLogged.delete(entity);   // the fight episode ended (C1 flag down): the next one may say why again
  tickProfiler.add("npc.think.target", __thinkTargetStart);
  if (handlePirateHuntOrder(scene, entity, controller, now, desiredTarget)) {
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }
  // SPEC-journey-leave-holds-fire: a journey hull that left a lost fight flies out with its wing, guns and locks off.
  if (flyC1JourneyLeave(scene, entity, controller, behaviorProfile, leaveThreat, now)) return;
  if (!desiredTarget) {
    logNpcIdleAcquisitionDiagnostics(scene, entity, controller, behaviorProfile, now);
    syncNpcChaseVelocity(scene, entity, controller, behaviorProfile, null);
    if (intent.standaloneMovement && npcOrders.namesLiveSubject(intent)) {
      const handledStandalone = syncStandaloneOrderMovement(
        scene,
        entity,
        controller,
        intent,
        behaviorProfile,
      );
      if (handledStandalone) {
        controller.returningHome = false;
        scheduleNextThink(controller, behaviorProfile, now);
        return;
      }
    }
    // C4: a logistics hull stays at 0.7 x its rep reach from the friend being shot (the assistance lane below reps it).
    // b21 item 1: a damaged wing-mate is the logistics hull's anchor with or without a hostile (the shared plan below), and it
    // stays so through the idle returns after this block, even before the first rep lands. The last-shot friend is the fallback.
    const patientPlan = !avoidingBoundary && !c4GateSkip
      ? resolveLogisticsMovementPlan(scene, entity, controller, intent)
      : null;
    const logisticsPlan = !avoidingBoundary && !(patientPlan && patientPlan.kind === "patient")
      ? npcFightFlying.logisticsPlan(scene, entity)
      : null;
    if (patientPlan && patientPlan.kind === "patient") {
      syncNpcMovement(scene, entity, patientPlan.subject, patientPlan.directive);
    } else if (logisticsPlan) {
      syncNpcMovement(scene, entity, logisticsPlan.friend, {
        movementMode: "follow", followRangeMeters: logisticsPlan.followRangeMeters,
      });
    }
    const maintainedAssistance = npcCombatExecution.assistWithoutTarget(scene, entity, controller, intent);
    if (maintainedAssistance || (patientPlan && patientPlan.kind === "patient")) {
      controller.returningHome = false;
      scheduleNextThink(controller, behaviorProfile, now);
      return;
    }
    const drifterTravel = !avoidingBoundary && tryDrifterPursuitOrRegroup(
      scene,
      entity,
      controller,
      behaviorProfile,
      now,
    );
    if (drifterTravel && drifterTravel.handled === true) {
      const nextThinkAtMs = toFiniteNumber(
        drifterTravel.nextThinkAtMs,
        toFiniteNumber(controller.nextThinkAtMs, now + 1_000),
      );
      controller.nextThinkAtMs = Math.max(now + 50, nextThinkAtMs);
      controller.returningHome = false;
      return;
    }
    // Nothing on this grid, but a mark warped off it a moment ago. Before the
    // teardown below sends this hull home, give it the chance to follow.
    const pursuitTravel = tryNpcPredatorPursuit(scene, entity, controller, now);
    if (pursuitTravel && pursuitTravel.handled === true) {
      const nextThinkAtMs = toFiniteNumber(
        pursuitTravel.nextThinkAtMs,
        toFiniteNumber(controller.nextThinkAtMs, now + 1_000),
      );
      controller.nextThinkAtMs = Math.max(now + 50, nextThinkAtMs);
      controller.returningHome = false;
      return;
    }
    // Out of a fight, so the align clock starts again from scratch next time.
    clearNpcFleeState(controller);
    // "Its order put it here, so leave it here" -- the kind's own `holdsPosition`
    // answers it, instead of a list of three type names that a fourth kind would
    // have had to be added to.
    const targetOnlyManualOrder = Boolean(
      intent.holdsPosition && npcOrders.namesLiveSubject(intent),
    );
    // When the idle path is about to orbit an anchor and the profile wants
    // chase propulsion, the prop mod is not torn down here: cycling it off and
    // straight back on every think is FX spam and a reset burn. It is
    // syncNpcIdleAnchorOrbit's to manage against the anchor distance.
    const idleAnchorChasePropulsion =
      behaviorProfile.idleAnchorOrbit === true &&
      behaviorProfile.useChasePropulsion === true &&
      !targetOnlyManualOrder;
    clearNpcCombatState(scene, entity, controller, {
      deactivateWeapons: true,
      clearTargets: true,
      stopShip: targetOnlyManualOrder && !avoidingBoundary,
      deactivatePropulsion: !idleAnchorChasePropulsion,
    });
    if (!targetOnlyManualOrder && !avoidingBoundary) {
      const idleAnchorWarp = tryNpcIdleAnchorWarp(
        scene,
        entity,
        controller,
        behaviorProfile,
        now,
      );
      if (idleAnchorWarp && idleAnchorWarp.handled === true) {
        const nextThinkAtMs = toFiniteNumber(
          idleAnchorWarp.nextThinkAtMs,
          toFiniteNumber(controller.nextThinkAtMs, now + 1_000),
        );
        controller.nextThinkAtMs = Math.max(now + 50, nextThinkAtMs);
        controller.returningHome = false;
        return;
      }
      const handledIdleAnchorOrbit = syncNpcIdleAnchorOrbit(
        scene,
        entity,
        controller,
        behaviorProfile,
      );
      // The anchor is gone, so nobody manages the prop mod that was spared
      // from the teardown above.
      if (!handledIdleAnchorOrbit && idleAnchorChasePropulsion) {
        deactivateNpcPropulsion(scene, entity);
      }
      const handledIdleApproach = !handledIdleAnchorOrbit && syncNpcIdleApproachPlayer(
        scene,
        entity,
        controller,
        behaviorProfile,
        now,
      );
      if (!handledIdleAnchorOrbit && !handledIdleApproach) {
        const handledCapitalReturnHome =
          entity && entity.capitalNpc === true
            ? syncCapitalNpcReturnHome(
                scene,
                entity,
                controller,
                behaviorProfile,
                { nowMs: now },
              )
            : false;
        if (!handledCapitalReturnHome) {
          syncNpcReturnHome(scene, entity, controller, behaviorProfile, now);
        }
      }
    }
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }

  controller.lastCombatTickAtMs = now;
  if (toFiniteNumber(controller.firstCombatTickAtMs, 0) <= 0) {
    controller.firstCombatTickAtMs = now;
    log.info(
      `[NpcController] npc=${toPositiveInt(controller.entityID, 0)} state=active ` +
        `activatedAtMs=${toFiniteNumber(controller.activatedAtMs, 0)} ` +
        `firstTickAtMs=${now} ` +
        `firstTickDelayMs=${Math.max(0, now - toFiniteNumber(controller.activatedAtMs, now))}`,
    );
  }

  if (isBeyondLeash(entity, controller, behaviorProfile)) {
    syncNpcChaseVelocity(scene, entity, controller, behaviorProfile, null);
    clearNpcCombatState(scene, entity, controller, {
      deactivateWeapons: true,
      clearTargets: true,
      stopShip: false,
    });
    const handledCapitalReturnHome =
      !avoidingBoundary && entity && entity.capitalNpc === true
        ? syncCapitalNpcReturnHome(
            scene,
            entity,
            controller,
            behaviorProfile,
            { nowMs: now },
          )
        : false;
    if (!handledCapitalReturnHome && !avoidingBoundary) {
      syncNpcReturnHome(scene, entity, controller, behaviorProfile, now);
    }
    scheduleNextThink(controller, behaviorProfile, now);
    return;
  }

  const __thinkMovementStart = tickProfiler.now();
  const baseMovementDirective = resolveMovementDirective(manualOrder, behaviorProfile);
  const movementDirective =
    entity && entity.capitalNpc === true && desiredTarget
      ? resolveCapitalMovementDirective(
          entity,
          behaviorProfile,
          desiredTarget,
          baseMovementDirective,
        )
      : baseMovementDirective;
  // Movement and propulsion answer to the anchor when the order names one;
  // everything below this line -- locking, weapons, hostile modules -- stays on
  // the target.
  const movementAnchorEntity = resolveMovementAnchorEntity(scene, entity, manualOrder);
  // b21 item 1: a logistics hull's movement answers to its patient / wing, not to the hostile (see
  // resolveLogisticsMovementPlan). An order's anchor, a capital, the C1 escape and a flee profile keep their own movement.
  const logiPlan = !movementAnchorEntity && !c4GateSkip && !avoidingBoundary && entity.capitalNpc !== true &&
    !isFleeingMovementDirective(movementDirective)
    ? resolveLogisticsMovementPlan(scene, entity, controller, intent)
    : null;
  const movementSubject = movementAnchorEntity || (logiPlan && logiPlan.subject) || desiredTarget;
  let subjectMovementDirective = movementAnchorEntity
    ? resolveMovementAnchorDirective(manualOrder, movementDirective)
    : logiPlan ? logiPlan.directive : movementDirective;
  // WHAT THE FIT SAYS, UNDER WHAT THE ORDER SAYS.
  //
  // Only applied where nobody more specific has already decided: an anchored
  // order is flying against a friendly rather than a target, a capital has its
  // own weapon-derived range from `resolveCapitalMovementDirective`, and a
  // manual order naming a distance is a player's instruction. Everything else
  // used to take an authored constant with no relation to the guns on the hull.
  const orderNamesRange = toFiniteNumber(manualOrder && manualOrder.orbitDistanceMeters, 0) > 0;
  if (!movementAnchorEntity && !logiPlan && entity.capitalNpc !== true) {
    subjectMovementDirective = npcEngagementRange.applyEngagementRange(
      entity,
      subjectMovementDirective,
      { explicitRange: orderNamesRange, fightPlan: npcFightFlying.movementPlan(entity) },
    );
  }
  // THE WING'S TACKLER ORBITS ON ITS POINT, NOT ON ITS GUNS.
  //
  // Owner, 28 Oct 2026: one hull per guard, escort and raider wing (and a hunt's
  // tackler) closes to about 0.7 of its shortest tackle reach and orbits there.
  // Same exclusions as the fit range above; 0 means "fly as an ordinary hull".
  const tacklerOrbitMeters =
    !movementAnchorEntity && !logiPlan && entity.capitalNpc !== true && !orderNamesRange
      ? resolveTacklerOrbitMeters(entity, manualOrder, desiredTarget, subjectMovementDirective, now)
      : 0;
  npcTackle.setActiveTackler(entity, tacklerOrbitMeters > 0);
  if (tacklerOrbitMeters > 0) {
    // C4: the group's damage hulls open fire once this point is on their primary.
    npcFightFlying.noteTacklerPoint(scene, entity, desiredTarget, (e, id) => getNpcCombatPort(scene).effect(e, id));
  }
  if (tacklerOrbitMeters > 0) {
    subjectMovementDirective = {
      ...subjectMovementDirective,
      movementMode: "orbit",
      orbitDistanceMeters: tacklerOrbitMeters,
    };
  }
  const capitalEngagement =
    entity && entity.capitalNpc === true && desiredTarget && desiredTarget.kind === "ship"
      ? resolveCapitalEngagementPolicy(
          entity,
          controller,
          behaviorProfile,
          desiredTarget,
          {
            nowMs: now,
            getSurfaceDistance,
          },
        )
      : null;
  let nextThinkOverrideMs = null;
  if (capitalEngagement && capitalEngagement.nextThinkOverrideMs) {
    nextThinkOverrideMs = toFiniteNumber(capitalEngagement.nextThinkOverrideMs, null);
  }

  const desiredTargetID = toPositiveInt(desiredTarget.itemID, 0);
  const combatMaintenanceTargetChanged =
    npcCombatExecution.prepareTarget(controller, desiredTargetID);
  controller.currentTargetID = desiredTargetID;
  controller.returningHome = false;
  publishDrifterPursuitLocation(
    scene,
    entity,
    controller,
    desiredTarget,
    now,
  );
  // Where the mark is, published to the gang while we can still see it. Acted on
  // in the branch above, once it is gone.
  publishNpcPursuitSighting(scene, entity, controller, desiredTarget, now);
  // Running, not fighting. Everything below this block still runs -- a fleeing
  // hull keeps its guns and its EWAR on whatever is chasing it, because "defend
  // yourself while trying to leave" is one behaviour and not two -- but the
  // movement it flies is away, and once it has held that line long enough to
  // align, it leaves.
  const fleeing = isFleeingMovementDirective(subjectMovementDirective);
  if (fleeing) {
    const fleeWarp = tryNpcFleeWarp(
      scene,
      entity,
      controller,
      movementSubject,
      now,
      "nbl-flee",
      resolveNpcAlignOutPoint(subjectMovementDirective),
    );
    if (fleeWarp && fleeWarp.handled === true) {
      controller.currentTargetID = desiredTargetID;
      controller.returningHome = false;
      controller.nextThinkAtMs = Math.max(
        now + 50,
        toFiniteNumber(fleeWarp.nextThinkAtMs, now + 1_000),
      );
      return;
    }
    // Not warping yet, but there is a moment it will be. Wake for it rather than
    // on the profile's own cadence, which for a hauler is measured in seconds.
    const fleeWakeAtMs = toFiniteNumber(fleeWarp && fleeWarp.nextThinkAtMs, 0);
    if (fleeWakeAtMs > 0) {
      nextThinkOverrideMs = nextThinkOverrideMs === null
        ? fleeWakeAtMs
        : Math.min(toFiniteNumber(nextThinkOverrideMs, fleeWakeAtMs), fleeWakeAtMs);
    }
  } else {
    clearNpcFleeState(controller);
  }
  syncNpcChaseVelocity(scene, entity, controller, behaviorProfile, desiredTarget);
  const handledCapitalMovement =
    !avoidingBoundary && entity && entity.capitalNpc === true
      ? syncCapitalNpcMovement(
          scene,
          entity,
          controller,
          desiredTarget,
          movementDirective,
          { nowMs: now },
        )
      : false;
  if (!handledCapitalMovement && !avoidingBoundary) {
    syncNpcMovement(scene, entity, movementSubject, subjectMovementDirective);
  }
  if (flightFliesHull(scene, entity)) {
    // The escape lights and cuts its own drive (livingFlightEscape burnAway / livingGateTravel).
  } else if (
    subjectMovementDirective.movementMode === "hold" ||
    subjectMovementDirective.movementMode === "stop"
  ) {
    deactivateNpcPropulsion(scene, entity);
  } else if (logiPlan && logiPlan.kind !== "patient") {
    // Walking to the wing's centre: no drive is lit against the hostile's distance.
    deactivateNpcPropulsion(scene, entity);
  } else if (fleeing) {
    // The chase lane would read "target is close, cut the drive" and put the
    // afterburner out on exactly the hull that needs it most.
    syncNpcFleePropulsion(scene, entity);
  } else if (tacklerOrbitMeters > 0) {
    syncNpcTacklerPropulsion(scene, entity, movementSubject, behaviorProfile, tacklerOrbitMeters);
  } else {
    const tackle = pirateHuntOrders.get(entity, now)?.role === "tackle";
    // C4: a living fighter in a group burns to its band and cuts the MWD inside it (useFightPropulsion).
    const fightBandMeters = !tackle && npcFightFlying.eligible(entity) && npcFightFlying.roleOf(entity)
      ? Math.max(
        toFiniteNumber(subjectMovementDirective.followRangeMeters, 0),
        toFiniteNumber(subjectMovementDirective.orbitDistanceMeters, 0),
      )
      : 0;
    syncNpcPropulsion(scene, entity, movementSubject, tackle ? { ...behaviorProfile,
      useChasePropulsion: true, chasePropulsionActivateDistanceMeters: 500,
      chasePropulsionDeactivateDistanceMeters: 500 } : fightBandMeters > 0 ? { ...behaviorProfile,
      useFightPropulsion: true, fightBandMeters, fightNowMs: now } : behaviorProfile);
  }

  tickProfiler.add("npc.think.movement", __thinkMovementStart);

  // npc.think.combat is ~99% of an NPC think and the think is ~48 ms of a 185 ms
  // tick, so it gets split three ways rather than two. The halves are not
  // symmetric: the module/dogma work below is already rate-limited by
  // isNpcMaintenanceDue and skips most thinks, while the lock work runs on every
  // one — and syncDrifterCombatSystems runs on every one too, ungated, which is
  // why it is its own row instead of being lumped in with the modules.
  const __thinkCombatStart = tickProfiler.now();
  const __thinkDrifterStart = tickProfiler.now();
  const drifterEngagement =
    entity && entity.nativeNpc === true
      ? syncDrifterCombatSystems(
          scene,
          entity,
          controller,
          behaviorProfile,
          desiredTarget,
          { nowMs: now },
        )
      : {
          forceMaintainLock: false,
          suppressWeapons: false,
          suppressHostiles: false,
          nextThinkOverrideMs: null,
          preservedModuleIDs: [],
        };
  if (
    drifterEngagement &&
    drifterEngagement.nextThinkOverrideMs !== null &&
    drifterEngagement.nextThinkOverrideMs !== undefined
  ) {
    nextThinkOverrideMs =
      nextThinkOverrideMs === null
        ? toFiniteNumber(drifterEngagement.nextThinkOverrideMs, null)
        : Math.min(
            toFiniteNumber(nextThinkOverrideMs, null),
            toFiniteNumber(
              drifterEngagement.nextThinkOverrideMs,
              nextThinkOverrideMs,
            ),
          );
  }

  tickProfiler.add("npc.think.combat.drifter", __thinkDrifterStart);

  const combatExecution = npcCombatExecution.execute({
    scene, entity, controller, behaviorProfile, desiredTarget, intent,
    capitalEngagement, drifterEngagement, movementDirective, now,
    combatMaintenanceTargetChanged, nextThinkOverrideMs,
  });
  nextThinkOverrideMs = combatExecution.nextThinkOverrideMs;
  const stableCombatNotBeforeMs = combatExecution.stableCombatNotBeforeMs;
  scheduleNextThink(controller, behaviorProfile, now, nextThinkOverrideMs, {
    notBeforeMs: stableCombatNotBeforeMs,
  });
  tickProfiler.add("npc.think.combat", __thinkCombatStart);
}

// Due controllers only, most overdue first, under the normal or the combat
// limits (npcBehaviorScheduler.js).
function tickScene(scene, now) {
  if (!scene) {
    return;
  }

  const controllers = listControllersForScene(scene);
  if (controllers.length <= 0) {
    return;
  }

  const startedAtMs = performance.now();
  const selection = selectPrioritizedControllers({
    controllers,
    nowMs: now,
    engagedWithinMs: NPC_RETALIATION_MEMORY_MS,
    limits: NPC_BEHAVIOR_SCHEDULER_LIMITS,
    shouldSkip: shouldSkipControllerThink,
  });
  let processed = 0;
  for (const controller of selection.due) {
    if (
      processed > 0 &&
      (
        processed >= selection.maxControllersPerTick ||
        performance.now() - startedAtMs >= selection.tickBudgetMs
      )
    ) {
      break;
    }
    tickController(scene, controller, now);
    processed += 1;
  }
}

function shouldSkipControllerThink(controller) {
  if (String(controller && controller.runtimeKind || "").trim() === "nativeAmbient") {
    return true;
  }
  if (
    controller.controllerPaused === true ||
    controller.controllerLifecycleState === "materialized_paused"
  ) {
    // LU: a paused controller never ticks, so stop what the pilot brain started
    // on its hull (one map lookup when it started nothing).
    pilotBrainStandDownPaused(controller);
    return true;
  }
  return false;
}

function tickControllersByEntityID(scene, entityIDs, now) {
  if (!scene) {
    return;
  }

  const normalizedEntityIDs = [
    ...new Set(
      (Array.isArray(entityIDs) ? entityIDs : [entityIDs])
        .map((entityID) => toPositiveInt(entityID, 0))
        .filter((entityID) => entityID > 0),
    ),
  ];
  if (normalizedEntityIDs.length === 0) {
    return;
  }

  for (const entityID of normalizedEntityIDs) {
    const controller = getControllerByEntityID(entityID);
    if (!controller) {
      continue;
    }
    if (String(controller && controller.runtimeKind || "").trim() === "nativeAmbient") {
      continue;
    }
    if (toFiniteNumber(controller.nextThinkAtMs, 0) > now) {
      continue;
    }
    tickController(scene, controller, now);
  }
}

function issueManualOrder(entityID, order) {
  const controller = getControllerByEntityID(entityID);
  if (!controller) {
    return {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }

  const normalizedOrder = normalizeManualOrder(order);
  // An order naming a kind this engine has no row for is refused rather than
  // stored. It used to be kept -- type intact, matching no branch anywhere --
  // so a typo in a command handler read as a hull that had quietly ignored it.
  if (order && !normalizedOrder && !npcOrders.isResumeOrder(order.type)) {
    return {
      success: false,
      errorMsg: "NPC_ORDER_KIND_UNKNOWN",
    };
  }

  const orderID = randomUUID();
  if (normalizedOrder) normalizedOrder.orderID = orderID;
  controller.manualOrder = normalizedOrder;
  const intent = npcOrders.resolveOrderIntent(normalizedOrder);
  if (
    intent.targetID > 0 &&
    (intent.targetRule === "combat" || intent.targetRule === "movement")
  ) {
    if (String(controller.runtimeKind || "").trim() === "nativeAmbient") {
      controller.runtimeKind = "nativeCombat";
    }
    controller.currentTargetID = intent.targetID;
    controller.preferredTargetID = intent.targetID;
  } else if (intent.earlyExit) {
    controller.currentTargetID = 0;
  }
  controller.nextThinkAtMs = 0;
  return {
    success: true,
    orderID,
    data: controller,
  };
}

// The order channel's own way to say what `setBehaviorOverrides` cannot: an
// anchor and a cleared slate both have to survive a posture change, and the
// override object is replaced wholesale every time one is written.
//
// These exist so callers stop reaching through `getControllerByEntityID` and
// writing controller fields by hand -- the third order channel, and the one
// nothing could see. allianceFcFleet.js was the last user.
function setControllerAnchor(entityID, anchorEntityID) {
  const controller = getControllerByEntityID(entityID);
  if (!controller) {
    return {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }
  controller.anchorID = toPositiveInt(anchorEntityID, 0);
  return {
    success: true,
    data: controller,
  };
}

function clearManualOrder(entityID) {
  const controller = getControllerByEntityID(entityID);
  if (!controller) {
    return {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }
  controller.manualOrder = null;
  controller.preferredTargetID = 0;
  controller.currentTargetID = 0;
  // LU (261115.2): with the 3-4.25 s settled re-check a cease-fire (FC, player
  // corp squads) must take effect on the next think, not seconds later.
  wakeNpcController(controller);
  return {
    success: true,
    data: controller,
  };
}

function setBehaviorOverrides(entityID, overrides) {
  const controller = getControllerByEntityID(entityID);
  if (!controller) {
    return {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }

  controller.behaviorOverrides = normalizeBehaviorOverrides(overrides);
  controller.nextThinkAtMs = 0;
  return {
    success: true,
    data: controller,
  };
}

function noteIncomingAggression(entityID, attackerEntityID, now = Date.now(), options = {}) {
  const controller = getControllerByEntityID(entityID);
  if (!controller) {
    return {
      success: false,
      errorMsg: "NPC_NOT_FOUND",
    };
  }

  const normalizedAttackerEntityID = toPositiveInt(attackerEntityID, 0);
  if (!normalizedAttackerEntityID) {
    return {
      success: false,
      errorMsg: "ATTACKER_NOT_FOUND",
    };
  }

  const previousPreferredTargetID = toPositiveInt(controller.preferredTargetID, 0);
  const previousAggressedAtMs = toFiniteNumber(controller.lastAggressedAtMs, 0);
  controller.preferredTargetID = normalizedAttackerEntityID;
  npcThreatMemory.noteAggression(controller, normalizedAttackerEntityID,
    toFiniteNumber(now, Date.now()), options);
  controller.preferredTargetOwnerID = toPositiveInt(options.attackerOwnerID, 0);
  // 261115.2: wake only when the hit changes the decision. LU's threat memory
  // (npcThreatMemory.noteAggression above) already wrote lastAggressedAtMs and
  // the last aggressor; previousAggressedAtMs was read before it.
  const hitChangesDecision =
    previousPreferredTargetID !== normalizedAttackerEntityID ||
    toPositiveInt(controller.currentTargetID, 0) !== normalizedAttackerEntityID ||
    toFiniteNumber(controller.lastAggressedAtMs, 0) - previousAggressedAtMs > NPC_RETALIATION_MEMORY_MS;
  if (hitChangesDecision) {
    controller.nextThinkAtMs = Math.min(
      toFiniteNumber(controller.nextThinkAtMs, controller.lastAggressedAtMs),
      controller.lastAggressedAtMs,
    );
  }
  return {
    success: true,
    data: controller,
  };
}

module.exports = {
  hunterIntel,
  eligibleHomeReporter,
  runsHomeSensorPass,
  escapeDropsTarget,
  beginC1Leave,
  endC1Leave,
  c1LeaveOf,
  c1LeaveLive,
  c1LeaveHeld,
  normalizeBehaviorOverrides,
  tickScene,
  tickControllersByEntityID,
  issueManualOrder,
  setControllerAnchor,
  clearManualOrder,
  setBehaviorOverrides,
  noteIncomingAggression,
  noteNpcTargetLockLost,
  noteDrifterShieldDepleted,
  deactivateNpcControllerCombat,
  // Lights a fitted (or synthetic) AB/MWD while the hull is farther than rangeMeters from target
  // and cuts it inside: livingGateTravel.burnToGate. Same drive logic as a chase.
  syncNpcBurnPropulsion: (scene, entity, target, rangeMeters) => syncNpcPropulsion(scene, entity, target, {
    useChasePropulsion: true,
    chasePropulsionActivateDistanceMeters: rangeMeters,
    chasePropulsionDeactivateDistanceMeters: rangeMeters,
  }),
  // A departure can drop work/friendly locks without duplicating combat admission.
  isNonHostileTarget: (entity, target, nowMs) => !target || !["ship", "drone"].includes(target.kind) ||
    isFriendlyCombatTarget(entity, target) || isLivingPlayerTargetWithoutHostility(entity, target, nowMs),
  // The answer a hull's guns get, for its drones (b19): droneRuntime reads it lazily before an LU
  // hull's drones go at a player ship, so drones and guns never disagree. Capsules are refused.
  admitsCombatTarget: (entity, target) => isValidCombatTarget(entity, target),
  resolveOrbitBandThresholds,
  ORDER_KINDS: npcOrders.ORDER_KINDS,
  ORDER_KIND_LIST: npcOrders.ORDER_KIND_LIST,
  resolveNpcAssistanceNeedRatio: (...args) => npcModuleLanes.resolveNpcAssistanceNeedRatio(...args),
  syncNpcAlign,
  __testing: {
    focusAdmissionStats,
    syncDrifterCombatSystems,
    isEntityInActiveWarp,
    isEntityWarping,
    resolveManualFollowWarpDestination,
    buildNpcPseudoSession,
    isFriendlyCombatTarget,
    isTargetWithinEntityVisibilityScope,
    isValidCombatTarget,
    isLivingPlayerTargetWithoutHostility,
    findNearestCombatTarget,
    resolveNpcAcquisitionRangeMeters,
    resolveBehaviorTarget,
    resolveCurrentBehaviorTargetGate,
    resolveCombatActorClass,
    resolveNpcChaseVelocityPolicy,
    resolveNpcTargetSwitchPolicy,
    normalizeManualOrder,
    resolveDesiredTarget,
    resolveMovementDirective,
    syncStandaloneOrderMovement,
    resolvePreferredAssistanceTarget,
    findNearestNpcAssistanceTarget,
    isFriendlyNpcAssistanceTarget,
    shouldMaintainLock,
    shouldAllowWeapons,
    resolveMovementAnchorEntity,
    resolveMovementAnchorDirective,
    syncNpcChaseVelocity,
    buildNpcSyntheticPropulsionBroadcastOptions,
    buildNpcSyntheticPropulsionFxOptions,
    ensureNpcEntityMissileOffensiveEffect,
    clearNpcEntityMissileOffensiveEffect,
    resolveStableCombatThinkNotBeforeMs,
    isNpcEntityMissileLaunchDue,
    isNpcMaintenanceDue,
    scheduleNextThink,
    syncNpcMovement,
    syncNpcIdleApproachPlayer,
    syncNpcWarpOff,
    syncNpcAlign,
    syncNpcPropulsion,
    syncNpcWeapons,
    npcCombatExecution,
    syncNpcHostileModules,
    mergeNpcThinkDeadline,
    syncNpcAssistanceModules,
    syncNpcSelfModules,
    deactivateNpcWeapons,
    resolveNpcFleeRunPoint,
    isFleeingMovementDirective,
    resolveNpcAlignOutPoint,
    NPC_ALIGN_OUT_MODE,
    tryNpcFleeWarp,
    beginNpcWarpToPoint,
    escapeDropsTarget,
    clearNpcFleeState,
    syncNpcFleePropulsion,
    listNpcFlightPackMembers,
    publishNpcPursuitSighting,
    tryNpcPredatorPursuit,
    handlePirateHuntOrder,
    clearNpcPursuitState,
    NPC_FLEE_WARP_DELAY_MS,
    NPC_PURSUIT_LOCATION_MEMORY_MS,
    NPC_PURSUIT_WARP_MIN_DISTANCE_METERS,
  },
};
