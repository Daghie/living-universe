"use strict";

// A belt marker describes a field, not a solid object to land outside.
function resolveMiningAnchor(scene, belt, route, miningState) {
  if (!scene || !belt) return belt;
  const allowed = route.entityIDs ? new Set(route.entityIDs) : null;
  const yields = route.yieldTypeIDs ? new Set(route.yieldTypeIDs) : null;
  const candidates = (scene.staticEntities || []).filter(entity =>
    entity.position && Number(entity.beltID) === Number(belt.itemID) &&
    (!allowed || allowed.has(entity.itemID)));
  const rocks = candidates.filter(entity => {
    const state = miningState.getMineableState(scene, entity.itemID);
    return state && state.remainingQuantity > 0 &&
      String(state.yieldKind || "ore") === String(route.resourceFamily || "ore") &&
      (!yields || yields.has(state.yieldTypeID));
  });
  const distance = entity => Math.hypot(entity.position.x - belt.position.x,
    entity.position.y - belt.position.y, entity.position.z - belt.position.z);
  rocks.sort((a, b) => distance(a) - distance(b) || a.itemID - b.itemID);
  return rocks[0] || { ...belt, radius: 0 };
}

function isOreFlight(flight) {
  return flight?.family === "miner" &&
    String(flight.miningManifest?.resourceFamily || flight.resourceFamily || "ore") === "ore";
}

function hasOtherOreOperation(flights, flight) {
  if (!isOreFlight(flight)) return false;
  return Object.values(flights || {}).some(other => other.flightID !== flight.flightID &&
    isOreFlight(other) && Number(other.currentSystemID) === Number(flight.currentSystemID) &&
    !["docked", "lost"].includes(other.phase));
}

function holdDeparture(flights, flight, nowMs, route) {
  if (route?.kind !== "duty" || !hasOtherOreOperation(flights, flight)) return false;
  flight.nextTransitionAtMs = nowMs + 15_000;
  flight.lastTransitionReason = "waiting-for-ore-system";
  return true;
}

function miningHoldCapacityM3(profile, fallbackM3) {
  const miningHold = Number(profile?.holdCapacities?.generalMining) || 0;
  return miningHold > 0 ? miningHold : Math.max(0, Number(fallbackM3) || 0);
}

module.exports = { resolveMiningAnchor, hasOtherOreOperation, holdDeparture, miningHoldCapacityM3 };
