"use strict";

// The player's direct control of a combat op's hulls on grid (Phase 10).
//
// A hull the player orders is "held": it leaves the op's FC fleet, so the
// supervisor stops ordering it, and flies the player's order instead until
// the player resumes it. Held hulls are ordered through the NPC order
// vocabulary (npcOrders.js); orders whose target moves (assist, guard,
// approach, keep at range, hold position) are re-resolved here on the combat
// tick, and a new NPC order is posted only when what it says has changed.
//
// Two engine rules shape the translation:
// - A movement order against a ship needs a legal combat target, so an op
//   mate cannot be orbited or followed with orbit/follow. Movement relative
//   to an op mate uses the repair order's movement (no weapons; a logi hull
//   reps on the way), and approach and keep-at-range fly a goto point kept
//   at range from the target, which never chases anything into warp.
// - A controller that thinks mid-warp stops the ship, so a warping hull's
//   controller is paused until it lands.
//
// Orders live in memory, like crew ship orders: a restart or a stand-down
// hands every hull back to the op AI.

const MAX_QUEUE = 8;
const MIN_WARP_METERS = 150_000;
const WARP_LANDING_METERS = 2_500;
const MOVE_ARRIVED_METERS = 2_000;
// A goto point that follows its target is moved only when it drifts this far.
const FOLLOW_REPOST_METERS = 750;
const ALIGN_DISTANCE_METERS = 10_000_000;
// Warp out to a celestial at least this far from the fight.
const RETREAT_MIN_METERS = 1_000_000;
// A resumed hull further than this from its fleet warps back first.
const REJOIN_WARP_METERS = 150_000;
// A resumed hull is handed back once this close to its commander, inside the
// FC's tow range (18 km): further out, the FC would stop fighting to re-form
// on it. One that cannot get there in time is handed back anyway.
const REJOIN_CLOSE_METERS = 12_000;
const REJOIN_TIMEOUT_MS = 60_000;
// A warp that never starts or never ends is given up on.
const WARP_TIMEOUT_MS = 120_000;
const DEFAULT_RANGE_METERS = Object.freeze({
  approach: 500,
  orbit: 5_000,
  keep_range: 10_000,
  tackle: 7_500,
  repair: 5_000,
  assist: 2_500,
  guard: 2_500,
});
// A held hull acquires nothing on its own; its order says what it shoots.
const HELD_OVERRIDES = Object.freeze({
  autoAggro: false,
  autoActivateWeapons: false,
  autoAggroTargetClasses: [],
  proximityAggroTargetClasses: [],
  returnToHomeWhenIdle: false,
  movementMode: "hold",
  thinkIntervalMs: 1_000,
});
// travel to a point (move, approach, keep_range, align, rejoin) is
// the engine's own "align" order: fly along `direction`, re-posted here as the
// direction turns. A goto order flies only from the combat branch of the NPC
// think, which a held hull reaches only with a target (its autoAggro is off);
// with none, the idle branch stops it every think (returnToHomeWhenIdle off).
// "align" needs no target and never stops the ship.
// It runs no propulsion: stock code has none in that branch, and luFleetCore's
// pilot brain counts align as a non-combat order.
const TRAVEL_REPOST_DOT = 0.995; // the engine re-steers below this too
function travelOrder(direction) {
  return { type: "align", direction };
}

