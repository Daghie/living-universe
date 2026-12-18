"use strict";

// LU missions passive-until-close (DIAG-missions-20261128 option B; design r3
// go1q-10-mpassive-design-r3-20261202.md).
//
// Every LU combat NPC spawns with the flag `luPassive` (honoured by dungeonUniverseSiteService exactly
// like the stock `passive`, but never read by careerLessonRuntime.isPassiveSiteNpc, so kill bounties
// survive). A 1 s site pass wakes only the group whose ship a player comes within WAKE_RANGE_M of; a hit
// on a group's ship - or on the objective structure that guards it - wakes that group too. Sister
// groups stay passive.
//
// The group map lives in the encounter state (`spawnedGroupByEntityID`, written by
// dungeonUniverseSiteService when a spawn succeeds); this module only reads it. Stock modules are
// required lazily and every dependency can be injected through the optional last argument, so a test
// needs no world.

const { parseTemplateID } = require("./contentIds");
// Stock modules are read through the named mod API (a mod file never imports engine paths
// directly; modApi.test.js), and every dependency can still be injected through the optional
// last argument, so a test needs no world.
const engine = require("../../modApi");

const LU_MISSION_SOURCE = "lu_missions_gen";
const WAKE_RANGE_M = 20_000;
// setBehaviorOverrides REPLACES the whole override object, so the passive fields the spawn set must be
// restated next to the aggressive ones. Reads the effective override layer only (never the base
// behaviorProfile, which is the aggressive pirate posture even while the hull is passive).
const ARM_OVERRIDES = Object.freeze({
  autoAggro: true,
  autoAggroTargetClasses: ["player"],
  autoActivateWeapons: true,
  allowFriendlyNpcTargets: false,
  returnToHomeWhenIdle: false,
  targetPreference: "preferredTargetThenNearestPlayer",
});

function toPositiveInt(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : fallback;
}

function positionOf(entity) {
  const position = entity && entity.position;
  return position && typeof position === "object" ? position : null;
}

function isPlayerShip(entity) {
  // The site pass's own player rule (dungeonUniverseSiteService anyPlayerShipWithinRange).
  return Boolean(entity) && entity.kind === "ship" &&
    (toPositiveInt(entity.charID, 0) > 0 || toPositiveInt(entity.characterID, 0) > 0);
}

function distanceSquared(a, b) {
  const dx = (Number(a.x) || 0) - (Number(b.x) || 0);
  const dy = (Number(a.y) || 0) - (Number(b.y) || 0);
  const dz = (Number(a.z) || 0) - (Number(b.z) || 0);
  return (dx * dx) + (dy * dy) + (dz * dz);
}

function playerPositions(scene) {
  const positions = [];
  if (!scene || !(scene.dynamicEntities instanceof Map)) return positions;
  for (const entity of scene.dynamicEntities.values()) {
    if (!isPlayerShip(entity)) continue;
    const position = positionOf(entity);
    if (position) positions.push(position);
  }
  return positions;
}

function nearestRange(position, players) {
  let nearest = Infinity;
  for (const player of players) {
    const squared = distanceSquared(position, player);
    if (squared < nearest) nearest = squared;
  }
  return Math.sqrt(nearest);
}

function encounterStateOf(instance, planKey) {
  const states = instance && instance.spawnState && instance.spawnState.encounterStatesByKey;
  const state = states && typeof states === "object" && planKey ? states[planKey] : null;
  return state && typeof state === "object" ? state : null;
}

function groupMapOf(state) {
  const groups = state && state.spawnedGroupByEntityID;
  return groups && typeof groups === "object" ? groups : null;
}

function attackerOwnerIDOf(attacker) {
  return toPositiveInt(attacker && attacker.ownerID, 0) ||
    toPositiveInt(attacker && attacker.pilotCharacterID, 0) ||
    toPositiveInt(attacker && attacker.characterID, 0);
}

function defaultApi() {
  const behavior = engine.npcBehaviorLoop;
  return {
    getControllerByEntityID: engine.npcService.getControllerByEntityID,
    normalizeBehaviorOverrides: behavior.normalizeBehaviorOverrides,
    setBehaviorOverrides: behavior.setBehaviorOverrides,
    noteIncomingAggression: behavior.noteIncomingAggression,
  };
}

function mergeApi(overrides) {
  const supplied = overrides && typeof overrides === "object" ? overrides : {};
  if (typeof supplied.getControllerByEntityID === "function" &&
      typeof supplied.normalizeBehaviorOverrides === "function" &&
      typeof supplied.setBehaviorOverrides === "function" &&
      typeof supplied.noteIncomingAggression === "function") return { ...supplied };
  return { ...defaultApi(), ...supplied };
}

function logWarn(line) {
  try {
    require("../../utils/logger").warn(line);
  } catch (_error) {
    // Logging must never break the site pass or a damage call.
  }
}

