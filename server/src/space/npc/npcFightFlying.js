"use strict";

// C4 fight flying, engine side (combat-w2): reads the scene and the fit, asks _secondary/livingCombatPilots/fightRoles who does
// what, and hands the behaviour loop small answers (target, range plan, hold-fire, fight-prop band). Nothing here is stored on a
// saved flight or actor; the per-group state lives in fightRoles' own Maps and is dropped with the grid (dropSystem).
//
// Only living fighter hulls take part (police / escort / combat wings, and pirate gangs that are not flying a hunt order):
// every other NPC keeps flying exactly as before.

const path = require("path");
const fightRolesModule = require(path.join(__dirname, "../../_secondary/livingCombatPilots/fightRoles"));
const { fightRoles, rangePlan } = fightRolesModule;
const equipment = require(path.join(__dirname, "./npcEquipment"));
const npcTackle = require(path.join(__dirname, "./npcTackle"));
const engagementRange = require(path.join(__dirname, "./npcEngagementRange"));

const FIGHTER_ROLES = new Set(["police", "escort", "combat"]);
const POINT_GROUP_ID = 52;
const POINT_EFFECT = /warp(scram|disrupt)/i;
const REMOTE_REPAIR_FAMILIES = new Set(["remoteArmor", "remoteShield"]);

const scenes = new Map();            // systemID -> scene (so fightRoles can ask "is this id still here?")
const repRangeOf = new WeakMap();    // hull -> remote repair reach (a fit changes approximately never)
let hullClassModule = null;
let pirateHuntOrders = null;

function lookup(id, systemID) {
  const scene = scenes.get(systemID);
  const entity = scene && scene.getEntityByID(id);
  return Boolean(entity) && entity.destroyed !== true && entity.destroying !== true &&
    entity.destructionState !== "destroyed" && entity.destructionState !== "destroying";
}

fightRolesModule.configure({
  isAlive: lookup,
  log: fields => require(path.join(__dirname, "../../_secondary/livingPilotLog/livingPilotLog")).logPilotState(fields),
});

function eligible(entity, inHunt = false) {
  return Boolean(entity && entity.livingUniverseFlightID && entity.capitalNpc !== true && !inHunt &&
    (FIGHTER_ROLES.has(String(entity.npcRole || "")) || entity.livingUniversePirate === true));
}

const keyOf = (scene, entity) =>
  `${Number(scene.systemID) || 0}:${entity.livingUniversePirate ? "pirate" : "guard"}:${Number(entity.warFactionID) || 0}`;

function describe(entity) {
  hullClassModule ||= require(path.join(__dirname, "./ambientTraffic/livingHullClass"));
  const rank = hullClassModule.classOf(entity.typeID)?.rank;
  return {
    flightID: entity.livingUniverseFlightID,
    mass: Number(entity.mass) || 0,
    rank: Number.isInteger(rank) ? rank : 0,
    speed: Number(entity.maxVelocity) || 0,
    tackleFit: npcTackle.hasPoint(entity),
    designated: entity.npcWingTackler === true,
    repairer: remoteRepairModule(entity) !== null,
  };
}

function remoteRepairModule(entity) {
  try {
    const found = equipment.getNpcAssistanceModules(entity)
      .find(entry => REMOTE_REPAIR_FAMILIES.has(String(entry.definition && entry.definition.family || "")));
    return found ? found.moduleItem : null;
  } catch (_) { return null; }
}

// Does this hull fly a REAL hunt order right now (CPL 09 Nov: live(), not get())? Event use only (join's mate scan).
function inHuntOrder(scene, entity) {
  pirateHuntOrders ||= require(path.join(__dirname, "./pirateHuntOrders"));
  const nowMs = Number(scene && scene.getCurrentSimTimeMs && scene.getCurrentSimTimeMs()) || Date.now();
  return Boolean(pirateHuntOrders.live(entity, nowMs));   // a REAL running order; get() answers staging for every pirate
}

