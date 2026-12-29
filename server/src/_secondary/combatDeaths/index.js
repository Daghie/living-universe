"use strict";

// Living Universe's side of space/runtime/combatDestruction.js (stock's file). Nothing here decides
// how a ship dies, what it drops or what it pays: it names combatants for the fight-loss record,
// removes LU's own transient drones, and tells LU's listeners once a death is final.

const log = require("../../utils/logger");
const extensions = require("../../extensions");

const DESTRUCTION_EFFECT_EXPLOSION = 3;

// One combatant as the fight-loss record wants it: an ID, a readable name and a side to tally it
// under. A player is their own side. An NPC's side is its controller's combatTeamID, the field the
// engine's own friend/foe test reads; without one, its behaviour profile.
function describeFightCombatant(entity) {
  const itemID = Math.trunc(Number(entity && entity.itemID) || 0);
  if (itemID <= 0) return null;
  const session = entity.session || null;
  if (session) {
    return {
      id: itemID,
      name: String(session.characterName || session.characterID || "pilot"),
      side: `char:${Math.trunc(Number(session.characterID) || 0)}`,
    };
  }
  let controller = null;
  try {
    controller = require("../../space/npc").getControllerByEntityID(itemID);
  } catch (_error) {
    controller = null;
  }
  const typeID = Math.trunc(Number(entity.typeID) || 0);
  const type = typeID > 0 ? require("../../services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID) : null;
  const team = String(controller && controller.combatTeamID || "").trim();
  const profileID = String(controller && controller.profileID || "").trim();
  return {
    id: itemID,
    name: String(entity.itemName || (type && type.name) || entity.typeID || "unknown"),
    side: team || (profileID ? `profile:${profileID}` : require("../../space/combat/fightLossRecord").UNKNOWN_SIDE),
  };
}

// An LU ship's transient drone has no item row; its own runtime removes it. null = not one of them.
function destroyManagedDrone(scene, entity, options) {
  if (entity.kind !== "drone" || entity.managedTransientNpcDrone !== true) return null;
  const drones = require("../../space/runtime/squadronRuntimeBridge").getDroneRuntimeService();
  if (!drones || typeof drones.destroyManagedTransientNpcDrone !== "function") return null;
  return drones.destroyManagedTransientNpcDrone(scene, entity, {
    reason: "combat-destroyed",
    nowMs: options.destructionNowMs,
    terminalDestructionEffectID: DESTRUCTION_EFFECT_EXPLOSION,
  });
}

// Called once with every successful destruction.
function noteDestroyed(scene, entity, options, result) {
  // A sentry leaves no wreck. The attacker is kept on this exact runtime body, so a corp fleet
  // cannot take an ordinary despawn for a combat kill.
  const attackerID = options.attackerEntity?.itemID;
  if (Number.isSafeInteger(attackerID) && attackerID > 0 &&
      result.data?.sentry === true && result.data.wreckSuppressed === true) {
    entity.sentryCombatAttackerID = attackerID;
  }
  if (entity.kind === "ship" && entity.familyEstatePrologue === true) {
    try {
      const nowMs = Number(options.nowMs ?? options.destructionNowMs);
      require("../../services/estate/familyEstatePrologueRuntime").handleCombatEntityDestroyed(scene, entity, {
        nowMs: Math.max(0, Number.isFinite(nowMs) ? nowMs : Date.now()),
        attackerEntity: options.attackerEntity || null,
      });
    } catch (error) {
      log.warn(`[SpaceRuntime] Family estate prologue destruction hook failed: ${error.message}`);
    }
  }
  extensions.host.notify(extensions.POINTS.SPACE_ENTITY_DESTROYED, scene, entity, options);
}

module.exports = { describeFightCombatant, destroyManagedDrone, noteDestroyed };