// Arms every live member of one group. `attacker` (an entity) is set on a hit wake and seeds the threat
// memory of each woken ship; `rangeM` is recorded on a presence wake. Returns the number armed.
function armGroup(instance, planKey, groupIndex, attacker, nowMs, api, rangeM) {
  const state = encounterStateOf(instance, planKey);
  const groups = groupMapOf(state);
  if (!groups) return 0;
  const entityIDs = state && Array.isArray(state.spawnedEntityIDs) ? state.spawnedEntityIDs : [];
  let armed = 0;
  for (const entityID of entityIDs) {
    if (groups[entityID] !== groupIndex) continue;
    const controller = api.getControllerByEntityID(entityID);
    if (!controller) continue;
    const effective = api.normalizeBehaviorOverrides(controller.behaviorOverrides || {});
    if (effective.autoAggro === true) continue;
    api.setBehaviorOverrides(entityID, ARM_OVERRIDES);
    if (attacker) {
      api.noteIncomingAggression(entityID, attacker.itemID, nowMs, {
        attackerOwnerID: attackerOwnerIDOf(attacker),
      });
    }
    armed += 1;
  }
  if (armed > 0) {
    logWarn(`[LuMissions] passive group woken instance=${instance.instanceID} encounter=${planKey} ` +
      `group=${groupIndex} ships=${armed} by=${attacker ? "hit" : "presence"}` +
      (Number.isFinite(rangeM) ? ` range=${Math.round(rangeM)}` : ""));
  }
  return armed;
}

// The 1 s site pass: wake the group of every spawned ship that entered WAKE_RANGE_M of a player ship.
function tickSite(scene, instance, template, populationHints, nowMs, apiOverrides) {
  if (!template || template.source !== LU_MISSION_SOURCE) return 0;
  if (!instance || !(scene && scene.dynamicEntities instanceof Map)) return 0;
  const players = playerPositions(scene);
  if (players.length <= 0) return 0;
  const plans = populationHints && Array.isArray(populationHints.encounters) ? populationHints.encounters : [];
  let armed = 0;
  for (const plan of plans) {
    const entries = plan && Array.isArray(plan.spawnEntries) ? plan.spawnEntries : null;
    if (!entries || !entries.some((entry) => entry && entry.luPassive === true)) continue;
    const state = encounterStateOf(instance, plan.key);
    // A later/timer wave has no state until it spawns: no snapshot, nothing to wake yet.
    if (!state || !(toPositiveInt(state.spawnedAtMs, 0) > 0)) continue;
    const groups = groupMapOf(state);
    if (!groups) continue;
    const nearGroups = new Map(); // groupIndex -> nearest ship distance
    let ungrouped = 0;
    for (const entityID of Array.isArray(state.spawnedEntityIDs) ? state.spawnedEntityIDs : []) {
      const entity = scene.dynamicEntities.get(entityID);
      const position = positionOf(entity);
      if (!position) continue;
      const range = nearestRange(position, players);
      if (range > WAKE_RANGE_M) continue;
      const group = groups[entityID];
      if (!Number.isInteger(group)) { ungrouped += 1; continue; }
      const known = nearGroups.get(group);
      if (known === undefined || range < known) nearGroups.set(group, range);
    }
    if (ungrouped > 0) {
      logWarn(`[LuMissions] passive wake: ${ungrouped} spawned ship(s) without a group record ` +
        `instance=${instance.instanceID} encounter=${plan.key}`);
    }
    if (nearGroups.size <= 0) continue;
    const api = apiOverrides ? mergeApi(apiOverrides) : defaultApi();
    for (const [group, range] of nearGroups) {
      armed += armGroup(instance, plan.key, group, null,
        Number.isFinite(nowMs) ? nowMs : Date.now(), api, range);
    }
  }
  return armed;
}

// A hit on an LU mission NPC or on the objective structure it guards wakes that group. Called from
// npcService before noteIncomingAggression can early-return on a passive controller.
function wakeEncounter(targetEntity, attackerEntity, now, deps) {
  if (!targetEntity || typeof targetEntity !== "object") return 0;
  const instanceID = toPositiveInt(targetEntity.dungeonSiteInstanceID, 0);
  if (instanceID <= 0) return 0;
  const encounterKey = String(targetEntity.dungeonEncounterKey || "");
  if (!encounterKey) return 0;
  const getInstance = deps && typeof deps.getInstanceReadOnly === "function"
    ? deps.getInstanceReadOnly
    : engine.dungeonRuntime.getInstanceReadOnly;
  const instance = getInstance(instanceID);
  if (!instance) return 0;
  // Cheap LU-combat check on the template ID: building the template per damage event would
  // structuredClone the whole mission template on every hit (review F1).
  const parsed = parseTemplateID(instance.templateID);
  if (!parsed || parsed.kind !== "combat") return 0;
  let planKey;
  let group;
  if (targetEntity.kind === "siteKillableStructure") {
    // The structure stores the plan key alone and stands at its wave's first group's centre.
    planKey = encounterKey;
    group = 0;
  } else {
    // Native NPC scope key: instance:<instanceID>:<planKey>.
    const prefix = `instance:${instanceID}:`;
    if (!encounterKey.startsWith(prefix)) return 0;
    planKey = encounterKey.slice(prefix.length);
    const groups = groupMapOf(encounterStateOf(instance, planKey));
    const recorded = groups ? groups[targetEntity.itemID] : undefined;
    // An NPC with no recorded group is not woken: never arm a group we cannot name.
    if (!Number.isInteger(recorded)) return 0;
    group = recorded;
  }
  const attacker = attackerEntity && toPositiveInt(attackerEntity.itemID, 0) > 0 ? attackerEntity : null;
  const nowMs = Number.isFinite(now) ? now : Date.now();
  return armGroup(instance, planKey, group, attacker, nowMs, deps ? mergeApi(deps) : defaultApi());
}

module.exports = { WAKE_RANGE_M, ARM_OVERRIDES, tickSite, wakeEncounter };
