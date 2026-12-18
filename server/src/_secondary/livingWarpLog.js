"use strict";

// Owner finding F1 (3 Nov 2026): three hulls of a Guristas wing warped off a fight with nothing in the log to say who sent them.
// Every warp an LU hull starts now leaves one line naming the order's sender:
//
//   [LivingWarp] flight=<id> ship=<itemID> system=<id> sender=<tag> to=<targetID|point> km=<distance> c1=<fight|leave|none>
//
// sender: the caller's `warpSender` option (flight-plan, fighter-escape, nbl-flee, mining:<which>, ...); missing -> unknown,
// which is a caller still to be tagged. c1: the hull's C1 state (`c1Fight` runtime flag -> fight, `combatEscape` -> leave).
// Called by the scene's one dynamic-entity warp entry (pilotCommands.warpDynamicEntityToPoint) once it took the order (EveJS
// 261028.1 queues it for the next Destiny tick): a refused, redundant or too-short (goto) order is no warp start and writes nothing. Only hulls that are physical (near a
// player) warp through the scene, so this is one line per real warp, never per tick.
function createLivingWarpLog({ log } = {}) {
  const sink = log || require("../utils/logger");

  function c1State(entity) {
    if (entity.c1Fight === true) return "fight";
    if (entity.combatEscape === true) return "leave";
    return "none";
  }

  function noteWarpStart(scene, entity, options, result) {
    if (!entity || !entity.livingUniverseFlightID) return false;
    if (!result || result.success !== true || result.redundant === true || result.nativeGotoFallback === true) return false;
    const warp = result.data || entity.warpDestination || null;
    const targetID = Number(warp && warp.targetEntityID) || Number(options && options.targetEntityID) || 0;
    const km = Math.round((Number(warp && warp.totalDistance) || 0) / 1000);
    const systemID = Number(entity.systemID) || Number(scene && scene.systemID) || 0;
    const sender = String((options && options.warpSender) || "unknown");
    try {
      sink.info(`[LivingWarp] flight=${String(entity.livingUniverseFlightID)} ship=${Number(entity.itemID) || 0} ` +
        `system=${systemID} sender=${sender} to=${targetID || "point"} km=${km} c1=${c1State(entity)}`);
    } catch (_) { /* diagnostic only */ }
    return true;
  }

  return { noteWarpStart, c1State };
}

let shared = null;
function noteWarpStart(scene, entity, options, result) {
  if (!entity || !entity.livingUniverseFlightID) return false;
  if (!shared) shared = createLivingWarpLog();
  return shared.noteWarpStart(scene, entity, options, result);
}

module.exports = { createLivingWarpLog, noteWarpStart };