// Join the hull's group (once per hull: an event) and return its role.
function join(scene, entity) {
  // Living Universe #400: a hit or camp landing must not rejoin a hull after hunt assignment dropped it.
  if (inHuntOrder(scene, entity)) return null;
  scenes.set(Number(scene.systemID) || 0, scene);
  const key = keyOf(scene, entity);
  if (fightRoles.keyOf(entity.itemID) === key) return fightRoles.roleOf(entity.itemID);
  // The whole wing joins together, so the first hull to think never sees a group without its tackler (a damage hull that
  // joined alone would find "no tackle-fit hull" and open fire at once). One scan per joining hull, an event, never per think.
  const flightID = entity.livingUniverseFlightID;
  for (const other of scene.dynamicEntities ? scene.dynamicEntities.values() : []) {
    // b22 D3 (M10): a mate flying a live hunt order (pirateHuntOrders.live) is not a C4 hull.
    if (other !== entity && other.livingUniverseFlightID === flightID && eligible(other, inHuntOrder(scene, other)) &&
        keyOf(scene, other) === key && fightRoles.keyOf(other.itemID) !== key) {
      fightRoles.join(key, other, describe(other));
    }
  }
  return fightRoles.join(key, entity, describe(entity));
}

const powerOf = hull => {
  const c = hull && hull.conditionState || {};
  return Math.sqrt(Math.max(1, Number(hull && hull.mass) || 1_200_000) / 1e6) *
    (1 - Math.min(1, Math.max(Number(c.damage) || 0, Number(c.armorDamage) || 0)));
};

/**
 * The target this hull should fly against: the group's primary when it is a valid target for it, else its own choice.
 * Registers the hull's own pick as a candidate (a new hostile = one event).
 */
function focus(scene, entity, desiredTarget, { inHunt = false, ordered = false, called = false, validTarget = () => true } = {}) {
  if (!eligible(entity, inHunt)) return desiredTarget;
  const role = join(scene, entity);
  if (!role) return desiredTarget;
  const key = keyOf(scene, entity);
  if (desiredTarget && desiredTarget.kind === "ship") fightRoles.noteCandidate(key, desiredTarget.itemID, powerOf(desiredTarget));
  const primaryID = fightRoles.primaryOf(key);
  // #398 (b22 D3): the line is the "this hull is really FIGHTING" line (see fightRoles.announce). A police/guard hull whose C1 FIGHT
  // verdict has not flipped yet (c1Fight not set) used to spend the once-per-change line on its pre-fight focus (one hit, no verdict),
  // so nothing was written when the fight really started. Ordered / called hulls (armForFight skips manual orders) and pirate gangs have no C1 verdict: unchanged.
  if (entity.c1Fight === true || ordered || called || entity.livingUniversePirate === true) fightRoles.announce(entity.itemID);   // [LivingPilot] engage->tackle|logi|primary, once per change
  if (role === "logistics" || ordered) return desiredTarget;
  if (!primaryID || (desiredTarget && desiredTarget.itemID === primaryID)) return desiredTarget;
  const primary = scene.getEntityByID(primaryID);
  return primary && primary.kind === "ship" && validTarget(entity, primary) ? primary : desiredTarget;
}

// Is `attacker` holding a point or scram on `target` right now?
function isTackling(attacker, target) {
  const effects = attacker && attacker.activeModuleEffects;
  if (!(effects instanceof Map)) return false;
  for (const effect of effects.values()) {
    if (effect && Number(effect.targetID) === Number(target.itemID) &&
        (Number(effect.groupID) === POINT_GROUP_ID || POINT_EFFECT.test(String(effect.effectName || "")))) return true;
  }
  return false;
}

// A living fighter was hit (called from the C1 hit hook): records who shot whom and who tackled.
function noteHit(scene, target, attacker) {
  if (!scene || !eligible(target) || !attacker) return;
  try { noteHitUnsafe(scene, target, attacker); } catch (_) { /* C4 bookkeeping must never break the hit path */ }
}

function noteHitUnsafe(scene, target, attacker) {
  join(scene, target);
  const key = keyOf(scene, target);
  const attackerID = Number(attacker.itemID) || 0;
  fightRoles.noteHit(key, { friendID: target.itemID, attackerID, power: powerOf(attacker),
    tackles: !fightRoles.hasTackled(key, attackerID) && isTackling(attacker, target) });
}

