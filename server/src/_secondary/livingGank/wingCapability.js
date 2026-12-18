"use strict";

// Which wings may hunt a player: a non-police wing whose doctrine carries a Warp Scrambler or a
// Warp Disruptor, flown by a combat / high-sec-pirate role (or a pirate tackler). This is the old
// probe kit's CAPABILITY halves with the probe launcher removed (owner 2 Dec 2026: no probe
// launchers, no combat-scanner probes, no synthetic probe layer). No equipment is fitted or
// granted; the hull's own doctrine is the only evidence.
// Ports `d`: doctrineOf(actor) -> doctrine {modules:[{name}]}.
const POINT_NAME = /^Warp (Scrambler|Disruptor)\b/i;
const COMBAT_ROLES = new Set(["combat", "highsec_pirate"]);

function createWingCapability(d) {
  const pointMemo = new Map();   // doctrineID -> whether its fit carries a point

  const hasPoint = doctrine => (doctrine && Array.isArray(doctrine.modules) ? doctrine.modules : [])
    .some(module => POINT_NAME.test(String(module && module.name || "")));

  const combatRole = actor => COMBAT_ROLES.has(String(actor && actor.role || "")) ||
    Boolean(actor && actor.loreFleetRole === "tackler" && actor.pirateFactionKey);

  function isTackler(actor) {
    if (!actor || !combatRole(actor)) return false;
    const key = String(actor.doctrineID || "");
    let point = pointMemo.get(key);
    if (point === undefined) {
      point = hasPoint(d.doctrineOf(actor));
      pointMemo.set(key, point);
    }
    return point;
  }

  function tacklerIDs(flight, actors) {
    return (actors || []).filter(isTackler).map(actor => actor.actorID);
  }

  // The wing's hunt order, or null. A police wing is on patrol duty whatever its role was authored
  // with: never a hunt of a player.
  function capable(flight, actors) {
    if (flight && flight.family === "police") return null;
    const ids = tacklerIDs(flight, actors);
    return ids.length ? { tacklerIDs: ids } : null;
  }

  return { capable, tacklerIDs, isTackler, pointMemo };
}

module.exports = { createWingCapability, POINT_NAME, COMBAT_ROLES };
