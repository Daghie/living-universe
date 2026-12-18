"use strict";

// BASE facade support (combat-w4, spec: internal-docs/reviewers/logic/NOTE-detached-chaser-20261031.md): which actors of a parent
// flight are currently DETACHED, i.e. flying alone in another system as a chaser. Memory only - never a field on a saved
// flight or actor. While an actor is detached its parent never spawns it, counts it or tears it down.
//
//   add(record)            { chaseID, actorID, parentFlightID, pseudoID, fromSystemID, systemID, startedAtMs, entityID }
//   byActor(actorID)       the record, or null
//   ofParent(flightID)     records of one parent (a Set lookup: O(1) when none)
//   inSystem(systemID)     records flying in that system
//   remove(chaseID)
const MAX_CHASERS = 64;

function createDetachedChasers() {
  const byChase = new Map();
  const byActorMap = new Map();
  const byParent = new Map();     // parentFlightID -> Set(chaseID)
  const bySystem = new Map();     // systemID -> Set(chaseID)

  function link(map, key, chaseID) {
    let set = map.get(key);
    if (!set) map.set(key, set = new Set());
    set.add(chaseID);
  }
  function unlink(map, key, chaseID) {
    const set = map.get(key);
    if (set) { set.delete(chaseID); if (!set.size) map.delete(key); }
  }

  function add(record) {
    if (byActorMap.has(record.actorID)) return false;
    if (byChase.size >= MAX_CHASERS) return false;
    byChase.set(record.chaseID, record);
    byActorMap.set(record.actorID, record);
    link(byParent, record.parentFlightID, record.chaseID);
    link(bySystem, record.systemID, record.chaseID);
    return true;
  }

  function remove(chaseID) {
    const record = byChase.get(chaseID);
    if (!record) return null;
    byChase.delete(chaseID);
    byActorMap.delete(record.actorID);
    unlink(byParent, record.parentFlightID, chaseID);
    unlink(bySystem, record.systemID, chaseID);
    return record;
  }

  const list = (map, key) => [...(map.get(key) || [])].map(id => byChase.get(id)).filter(Boolean);

  return { add, remove, get: chaseID => byChase.get(chaseID) || null, byActor: actorID => byActorMap.get(actorID) || null,
    hasParent: flightID => byParent.has(flightID), ofParent: flightID => list(byParent, flightID),
    inSystem: systemID => list(bySystem, systemID), all: () => [...byChase.values()], size: () => byChase.size,
    clear() { byChase.clear(); byActorMap.clear(); byParent.clear(); bySystem.clear(); } };
}

module.exports = { createDetachedChasers, MAX_CHASERS };