/** Role of a joined hull, null otherwise. */
const roleOf = entity => (entity ? fightRoles.roleOf(entity.itemID) : null);
const isTackler = entity => roleOf(entity) === "tackler";
/** A camp's held-back tackler: no target, no point, no guns while the camp holds (combat-w4). */
const isReserve = entity => Boolean(entity) && roleOf(entity) === "reserve";
/** Name a hull's camp role (pirateGangs): 'tackler' | 'reserve' | 'shooter', null clears it. */
const setCampRole = (entity, role) => fightRoles.setCampRole(entity.itemID, role);

/** A camp's non-tackler hull waits with its POINT as well as its guns until the camp tackler's point is on (combat-w4). */
function holdsPoint(scene, entity, target, nowMs) {
  return fightRoles.campRoleOf(entity.itemID) === "shooter" && holdsFire(scene, entity, target, nowMs);
}

// How a joined damage / heavy hull flies against its target; null = leave the caller's range alone.
function movementPlan(entity) {
  const role = roleOf(entity);
  if (role !== "damage" && role !== "heavy") return null;
  return rangePlan({ rangeMeters: engagementRange.resolveNpcEngagementRangeMeters(entity), role });
}

/**
 * Where a battleship-class hull should land when it warps in to a fight (its weapon range, at most 100 km), 0 for every other
 * hull. For the call code that places arriving wings (combat-w3): heavies arrive last and hold range, so they land at range and
 * keepAtRange there (see movementPlan), always inside the 150 km spawn leash.
 */
function heavyArrivalRangeMeters(entity) {
  if (!entity || describe(entity).rank < fightRolesModule.HEAVY_RANK) return 0;
  return Math.min(fightRolesModule.HEAVY_MAX_RANGE_METERS, engagementRange.resolveNpcEngagementRangeMeters(entity));
}

/** The tackler tells the group whether its point is on the target (damage hulls read it). */
function noteTacklerPoint(scene, entity, target, effectOf) {
  if (!eligible(entity) || !target) return;
  fightRoles.notePoint(keyOf(scene, entity), entity.itemID, target.itemID,
    npcTackle.isPointHeld(entity, target.itemID, effectOf));
}

/** True while this damage / heavy hull must keep its guns off (see fightRoles.holdFire). */
function holdsFire(scene, entity, target, nowMs) {
  if (!target || !eligible(entity) || fightRoles.keyOf(entity.itemID) === null) return false;
  return fightRoles.holdFire(keyOf(scene, entity), entity.itemID, target.itemID, nowMs);
}

// A logistics hull with nothing to shoot: stay at 0.7 x its rep reach from the friend that was shot last.
function logisticsPlan(scene, entity) {
  if (!eligible(entity) || roleOf(entity) !== "logistics") return null;
  const friendID = fightRoles.shotFriend(keyOf(scene, entity));
  const friend = friendID && scene.getEntityByID(friendID);
  if (!friend) return null;
  let reach = repRangeOf.get(entity);
  if (reach === undefined) {
    const module = remoteRepairModule(entity);
    reach = module ? Number(equipment.estimateNpcAssistanceEffectiveRange(entity, module)) || 0 : 0;
    repRangeOf.set(entity, reach);
  }
  const plan = rangePlan({ repRangeMeters: reach, role: "logistics" });
  return plan ? { friend, followRangeMeters: plan.distanceMeters } : null;
}

const propAllowed = (entity, nowMs) => fightRoles.propAllowed(entity.itemID, nowMs);
const propToggled = (entity, nowMs) => fightRoles.propToggled(entity.itemID, nowMs);

function dropSystem(systemID) {
  fightRoles.dropSystem(systemID);
  scenes.delete(Number(systemID));
}

module.exports = { eligible, join, focus, noteHit, roleOf, isTackler, isReserve, setCampRole, holdsPoint, movementPlan, noteTacklerPoint, holdsFire,
  logisticsPlan, heavyArrivalRangeMeters, propAllowed, propToggled, dropSystem, isTackling };
