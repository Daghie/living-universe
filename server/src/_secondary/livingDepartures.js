"use strict";

// What a player on grid sees when an LU ship leaves by gate or by dock (owner, 28 Oct 2026,
// Utopia/Litom: "they simply vanish"). A gate jump plays the stock effects.JumpOut on its gate,
// the payload stargateJump.js sends observers for a player's jump, and the ball leaves
// JUMP_OUT_HOLD_MS later (a player's leaves 3 s after JumpOut: transitions.js
// STARGATE_JUMP_POST_FX_HANDOFF_DELAY_MS). A dock turns the ship onto the station and the ball
// leaves DOCK_HOLD_MS later; a player's dock shows observers nothing more than the ship going
// in and its ball leaving. A ship that warps away is not this module's (#336 keeps that).
//
// The flight is virtual at once, as before: only the hull stays on grid for the hold, already
// marked destroyed by nativeNpcService (retainSceneEntity), so damage and saves skip it and
// nothing commands it. Held hulls are kept per scene and removed only if still the same object.

const JUMP_OUT_GUID = "effects.JumpOut";
const JUMP_OUT_HOLD_MS = 3_000;
const DOCK_HOLD_MS = 4_000;

function createLivingDepartures(d = {}) {
  const schedule = d.schedule || ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (timer && typeof timer.unref === "function") timer.unref();
    return timer;
  });
  const held = new Map();

  function jumpOut(scene, entity, gate) {
    if (typeof scene.stopShipEntity === "function") scene.stopShipEntity(entity);
    return scene.broadcastSpecialFx(entity.itemID, JUMP_OUT_GUID, {
      targetID: gate.itemID,
      graphicInfo: { type: "tuple", items: [Number(gate.destinationSolarSystemID) || null, null] },
      start: true,
      active: false,
      includeStopInSameUpdate: true,
      useHistorySafeSessionStamp: true,
    }, entity);
  }

  function dockIn(scene, entity, station) {
    if (typeof scene.gotoDynamicEntityPoint !== "function" || !station.position) return false;
    return scene.gotoDynamicEntityPoint(entity, { ...station.position },
      { commandSource: "livingUniverseDock" });
  }

  // Plays the departure on each live hull and holds it on grid. kind "gateJump" (anchor = the
  // stargate) or "dock" (anchor = the station). Returns how many hulls are held.
  function begin(scene, entities, kind, anchor) {
    if (!scene || !anchor || typeof scene.broadcastSpecialFx !== "function") return 0;
    let count = 0;
    for (const entity of Array.isArray(entities) ? entities : []) {
      const id = Number(entity && entity.itemID) || 0;
      if (!id || held.has(id)) continue;
      try {
        if (kind === "gateJump") jumpOut(scene, entity, anchor);
        else if (kind === "dock") dockIn(scene, entity, anchor);
        else continue;
      } catch (error) {
        d.log?.warn?.(`[LivingDeparture] ${kind} fx failed entity=${id}: ${error.message}`);
        continue;
      }
      const row = { scene, entity, kind, anchorID: Number(anchor.itemID) || 0 };
      held.set(id, row);
      count += 1;
      schedule(() => release(id, row), kind === "dock" ? DOCK_HOLD_MS : JUMP_OUT_HOLD_MS);
    }
    return count;
  }

  // "gateJump" / "dock" while the hull's departure is playing, else null.
  const kindOf = entityID => held.get(Number(entityID))?.kind || null;

  function release(entityID, row = held.get(Number(entityID))) {
    if (!row || held.get(Number(entityID)) !== row) return false;
    held.delete(Number(entityID));
    const { scene, entity } = row;
    if (scene.dynamicEntities instanceof Map && scene.dynamicEntities.get(Number(entityID)) !== entity) return false;
    // Only a hull the NPC service has let go of; one still controlled stays where it is.
    if (entity.destroyed !== true) return false;
    // The store row and controller went with the flight (capsuleerRemoval "handoff"); without it
    // the scene runs the capsuleer hand-over again on the actor's hull, fails, and the hull stays.
    const result = scene.removeDynamicEntity(Number(entityID),
      { broadcast: true, persistSpaceState: false, capsuleerRemoval: "handoff" });
    if (!result || result.success === false) {
      d.log?.warn?.(`[LivingDeparture] hull ${entityID} not removed: ${result && result.errorMsg || "unknown"}`);
      return false;
    }
    return true;
  }

  // Shutdown and reset: every held hull leaves now.
  function flush() {
    let count = 0;
    for (const id of [...held.keys()]) if (release(id)) count += 1;
    return count;
  }

  return { begin, kindOf, release, flush, heldCount: () => held.size };
}

module.exports = { createLivingDepartures, JUMP_OUT_GUID, JUMP_OUT_HOLD_MS, DOCK_HOLD_MS };
