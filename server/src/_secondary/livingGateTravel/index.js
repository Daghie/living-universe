"use strict";

// LU ships arrive by gate the way a player does (owner Idea 7, 29 Oct 2026): "You camp the Litom
// gate. An Angel Wreathe jumps in: it appears ~12 km from the gate, cloaked for a few seconds,
// then decloaks and aligns; lock + point it inside its align and you catch it."
//
// jumpIn() places each hull with the stock player jump-in geometry (transitions.js
// buildGateSpawnState: 12 km + gate radius + ship radius inside a 45 degree cone), stopped,
// spread so hulls do not overlap, queues the stock arrival FX, and gives each hull the
// stargate jump cloak (invisible and unlockable to players while it lasts). The scene's
// processStargateJumpCloakExpirations tick ends the cloak after cloakMs; breakCloak() ends it
// at once. Any move/warp/module command on the hull also drops it first (scene
// cancelStargateJumpCloakForEntityCommand and the pilot-command wrappers), as on TQ.
//
// Engine access goes through modApi and is read when called; a factory test passes its own deps.

const path = require("path");

const JUMP_IN_GUID = "effects.JumpIn";
const JUMP_IN_FX_DURATION_MS = 5_000;
const DEFAULT_CLOAK_MS = 3_000;
const MIN_CLOAK_MS = 2_000;
const MAX_CLOAK_MS = 5_000;
const BURN_RANGE_METERS = 2_500;
const BURN_FOLLOW_RANGE_METERS = 1_000;
const PLACEMENT_ATTEMPTS = 40;
const OVERLAP_CLEARANCE_METERS = 50;
const DEFAULT_SHIP_RADIUS_METERS = 50;

