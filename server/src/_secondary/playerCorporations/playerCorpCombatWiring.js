"use strict";

// b34 corp combat in view, slice 2: the engine side of playerCorpCombatPresence.
// The hull is the member's real hull TYPE as an unarmed passive profile (no
// modules, so it cannot kill, loot or be paid: the window result stays virtual),
// spawned and removed through the same npc machinery as the hauler hulls
// (playerCorpHaulWiring) under its own operator kind. The site is an active
// combat anomaly of the system (stood off its beacon, as the op squads stand
// off one), else the first asteroid belt; a system with neither draws nothing.
// Null without the npc catalog registry (then combat stays virtual as before).

const { buildHaulHulls } = require("./playerCorpHaulWiring");

const COMBAT_KIND = Object.freeze({
  operatorKind: "player_corp_combat_view",
  profilePrefix: "player_corp_combat_view_",
  rowSourceKey: "playerCorpCombatViewHulls",
  anchorName: "Corp pilot",
  namePrefix: "Corporation Member",
  role: "combat",
  description: "A player corporation member ratting, drawn at its site while a player is in the system.",
  logTag: "CombatPresence",
});
// Hulls stand this far off the beacon or belt, spread on a ring so two pilots do not share a point.
const SITE_STANDOFF_METERS = 20_000;
const SITE_RING_METERS = 1_500;

function pointOf(position) {
  if (!position) return null;
  return { x: Number(position.x) || 0, y: Number(position.y) || 0, z: Number(position.z) || 0 };
}

function standOff(position, characterID) {
  const angle = ((Math.trunc(Number(characterID) || 0) % 360) * Math.PI) / 180;
  return {
    x: position.x + SITE_STANDOFF_METERS + Math.cos(angle) * SITE_RING_METERS,
    y: position.y,
    z: position.z + Math.sin(angle) * SITE_RING_METERS,
  };
}

function buildCombatHulls({ engine, core, npc, getScene, getCorporationRecord = null, typeName, log = null } = {}) {
  const built = buildHaulHulls({ engine, core, npc, getScene, getCorporationRecord, typeName, log, kind: COMBAT_KIND });
  if (!built) return null;
  const runtime = engine.dungeonRuntime;

  function anomalyPositions(systemID) {
    let instances = [];
    try {
      instances = (runtime && runtime.listActiveInstancesBySystem(systemID)) || [];
    } catch (_) {
      return [];
    }
    return instances
      .filter((instance) => instance && instance.siteFamily === "combat" && instance.siteKind === "anomaly")
      .sort((left, right) => Number(left.instanceID) - Number(right.instanceID))
      .map((instance) => {
        const full = runtime.getInstance(instance.instanceID);
        return pointOf(full && full.position);
      })
      .filter(Boolean);
  }

  function siteFor(systemID, characterID) {
    const anomalies = anomalyPositions(systemID);
    if (anomalies.length > 0) {
      return { kind: "anomaly", position: standOff(anomalies[Math.abs(Math.trunc(Number(characterID) || 0)) % anomalies.length], characterID) };
    }
    const belt = (engine.worldData.getAsteroidBeltsForSystem(systemID) || []).find((entry) => entry && entry.position);
    return belt ? { kind: "belt", position: standOff(pointOf(belt.position), characterID) } : null;
  }

  return { hulls: built.hulls, siteFor };
}

module.exports = { COMBAT_KIND, SITE_RING_METERS, SITE_STANDOFF_METERS, buildCombatHulls };