// the unit vector from one point to another, or null.
function unitTowards(from, to) {
  const a = vector(from);
  const b = vector(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const length = Math.hypot(dx, dy, dz);
  return length < 1 ? null : { x: dx / length, y: dy / length, z: dz / length };
}

// the propulsion intent for the NPC order being posted. luFleetCore's
// pilot brain runs a fitted afterburner or microwarpdrive only when the hull's
// profile carries useChasePropulsion, and reads the chase distances (surface
// distance against the wanted range: orbit and follow orders) from the profile
// too. An order that does not move the hull (stop, hold), or that nothing runs
// propulsion for (align), asks for none.
const CHASE_ON_MARGIN_METERS = 10_000;
const CHASE_OFF_MARGIN_METERS = 3_000;
// the engine uses an order's range only when it is above 0, else the
// hull profile's, so the chase bands resolve it the same way.
function chaseRange(orderValue, profileValue) {
  return Number(orderValue) > 0 ? Number(orderValue) : Number(profileValue) > 0 ? Number(profileValue) : 0;
}
function heldOverridesFor(npcOrder, profile) {
  const mode = String(npcOrder.movementMode || npcOrder.type || "").toLowerCase();
  if (mode === "hold" || mode === "stop" || mode === "align") {
    return { ...HELD_OVERRIDES, useChasePropulsion: false };
  }
  const hull = profile || {};
  const range = mode === "follow"
    ? chaseRange(npcOrder.followRangeMeters, hull.followRangeMeters)
    : chaseRange(npcOrder.orbitDistanceMeters, hull.orbitDistanceMeters);
  return {
    ...HELD_OVERRIDES,
    useChasePropulsion: true,
    chasePropulsionActivateDistanceMeters: range + CHASE_ON_MARGIN_METERS,
    chasePropulsionDeactivateDistanceMeters: range + CHASE_OFF_MARGIN_METERS,
  };
}

const MIN_RANGE_METERS = 0;
const MAX_RANGE_METERS = 150_000;

// What each order names: a point, a foe, an op mate, anything on the grid, a
// warp destination (a celestial or an op mate), or nothing.
const ORDER_TARGETS = Object.freeze({
  move: "point",
  approach: "any",
  orbit: "any",
  keep_range: "any",
  align: "any",
  warp: "warp",
  hold: "none",
  stop: "none",
  attack: "foe",
  tackle: "foe",
  assist: "member",
  guard: "member",
  repair: "member",
  retreat: "none",
  resume: "none",
});
const QUEUEABLE = new Set(["move", "approach", "orbit", "keep_range", "align", "warp", "hold", "stop", "attack",
  "tackle", "assist", "guard", "repair", "retreat"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function vector(value) {
  return { x: Number(value && value.x) || 0, y: Number(value && value.y) || 0, z: Number(value && value.z) || 0 };
}

function distance(left, right) {
  if (!left || !right) return Infinity;
  const a = vector(left);
  const b = vector(right);
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

// The point `meters` from `to` on the line back towards `from`.
function standoffPoint(from, to, meters) {
  const a = vector(from);
  const b = vector(to);
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  const length = Math.hypot(dx, dy, dz);
  if (length < 1) return { x: b.x + meters, y: b.y, z: b.z };
  const scale = meters / length;
  return { x: b.x + dx * scale, y: b.y + dy * scale, z: b.z + dz * scale };
}

// A point far out along the line from `from` through `to`.
function alignPoint(from, to) {
  const a = vector(from);
  const b = vector(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const length = Math.hypot(dx, dy, dz) || 1;
  const scale = ALIGN_DISTANCE_METERS / length;
  return { x: a.x + dx * scale, y: a.y + dy * scale, z: a.z + dz * scale };
}

// Committed to a warp: in mode WARP, or its order waits in the scene's movement
// queue for the next Destiny tick (EveJS 261028; the old pendingWarp/warpState).
function isWarping(scene, entity) {
  return Boolean(entity && (
    String(entity.mode || "").toUpperCase() === "WARP" ||
    (scene && typeof scene.hasQueuedWarpOrder === "function" && scene.hasQueuedWarpOrder(entity))
  ));
}

function rangeFor(kind, rangeMeters) {
  const asked = Number(rangeMeters);
  if (Number.isFinite(asked) && asked >= MIN_RANGE_METERS) return Math.min(MAX_RANGE_METERS, asked);
  return DEFAULT_RANGE_METERS[kind] || 0;
}

// A normalized order request, or { error }.
function normalizeOrder(request = {}) {
  const kind = String(request.order || "").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(ORDER_TARGETS, kind)) return { error: "PLAYER_CORP_OP_ORDER_INVALID" };
  const rule = ORDER_TARGETS[kind];
  const order = { kind };
  if (rule === "point") {
    const point = request.point;
    if (!point || ![point.x, point.y, point.z].every((value) => Number.isFinite(Number(value)))) {
      return { error: "PLAYER_CORP_OP_TARGET_INVALID" };
    }
    order.point = vector(point);
  } else if (rule !== "none") {
    const targetID = toPositiveInt(request.targetID, 0);
    if (!targetID) return { error: "PLAYER_CORP_OP_TARGET_INVALID" };
    order.targetID = targetID;
  }
  if (DEFAULT_RANGE_METERS[kind] !== undefined) order.rangeMeters = rangeFor(kind, request.rangeMeters);
  return { order, queue: request.queue === true && QUEUEABLE.has(kind) };
}

// deps: npc (npcService), warp(entityID, point) -> { success }, now, log.
// The per-op state it works on belongs to playerCorpCombatSquads: held,
// characterByEntity, foes, anchor, fleet.
function createCombatControl(deps = {}) {
  const { npc } = deps;
  if (!npc) throw new TypeError("createCombatControl requires npc");
  const warp = typeof deps.warp === "function" ? deps.warp : () => ({ success: false });
  const celestials = typeof deps.celestials === "function" ? deps.celestials : () => [];
  const log = deps.log || null;

  function controllerOf(entityID) {
    return npc.getControllerByEntityID(entityID) || null;
  }

  function isMember(state, entityID) {
    return state.characterByEntity.has(toPositiveInt(entityID, 0));
  }

  function authoredFightRange(controller) {
    const snapshot = controller && controller.definitionSnapshot;
    const governance = snapshot && snapshot.loadout && snapshot.loadout.governance;
    const authored = Number(governance && governance.engagementRangeMeters) || 0;
    return authored > 0 ? Math.round(authored * 0.8) : null;
  }

  function fightRange(entityID) {
    const controller = controllerOf(entityID);
    const profile = (controller && controller.behaviorProfile) || {};
    const profileRange = Number(profile.orbitDistanceMeters);
    return authoredFightRange(controller) ?? (profileRange > 0 ? profileRange : 5_000);
  }

  // ---- posting NPC orders ----

  function post(state, entityID, held, npcOrder) {
    const key = JSON.stringify(npcOrder);
    // The engine drops an attack whose target died; post again then.
    const standing = controllerOf(entityID);
    if (held.postedKey === key && standing && standing.manualOrder && standing.manualOrder.type === npcOrder.type) return;
    held.postedKey = key;
    // the profile follows the order, so propulsion matches it.
    const overrides = heldOverridesFor(npcOrder, standing && standing.behaviorProfile);
    const overridesKey = JSON.stringify(overrides);
    if (held.overridesKey !== overridesKey) {
      held.overridesKey = overridesKey;
      npc.setBehaviorOverrides(entityID, overrides);
    }
    npc.setControllerAnchor(entityID, 0);
    const result = npc.issueManualOrder(entityID, npcOrder);
    if (result && result.success === false && log) {
      log.warn(`[PlayerCorpOps] ${state.opID} order ${npcOrder.type} refused on ${entityID}: ${result.errorMsg}`);
    }
    npc.wakeNpcController(entityID, 0);
  }

  function postStop(state, entityID, held) {
    post(state, entityID, held, { type: "stop" });
  }

  // fly towards a point. The posted direction stands until the
  // wanted one turns past the engine's own re-steer angle; post() still sends it
  // again if the engine dropped the order (an align ends after a warp).
  function postTravel(state, entity, entityID, held, point) {
    const direction = unitTowards(entity.position, point);
    if (!direction) return postStop(state, entityID, held);
    const travel = held.travel;
    if (travel && held.postedKey === travel.key) {
      const dot = travel.direction.x * direction.x + travel.direction.y * direction.y + travel.direction.z * direction.z;
      if (dot >= TRAVEL_REPOST_DOT) return post(state, entityID, held, travel.order);
    }
    const npcOrder = travelOrder(direction);
    post(state, entityID, held, npcOrder);
    held.travel = { direction, order: npcOrder, key: held.postedKey };
  }

  // Fly relative to a target: orbit it, follow it at range (closing only), or
  // keep at range (closing or opening the gap).
  function postRelative(state, scene, entityID, held, target, mode, rangeMeters) {
    const entity = scene.getEntityByID(entityID);
    if (!entity || !target) return postStop(state, entityID, held);
    if (mode === "orbit") {
      if (isMember(state, target.itemID)) {
        return post(state, entityID, held, {
          type: "repair",
          targetID: target.itemID,
          assistTargetID: target.itemID,
          movementMode: "orbit",
          orbitDistanceMeters: rangeMeters,
        });
      }
      return post(state, entityID, held, { type: "orbit", targetID: target.itemID, orbitDistanceMeters: rangeMeters });
    }
    // A goto point at range on the near side, moved as the target moves.
    const reach = rangeMeters + (Number(target.radius) || 0) + (Number(entity.radius) || 0);
    const gap = distance(entity.position, target.position);
    if (gap <= reach + FOLLOW_REPOST_METERS && (mode !== "keep" || gap >= reach - FOLLOW_REPOST_METERS)) {
      if (held.followPoint || !held.postedKey) {
        held.followPoint = null;
        postStop(state, entityID, held);
      }
      return;
    }
    const point = standoffPoint(entity.position, target.position, reach);
    // a point that has not drifted still steers (postTravel).
    if (!held.followPoint || distance(held.followPoint, point) >= FOLLOW_REPOST_METERS) held.followPoint = point;
    postTravel(state, entity, entityID, held, held.followPoint); // engine align
  }

  function postAttack(state, entityID, held, targetID, movementMode = "orbit", orbitDistanceMeters = fightRange(entityID)) {
    post(state, entityID, held, {
      type: "attack",
      targetID,
      movementMode,
      orbitDistanceMeters,
      allowWeapons: true,
    });
  }

  // ---- warps ----

  function beginWarp(state, scene, entityID, held, point, then) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) return false;
    if (distance(entity.position, point) < MIN_WARP_METERS) return false;
    npc.clearManualOrder(entityID);
    npc.setControllerAnchor(entityID, 0);
    npc.pauseNpcController(entityID, "player_corp_op_warp");
    const result = warp(entityID, point);
    if (!result || result.success !== true) {
      npc.activateNpcController(entityID, 0);
      return false;
    }
    held.warp = { point, then, startedAtMs: deps.now ? deps.now() : Date.now() };
    held.postedKey = "";
    return true;
  }

  // Where to land for a warp to this target: off a celestial's surface, or
  // beside an op mate.
  function warpLanding(scene, entityID, target) {
    const entity = scene.getEntityByID(entityID);
    const offset = (Number(target.radius) || 0) + WARP_LANDING_METERS;
    return standoffPoint(entity ? entity.position : target.position, target.position, offset);
  }

  // The nearest celestial at least RETREAT_MIN_METERS from the fight.
  function retreatTarget(state, scene, entityID) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) return null;
    const from = state.anchor ? state.anchor.position : entity.position;
    let best = null;
    let bestMeters = Infinity;
    for (const celestial of celestials(state.systemID) || []) {
      if (!celestial || !celestial.position) continue;
      if (distance(celestial.position, from) < RETREAT_MIN_METERS) continue;
      const meters = distance(celestial.position, entity.position);
      if (meters < bestMeters) {
        best = celestial;
        bestMeters = meters;
      }
    }
    return best;
  }

  // ---- foes ----

  // The foe nearest a point within range, or 0.
  function nearestFoe(state, scene, position, rangeMeters) {
    let best = 0;
    let bestMeters = rangeMeters;
    for (const foeID of state.foes.keys()) {
      const foe = scene.getEntityByID(foeID);
      if (!foe) continue;
      const meters = distance(foe.position, position);
      if (meters <= bestMeters) {
        best = foeID;
        bestMeters = meters;
      }
    }
    return best;
  }

  // What an op mate is shooting: its own order's target, or the fleet's call.
  function shootingOf(state, entityID) {
    const controller = controllerOf(entityID);
    const order = controller && controller.manualOrder;
    if (order && (order.type === "attack" || order.type === "tackle") && toPositiveInt(order.targetID, 0)) {
      return toPositiveInt(order.targetID, 0);
    }
    return 0;
  }

  // A foe that has the op mate locked up, nearest it first.
  function aggressorOf(state, scene, memberID) {
    const member = scene.getEntityByID(memberID);
    if (!member) return 0;
    let best = 0;
    let bestMeters = Infinity;
    for (const foeID of state.foes.keys()) {
      const controller = controllerOf(foeID);
      if (!controller || toPositiveInt(controller.currentTargetID, 0) !== memberID) continue;
      const foe = scene.getEntityByID(foeID);
      const meters = foe ? distance(foe.position, member.position) : Infinity;
      if (meters < bestMeters) {
        best = foeID;
        bestMeters = meters;
      }
    }
    return best;
  }

  function isLogi(state, entityID) {
    return state.squadByEntity.get(entityID) === "logi";
  }

  // ---- applying one hull's current order ----

  // Posts what the hull's order means now. Returns "done" when a move or a
  // warp has arrived and the queue may advance.
  function apply(state, scene, entityID, held, nowMs) {
    const entity = scene.getEntityByID(entityID);
    if (!entity) return "gone";
    if (held.warp) {
      if (isWarping(scene, entity) && nowMs - held.warp.startedAtMs < WARP_TIMEOUT_MS) {
        // A wake from the scene must not let a think stop the warp.
        const controller = controllerOf(entityID);
        if (controller && controller.controllerPaused !== true) npc.pauseNpcController(entityID, "player_corp_op_warp");
        return "busy";
      }
      if (!isWarping(scene, entity) && nowMs - held.warp.startedAtMs < 3_000 && distance(entity.position, held.warp.point) > MIN_WARP_METERS) {
        return "busy";
      }
      const then = held.warp.then;
      held.warp = null;
      npc.activateNpcController(entityID, 0);
      postStop(state, entityID, held);
      // a hull back from an escape is handed back only once it is
      // near the fleet; the rejoin order judges that on the next tick.
      if (then === "rejoin" && held.fromEscape) return "busy";
      return then === "rejoin" ? "rejoined" : "done";
    }
    const order = held.order;
    switch (order.kind) {
      case "move": {
        if (distance(entity.position, order.point) <= MOVE_ARRIVED_METERS) return "done";
        return postTravel(state, entity, entityID, held, order.point); // engine align
      }
      case "align": {
        const target = scene.getEntityByID(order.targetID);
        if (!target) return postStop(state, entityID, held);
        if (!held.alignPoint) held.alignPoint = alignPoint(entity.position, target.position);
        return postTravel(state, entity, entityID, held, held.alignPoint); // engine align
      }
      case "approach":
      case "keep_range": {
        const target = scene.getEntityByID(order.targetID);
        if (!target) return postStop(state, entityID, held);
        return postRelative(state, scene, entityID, held, target, order.kind === "keep_range" ? "keep" : "follow",
          order.rangeMeters);
      }
      case "orbit": {
        const target = scene.getEntityByID(order.targetID);
        if (!target) return postStop(state, entityID, held);
        return postRelative(state, scene, entityID, held, target, "orbit", order.rangeMeters);
      }
      case "warp": {
        const target = scene.getEntityByID(order.targetID);
        if (!target) return "done";
        if (!beginWarp(state, scene, entityID, held, warpLanding(scene, entityID, target), "done")) {
          return "done";
        }
        return "busy";
      }
      case "retreat": {
        if (held.retreated) return postStop(state, entityID, held);
        held.retreated = true;
        const target = retreatTarget(state, scene, entityID);
        if (target && beginWarp(state, scene, entityID, held, warpLanding(scene, entityID, target), "done")) return "busy";
        return postStop(state, entityID, held);
      }
      case "rejoin": {
        const lead = rejoinLead(state, scene, entityID);
        // with no lead the point is the same one the squads module
        // judged "far" against (the other hulls' middle, else the anchor).
        const point = lead
          ? lead.position
          : typeof state.fleetPointFor === "function"
            ? state.fleetPointFor(scene, entityID)
            : state.anchor ? state.anchor.position : null;
        if (!point) return "rejoined";
        const gap = distance(entity.position, point);
        // a hull back from an escape (rejoinFromEscape) sits a grid
        // box away: it warps back beside the fleet and never crawls. A warp that
        // cannot start is tried again each tick; still stuck after the rejoin
        // timeout, it is "stranded" and the op sends it home.
        if (held.fromEscape && gap > REJOIN_WARP_METERS) {
          const landing = standoffPoint(entity.position, point, WARP_LANDING_METERS + (lead ? Number(lead.radius) || 0 : 0));
          if (beginWarp(state, scene, entityID, held, landing, "rejoin")) return "busy";
          if (nowMs - held.setAtMs > REJOIN_TIMEOUT_MS) return "stranded";
          return postStop(state, entityID, held);
        }
        if (gap <= REJOIN_CLOSE_METERS || nowMs - held.setAtMs > REJOIN_TIMEOUT_MS) return "rejoined";
        if (gap > REJOIN_WARP_METERS && !held.rejoinTried) {
          held.rejoinTried = true;
          if (beginWarp(state, scene, entityID, held, point, "rejoin")) return "busy";
        }
        // Still held, so it flies back without stopping for what it was chasing.
        if (lead) return postRelative(state, scene, entityID, held, lead, "follow", DEFAULT_RANGE_METERS.orbit);
        return postTravel(state, entity, entityID, held, point); // engine align
      }
      case "stop":
        return postStop(state, entityID, held);
      case "hold": {
        const foeID = nearestFoe(state, scene, entity.position, fightRange(entityID) * 1.25);
        if (foeID) return postAttack(state, entityID, held, foeID, "hold");
        return postStop(state, entityID, held);
      }
      case "attack": {
        if (!scene.getEntityByID(order.targetID)) {
          held.order = { kind: "hold" };
          return apply(state, scene, entityID, held, nowMs);
        }
        // A profile orbit is a fallback. Let the NPC engine use the fitted
        // weapons unless the doctrine specifies a preferred engagement range.
        const orbitDistanceMeters = authoredFightRange(controllerOf(entityID)) ?? 0;
        return postAttack(state, entityID, held, order.targetID, "orbit", orbitDistanceMeters);
      }
      case "tackle": {
        if (!scene.getEntityByID(order.targetID)) {
          held.order = { kind: "hold" };
          return apply(state, scene, entityID, held, nowMs);
        }
        return post(state, entityID, held, {
          type: "tackle",
          targetID: order.targetID,
          movementMode: "orbit",
          orbitDistanceMeters: order.rangeMeters,
          // Rung fits carry no points, so a tackler also shoots what it holds.
          allowWeapons: true,
        });
      }
      case "repair": {
        const member = scene.getEntityByID(order.targetID);
        if (!member) {
          held.order = { kind: "hold" };
          return apply(state, scene, entityID, held, nowMs);
        }
        return post(state, entityID, held, {
          type: "repair",
          targetID: order.targetID,
          assistTargetID: order.targetID,
          movementMode: "follow",
          followRangeMeters: order.rangeMeters,
        });
      }
      case "assist": {
        const member = scene.getEntityByID(order.targetID);
        if (!member) {
          held.order = { kind: "hold" };
          return apply(state, scene, entityID, held, nowMs);
        }
        const foeID = shootingOf(state, order.targetID);
        if (foeID && state.foes.has(foeID) && scene.getEntityByID(foeID)) return postAttack(state, entityID, held, foeID);
        return postRelative(state, scene, entityID, held, member, "follow", order.rangeMeters);
      }
      case "guard": {
        const member = scene.getEntityByID(order.targetID);
        if (!member) {
          held.order = { kind: "hold" };
          return apply(state, scene, entityID, held, nowMs);
        }
        if (isLogi(state, entityID)) {
          return post(state, entityID, held, {
            type: "repair",
            targetID: order.targetID,
            assistTargetID: order.targetID,
            movementMode: "follow",
            followRangeMeters: DEFAULT_RANGE_METERS.repair,
          });
        }
        const foeID = aggressorOf(state, scene, order.targetID);
        if (foeID) return postAttack(state, entityID, held, foeID);
        return postRelative(state, scene, entityID, held, member, "follow", order.rangeMeters);
      }
      default:
        return postStop(state, entityID, held);
    }
  }

  function rejoinLead(state, scene, entityID) {
    const fleet = state.fleet;
    if (!fleet || !fleet.fcEntityID || fleet.fcEntityID === entityID) return null;
    // a commander that is away (escaping) or held is no lead: the
    // hull rejoins at the op's anchor instead.
    if ((state.away && state.away.has(fleet.fcEntityID)) || state.held.has(fleet.fcEntityID)) return null;
    const lead = scene.getEntityByID(fleet.fcEntityID);
    return lead && lead.position ? lead : null;
  }

  // ---- the player's orders ----

  // Validates a target against the rules of one order. Returns the entity or
  // null; foes the op does not count yet are adopted by the caller.
  function checkTarget(state, scene, entityID, order) {
    const rule = ORDER_TARGETS[order.kind];
    if (rule === "none" || rule === "point") return true;
    if (order.targetID === entityID) return false;
    const target = scene.getEntityByID(order.targetID);
    if (!target) return false;
    if (rule === "member") return isMember(state, order.targetID);
    if (rule === "foe") return state.foes.has(order.targetID);
    if (rule === "warp") {
      if (isMember(state, order.targetID)) return true;
      return target.kind !== "ship" && target.kind !== "wreck" && target.kind !== "drone";
    }
    return true;
  }

  // Orders the hulls. Returns { applied: [entityIDs], skipped: [{ entityID, why }] }.
  function order(state, scene, entityIDs, request, nowMs) {
    const normalized = normalizeOrder(request);
    if (normalized.error) return { error: normalized.error };
    const { order: wanted, queue } = normalized;
    const applied = [];
    const skipped = [];
    for (const entityID of entityIDs) {
      if (!isMember(state, entityID) || !scene.getEntityByID(entityID)) {
        skipped.push({ entityID, why: "not_on_grid" });
        continue;
      }
      if (wanted.kind === "resume") {
        const held = state.held.get(entityID);
        if (held) {
          // fromEscape is left as it is. A resume means "go back to
          // the fleet", which an escape rejoin already does (warp beside the
          // fleet, retry, "stranded" outcome); clearing it here would drop a
          // recovered hull to one plain warp attempt and then a crawl.
          held.order = { kind: "rejoin" };
          held.queue = [];
          held.postedKey = "";
          held.followPoint = null;
          held.rejoinTried = false;
          held.setAtMs = nowMs;
        }
        applied.push(entityID);
        continue;
      }
      if (!checkTarget(state, scene, entityID, wanted)) {
        skipped.push({ entityID, why: wanted.targetID === entityID ? "targets_itself" : "target" });
        continue;
      }
      if (wanted.kind === "warp") {
        const target = scene.getEntityByID(wanted.targetID);
        const entity = scene.getEntityByID(entityID);
        if (distance(entity.position, warpLanding(scene, entityID, target)) < MIN_WARP_METERS && !queue) {
          skipped.push({ entityID, why: "too_close_to_warp" });
          continue;
        }
      }
      let held = state.held.get(entityID);
      if (held && queue && !held.warp && held.order) {
        if (held.queue.length >= MAX_QUEUE) {
          skipped.push({ entityID, why: "queue_full" });
          continue;
        }
        held.queue.push({ ...wanted });
        applied.push(entityID);
        continue;
      }
      if (!held) {
        held = { order: null, queue: [], postedKey: "", warp: null, setAtMs: nowMs };
        state.held.set(entityID, held);
        // Out of the fleet: nothing of the FC's posture may move or fire it.
        npc.setBehaviorOverrides(entityID, { ...HELD_OVERRIDES });
      }
      if (held.fromEscape) held.fromEscape = false; // the CEO's order now
      if (held.warp && queue) {
        if (held.queue.length >= MAX_QUEUE) {
          skipped.push({ entityID, why: "queue_full" });
          continue;
        }
        held.queue.push({ ...wanted });
        applied.push(entityID);
        continue;
      }
      if (held.warp) {
        // A new order lands the hull's plans, not its warp: it runs on arrival.
        held.queue = [{ ...wanted }];
        applied.push(entityID);
        continue;
      }
      held.order = { ...wanted };
      held.queue = [];
      held.postedKey = "";
      held.followPoint = null;
      held.alignPoint = null;
      held.retreated = false;
      held.setAtMs = nowMs;
      held.fromEscape = false; // an ordinary held hull from now on
      applied.push(entityID);
    }
    return { applied, skipped };
  }

  // Runs every held hull's order once. Returns the hulls to hand back to the
  // op AI (resumed and arrived). dynamicCorp: `out.stranded` collects hulls
  // back from an escape that could not warp to the fleet.
  function tick(state, scene, nowMs, out = null) {
    const released = [];
    for (const [entityID, held] of [...state.held]) {
      if (!held.order) continue;
      let outcome;
      try {
        outcome = apply(state, scene, entityID, held, nowMs);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpOps] ${state.opID} order on ${entityID} failed: ${error.message}`);
        continue;
      }
      if (outcome === "gone") {
        state.held.delete(entityID);
      } else if (outcome === "stranded") {
        state.held.delete(entityID);
        if (out && Array.isArray(out.stranded)) out.stranded.push(entityID);
      } else if (outcome === "rejoined") {
        state.held.delete(entityID);
        released.push(entityID);
      } else if (outcome === "done" && held.queue.length > 0) {
        held.order = held.queue.shift();
        held.postedKey = "";
        held.followPoint = null;
        held.alignPoint = null;
        held.retreated = false;
      } else if (outcome === "done" && (held.order.kind === "move" || held.order.kind === "warp")) {
        held.order = { kind: "stop" };
      }
    }
    return released;
  }

  // a hull luFleetCore's pilot brain just handed back from an
  // escape (released at its safe spot) flies the resume path: warp to the
  // fleet, close on the commander, then back into the fleet. Held meanwhile,
  // so it carries the held overrides (no escape flag) until it is back.
  function rejoinFromEscape(state, entityID, nowMs) {
    // A CEO order already given wins: the hull stays on it.
    const standing = state.held.get(entityID);
    if (standing && standing.fromEscape !== true) return null;
    const held = { order: { kind: "rejoin" }, queue: [], postedKey: "", warp: null, setAtMs: nowMs, rejoinTried: false, fromEscape: true };
    state.held.set(entityID, held);
    npc.setBehaviorOverrides(entityID, { ...HELD_OVERRIDES });
    return held;
  }

  // Lets go of a hull for good: it is handed back, or leaving the op.
  function release(state, entityID) {
    const held = state.held.get(entityID);
    state.held.delete(entityID);
    if (held && held.warp) npc.activateNpcController(entityID, 0);
  }

  // What the grid view shows of one hull's order.
  function describeHull(state, entityID) {
    const held = state.held.get(entityID);
    const controller = controllerOf(entityID);
    const manual = controller && controller.manualOrder;
    const shootingID = manual && (manual.type === "attack" || manual.type === "tackle") && manual.allowWeapons !== false
      ? toPositiveInt(manual.targetID, 0) || null
      : null;
    let repairingID = manual && manual.type === "repair" ? toPositiveInt(manual.assistTargetID, 0) || null : null;
    if (!repairingID && !held && isLogi(state, entityID) && state.fleet) {
      repairingID = toPositiveInt(state.fleet.logiTargetID, 0) || null;
    }
    if (!held || !held.order) return { held: false, order: null, shootingID, repairingID };
    const current = held.warp ? { kind: held.order.kind === "rejoin" ? "rejoin" : held.order.kind === "retreat" ? "retreat" : "warp" } : held.order;
    return {
      held: true,
      order: {
        kind: current.kind,
        targetID: current.targetID || null,
        point: current.point || (held.warp ? held.warp.point : null),
        rangeKm: held.order.rangeMeters !== undefined ? Math.round(held.order.rangeMeters / 100) / 10 : null,
        queued: held.queue.length,
      },
      shootingID,
      repairingID,
    };
  }

  return Object.freeze({ order, tick, release, describeHull, normalizeOrder, rejoinFromEscape }); // rejoinFromEscape
}

module.exports = {
  DEFAULT_RANGE_METERS,
  HELD_OVERRIDES,
  REJOIN_WARP_METERS,
  RETREAT_MIN_METERS,
  MAX_QUEUE,
  MIN_WARP_METERS,
  ORDER_TARGETS,
  createCombatControl,
  normalizeOrder,
};