function engine() {
  return require(path.join(__dirname, "../../modApi"));
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function createLivingGateTravel(d = {}) {
  const log = d.log || require("../../utils/logger");
  const random = typeof d.random === "function" ? d.random : Math.random;
  const buildGateSpawnState = d.buildGateSpawnState ||
    ((...args) => engine().spaceTransitions.buildGateSpawnState(...args));
  const applyJumpCloakState = d.applyStargateJumpCloakState ||
    ((...args) => engine().shipCloak.applyStargateJumpCloakState(...args));
  const buildJumpInFxOptions = d.buildObserverStargateJumpFxOptions ||
    ((...args) => engine().staticSceneEntity.buildObserverStargateJumpFxOptions(...args));

  function radiusOf(entity) {
    const radius = Number(entity && (entity.radius ?? entity.spaceRadius));
    return Number.isFinite(radius) && radius > 0 ? radius : DEFAULT_SHIP_RADIUS_METERS;
  }

  // A fresh stock spawn that clears every hull already placed; when the cone is crowded the last
  // try is pushed straight out along its own direction until it clears.
  function pickSpawn(gate, entity, placed) {
    const radius = radiusOf(entity);
    const clears = (position) => placed.every((other) =>
      distance(position, other.position) >= radius + other.radius + OVERLAP_CLEARANCE_METERS);
    let spawn = null;
    for (let attempt = 0; attempt < PLACEMENT_ATTEMPTS; attempt += 1) {
      spawn = buildGateSpawnState(gate, entity, { random });
      if (clears(spawn.position)) return spawn;
    }
    const step = 2 * (radius + OVERLAP_CLEARANCE_METERS);
    for (let push = 0; push < 100 && !clears(spawn.position); push += 1) {
      spawn = {
        direction: spawn.direction,
        position: {
          x: spawn.position.x + spawn.direction.x * step,
          y: spawn.position.y + spawn.direction.y * step,
          z: spawn.position.z + spawn.direction.z * step,
        },
      };
    }
    return spawn;
  }

  function jumpIn({ scene, entityIDs, gate, cloakMs = DEFAULT_CLOAK_MS, nowMs } = {}) {
    const placed = [];
    const refused = [];
    if (!scene || !gate || !gate.position || !Array.isArray(entityIDs)) {
      return { placed, refused, cloakUntilMs: 0 };
    }
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : scene.getCurrentSimTimeMs();
    const durationMs = Math.min(MAX_CLOAK_MS, Math.max(MIN_CLOAK_MS,
      Number.isFinite(Number(cloakMs)) ? Number(cloakMs) : DEFAULT_CLOAK_MS));
    const cloakUntilMs = now + durationMs;
    const placedBalls = [];
    for (const entityID of entityIDs) {
      const entity = scene.getEntityByID(entityID);
      if (!entity || !scene.dynamicEntities.has(entity.itemID)) continue;
      // Only fresh arrivals can apply their cloak immediately. Refuse before any teleport
      // or FX is queued, so an unsupported hull stays where it was and remains visible.
      if (scene.movementChangesWait(entity)) {
        refused.push({ entityID: entity.itemID, reason: "not-fresh" });
        log.warn(`[LivingGateTravel] jumpIn refused ship=${entity.itemID} reason=not-fresh (queued movement)`);
        continue;
      }
      const spawn = pickSpawn(gate, entity, placedBalls);
      const moved = scene.teleportDynamicEntityToPoint(entity, spawn.position, {
        direction: spawn.direction,
      });
      if (moved && moved.success === false) continue;
      // Match stock arrivals: queued JumpIn FX is hidden with the cloaked ball. Observers
      // receive the ball and Uncloak FX on the Destiny tick after the cloak ends.
      scene.broadcastSpecialFx(entity.itemID, JUMP_IN_GUID,
        buildJumpInFxOptions({ duration: JUMP_IN_FX_DURATION_MS }), entity);
      const cloaked = scene.cloakEntity(entity, { cloakMode: 2, nowMs: now });
      if (cloaked && cloaked.success === false) continue;
      // Live callers spawn fresh hulls. A previously ticked hull queues its cloak, whose later
      // application would erase the jump flags and strand it cloaked forever. Refuse it and
      // cancel that pending cloak through the engine before publishing a successful arrival.
      if (cloaked && cloaked.queued === true) {
        scene.uncloakEntity(entity, { nowMs: now });
        refused.push({ entityID: entity.itemID, reason: "not-fresh" });
        log.warn(`[LivingGateTravel] jumpIn refused ship=${entity.itemID}: queued cloak on an already-ticked hull`);
        continue;
      }
      // cloakEntity clears the jump-cloak flags; these set them so the expiry tick owns the end.
      applyJumpCloakState(entity, { nowMs: now, durationMs });
      placedBalls.push({ position: { ...entity.position }, radius: radiusOf(entity) });
      placed.push({ entityID: entity.itemID, position: { ...entity.position } });
      // One line per hull so a live run can name the ship that was invisible, then arrived.
      log.info(`[LivingGateTravel] jumpIn ship=${entity.itemID} gate=${gate.itemID} cloakUntilMs=${cloakUntilMs}`);
    }
    return { placed, refused, cloakUntilMs };
  }

  function breakCloak({ scene, entityID, nowMs, reason } = {}) {
    if (!scene) return { success: false, errorMsg: "SCENE_NOT_FOUND" };
    return scene.cancelStargateJumpCloak(scene.getEntityByID(entityID), typeof reason === "string" && reason ? reason : "gateTravel", {
      nowMs: Number.isFinite(Number(nowMs)) ? Number(nowMs) : scene.getCurrentSimTimeMs(),
    });
  }

  // LU hulls head for the gate they will jump (memory-only; the jump itself is the flight's).
  // Call each pulse: hulls not yet following the gate are ordered to (any move order drops the
  // jump cloak first), drives are lit while farther than BURN_RANGE_METERS and cut inside.
  // Returns { arrived, pending: [entityID], ordered: [entityID] }; arrived = every live hull is
  // within BURN_RANGE_METERS of the gate surface.
  function burnToGate({ scene, entityIDs, gate } = {}) {
    const pending = [];
    const ordered = [];
    if (!scene || !gate || !gate.position || !Array.isArray(entityIDs)) {
      return { arrived: false, pending, ordered };
    }
    const gateRadius = Number(gate.radius) > 0 ? Number(gate.radius) : 0;
    for (const entityID of entityIDs) {
      const entity = scene.getEntityByID(entityID);
      if (!entity || !scene.dynamicEntities.has(entity.itemID)) continue;
      const surface = distance(entity.position, gate.position) - gateRadius - radiusOf(entity);
      const near = surface <= BURN_RANGE_METERS;
      if (!near) pending.push(entity.itemID);
      if (entity.mode === "FOLLOW" && entity.targetEntityID === gate.itemID) {
        if (!near) syncBurnPropulsion(scene, entity, gate);
        continue;
      }
      if (near) continue;
      scene.followShipEntity(entity, gate.itemID, BURN_FOLLOW_RANGE_METERS, {});
      ordered.push(entity.itemID);
      syncBurnPropulsion(scene, entity, gate);
    }
    return { arrived: pending.length === 0, pending, ordered };
  }

  function syncBurnPropulsion(scene, entity, gate) {
    const sync = d.syncNpcBurnPropulsion ||
      ((...args) => engine().npcBehaviorLoop.syncNpcBurnPropulsion(...args));
    try { sync(scene, entity, gate, BURN_RANGE_METERS); } catch (error) {
      d.log?.warn?.(`[LivingGateTravel] propulsion sync failed entity=${entity.itemID}: ${error.message}`);
    }
  }

  return { jumpIn, breakCloak, burnToGate, BURN_RANGE_METERS, DEFAULT_CLOAK_MS };
}

module.exports = { createLivingGateTravel, DEFAULT_CLOAK_MS, BURN_RANGE_METERS };
