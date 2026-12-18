"use strict";

// One wake rule for LU state changes that must act on the NPC's next tick.
//
// Since EveJS 261115.2 NPC thinks are event driven: a settled fight re-checks
// only every 3-4.25 s (npcCombatExecution), so an LU order or reaction that
// changes what an NPC would decide (a cease-fire, a pirate hunt order, a new
// criminal for CONCORD, a faction turning hostile, a group relation or an
// escort hand-over) wakes the hulls it concerns instead of waiting for that
// re-check. The scheduler serves a woken controller (nextThinkAtMs 0) first.
//
// Never woken: a paused controller, or one parked on purpose at
// MAX_SAFE_INTEGER (mining crew hulls, miningNpcOperations / evolve): its idle
// think would clear the hull's mining locks.
//
// Every helper here is for a one-off event (a change, never a refresh) and
// walks one list once; none belongs on a per-tick path.

const path = require("path");

function defaultRegistry() {
  return require(path.join(__dirname, "./npcRegistry"));
}

function wakeNpcController(controller) {
  if (!controller || controller.controllerPaused === true) return false;
  const nextThinkAtMs = Number(controller.nextThinkAtMs);
  if (Number.isFinite(nextThinkAtMs) && nextThinkAtMs >= Number.MAX_SAFE_INTEGER) return false;
  controller.nextThinkAtMs = 0;
  return true;
}

function wakeControllers(controllers, matches = () => true) {
  let woken = 0;
  for (const controller of controllers || []) {
    if (controller && matches(controller) && wakeNpcController(controller)) woken += 1;
  }
  return woken;
}

// The controllers of one scene (instanced scenes keep their own sceneKey).
function wakeSceneControllers(scene, matches, registry = null) {
  if (!scene) return 0;
  return wakeControllers((registry || defaultRegistry()).listControllersForScene(scene), matches);
}

// The hulls of the given entity IDs (a flight's entityIDs).
function wakeEntityIDs(entityIDs, registry = null) {
  const source = registry || defaultRegistry();
  return wakeControllers([...new Set(entityIDs || [])]
    .map(id => source.getControllerByEntityID(Math.trunc(Number(id)) || 0)));
}

// A new faction hostility declaration: that faction's nativeCombat hulls in the
// scene. Dormant (nativeAmbient) hulls skip thinks; posture sync promotes them.
function wakeFactionHulls(scene, factionID, registry = null) {
  const wantedFactionID = Math.trunc(Number(factionID)) || 0;
  if (!scene || !wantedFactionID || typeof scene.getEntityByID !== "function") return 0;
  return wakeSceneControllers(scene, (controller) => {
    if (String(controller.runtimeKind || "").trim() !== "nativeCombat") return false;
    const entity = scene.getEntityByID(Math.trunc(Number(controller.entityID)) || 0);
    return Boolean(entity) && (Math.trunc(Number(entity.warFactionID)) || 0) === wantedFactionID;
  }, registry);
}

// Every controller of the given combat groups (npcCombatRelations declarations).
function wakeCombatGroups(groupKeys, registry = null) {
  const groups = new Set((groupKeys || []).filter(Boolean));
  if (groups.size === 0) return 0;
  return wakeControllers((registry || defaultRegistry()).listControllers(),
    controller => groups.has(controller.combatGroupID));
}

module.exports = {
  wakeNpcController,
  wakeSceneControllers,
  wakeEntityIDs,
  wakeFactionHulls,
  wakeCombatGroups,
};
