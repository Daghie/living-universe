"use strict";

const runtime = require("../../../space/runtime");
const { destroyCombatEntity, isRuntimeEntityDestroyingOrDestroyed } = require("../../../space/runtime/combatDestruction");
const { canEntitiesInteractLocally } = require("../../../space/destiny/identity/interactionScope");
const { ENTITY_TYPE } = require("../../../space/entityConstants");
const { hasStaffDebugRole } = require("./commandAccess");
const { handledResult } = require("./commandReplies");
const { finishNativeGmCompanionRetirement } = require("./nativeCompanionRetirement");

// gridutils and tournamentRefereeTools use /heal <entityID> 0 to destroy,
// rather than repair, an entity. Keep it on the normal destruction owner.
function handleNativeDestroyCommand(session, argumentText, chatHub, options) {
  const reply = (message) => handledResult(chatHub, session, options, message);
  if (!hasStaffDebugRole(session)) return reply("Destructive /heal requires a staff/admin role.");
  const match = /^(\d+)\s+0$/.exec(String(argumentText || "").trim());
  const id = match && Number(match[1]);
  if (!Number.isSafeInteger(id) || id <= 0) return reply("Usage: /heal <entityID> 0");
  const scene = runtime.getSceneForSession(session), ego = scene && scene.getShipEntityForSession(session);
  const entity = scene && scene.getEntityByID(id);
  if (!ego || !entity ||
      !isLocalGmDestroyTarget(scene, ego, new Set(scene.getVisibleEntitiesForSession(session)), entity)) {
    return reply("Destruction target is not available in your local scene.");
  }
  const result = destroyEntityAsGm(scene, entity);
  return reply(result.success ? `Destroyed entity ${id}.` : `Destruction refused: ${result.errorMsg || "UNKNOWN"}.`);
}

// The client's Insider loot test and Autobot send /nuke to clear a location
// (eve/devtools/script/insider.py, autobot.py). It destroys every NPC on the
// caller's grid, each as /heal <entityID> 0 would, so each leaves its normal
// wreck. Mission agents and FireShow ships carry other npcEntityTypes and stay.
const NUKE_NPC_ENTITY_TYPES = new Set([ENTITY_TYPE.NPC, ENTITY_TYPE.CONCORD]);

function handleNativeNukeCommand(session, argumentText, chatHub, options) {
  const reply = (message) => handledResult(chatHub, session, options, message);
  if (!hasStaffDebugRole(session)) return reply("/nuke requires a staff/admin role.");
  if (String(argumentText || "").trim() !== "") return reply("Usage: /nuke (takes no arguments)");
  const scene = runtime.getSceneForSession(session), ego = scene && scene.getShipEntityForSession(session);
  if (!ego) return reply("You must be in space to use /nuke.");
  const visible = new Set(scene.getVisibleEntitiesForSession(session));
  const targets = scene.getEntitiesInGridBubble(scene.getGridBubbleIDForEntity(ego)).filter((entity) =>
    entity.nativeNpc === true &&
    NUKE_NPC_ENTITY_TYPES.has(String(entity.npcEntityType || "").toLowerCase()) &&
    isLocalGmDestroyTarget(scene, ego, visible, entity));
  if (targets.length === 0) return reply("No NPCs on your grid.");
  let destroyed = 0;
  const refusals = [];
  for (const entity of targets) {
    // A kill runs its site's or event's hooks, which may remove or start
    // destroying another NPC on the grid: that one is no longer a target.
    if (!isLocalGmDestroyTarget(scene, ego, visible, entity)) continue;
    const result = destroyEntityAsGm(scene, entity);
    if (result.success) destroyed += 1;
    else refusals.push(`${entity.itemID} (${result.errorMsg || "UNKNOWN"})`);
  }
  return reply(`Destroyed ${destroyed} NPC${destroyed === 1 ? "" : "s"} on your grid.` +
    (refusals.length > 0 ? ` Refused: ${refusals.join(", ")}.` : ""));
}

// What a GM may destroy: an entity still in the scene that the caller's client
// sees and may interact with, so an owner-scoped lane (another character's
// AIR/NPE encounter, say: space/destiny/identity/interactionScope.js) stays out
// of reach, and that is not already on its way out.
function isLocalGmDestroyTarget(scene, ego, visibleEntities, entity) {
  return scene.getEntityByID(entity.itemID) === entity && visibleEntities.has(entity) &&
    canEntitiesInteractLocally(ego, entity) && !isRuntimeEntityDestroyingOrDestroyed(entity);
}

// A GM kill: the entity's normal destruction owner, without insurance.
function destroyEntityAsGm(scene, entity) {
  const result = destroyCombatEntity(scene, entity, {
    destructionReason: "gm-command", skipInsurance: true, insuranceSuppressedReason: "gm-command",
    destructionNowMs: scene.getCurrentSimTimeMs(),
  });
  finishNativeGmCompanionRetirement(scene, entity, result);
  return result;
}

module.exports = { handleNativeDestroyCommand, handleNativeNukeCommand };
