"use strict";

// These sites advance through the existing scene, inventory and encounter
// owners. Captured mission object identities are reusable; live item IDs are
// obtained only from this attempt's materialized objects.
const { isDeepStrictEqual } = require("node:util");
const DATA = require("../agent/bloodStainedStars.data.json");
const { buildKeyVal } = require("../_shared/serviceHelpers");
const runtime = () => require("./dungeonRuntime");

function withoutTimers(record) {
  const { timers, ...rest } = record;
  return rest;
}

function durableInstance(input) {
  // Ordinary dungeon writes are queued. Fence the accepted attempt and current
  // encounter receipts before a new captured stage may rely on them. The site
  // tick asks several times a second, so write only when the saved record is
  // behind the live one: a forced write is a synchronous database commit.
  const saved = runtime().getPersistedInstance(input.instanceID);
  const live = saved && runtime().getInstance(input.instanceID);
  if (live && isDeepStrictEqual(withoutTimers(saved), withoutTimers(live))) return live;
  return runtime().mergeSpawnState(input.instanceID, {
    bloodStainedStars: saved?.spawnState?.bloodStainedStars || {},
  }, { durable: true, force: true });
}

// Phase-one captures, and the client-layout reconstructions of missions that
// have no recording, use this policy engine. A reconstruction is bound to its
// native arc mission and dungeon exactly as a capture is.
const RECONSTRUCTION_SOURCE = "blood_stained_stars_client_layout_reconstruction";
function boundMission(template, missionID) {
  if (Object.prototype.hasOwnProperty.call(DATA.missionsByID, String(missionID))) return DATA.missionsByID[missionID];
  if (template?.populationHints?.source !== RECONSTRUCTION_SOURCE) return null;
  const native = require("../agent/missionAuthority").getMissionByID(missionID);
  return native?.epicArcID === 29 ? native : null;
}

function contract(template) {
  const policy = template?.populationHints?.bloodStainedStars;
  const mission = policy?.version === 1 ? boundMission(template, policy.missionID) : null;
  return template?._contentPack?.id === "evejs.blood-stained-stars" && policy?.version === 1 &&
    mission && Number(mission.killMission?.dungeonID) === Number(template.sourceDungeonID) ? policy : null;
}

function canSpawnEncounter(input, template, plan) {
  const policy = contract(template);
  if (!policy) return true;
  if (!policy.delivery?.gatedEncounterKeys?.includes(plan.key) && !policy.objectiveAcquiredEncounterKeys?.includes(plan.key)) return true;
  const instance = durableInstance(input);
  if (!instance) return false;
  if (policy.delivery?.gatedEncounterKeys?.includes(plan.key) && !(Number(instance.spawnState?.bloodStainedStars?.deliveredAtMs) > 0)) return false;
  return !policy.objectiveAcquiredEncounterKeys?.includes(plan.key) ||
    Number(instance.objectiveSatisfiedAtMs) > 0 && instance.objectiveSatisfiedReason === "fetch_objective_container_looted";
}

function encounterCleared(instance, key) {
  const state = instance.spawnState?.encounterStatesByKey?.[key];
  return Number(state?.spawnedAtMs) > 0 && Number(state?.completedAtMs) > 0 &&
    Array.isArray(state.remainingEntityIDs) && state.remainingEntityIDs.length === 0;
}

function canMaterializeContainer(input, template, entity) {
  const gates = contract(template)?.containerGates || [];
  const gate = gates.find(rule => rule.containerKey === entity.dungeonSiteContentKey);
  if (!gate) return true;
  const instance = durableInstance(input);
  return Boolean(instance && gate.encounterKeys?.length && gate.encounterKeys.every(key => encounterCleared(instance, key)));
}

function ownerShip(scene, instance) {
  const ownerID = Number(instance.ownership?.missionOwnerCharacterID || instance.ownership?.characterID);
  if (!(ownerID > 0) || Number(scene?.systemID) !== Number(instance.solarSystemID)) return null;
  const entities = typeof scene.getDynamicEntities === "function" ? scene.getDynamicEntities() : [...(scene.dynamicEntities?.values() || [])];
  return entities.find(entity => entity.kind === "ship" && entity.session &&
    Number(entity.session.characterID || entity.characterID || entity.pilotCharacterID) === ownerID &&
    Number(entity.dungeonCurrentInstanceID) === Number(instance.instanceID) &&
    entity.mode !== "WARP" && !entity.warpDestination &&
    (!scene.getEntityByID || scene.getEntityByID(entity.itemID) === entity) &&
    (!scene.sessions || scene.sessions.get(entity.session.clientID) === entity.session));
}

function instanceEntities(scene, instance) {
  const dynamic = typeof scene.getDynamicEntities === "function" ? scene.getDynamicEntities() : [...(scene.dynamicEntities?.values() || [])];
  return [...(scene.staticEntities || []), ...dynamic]
    .filter(entity => Number(entity.dungeonSiteInstanceID) === Number(instance.instanceID));
}

function surfaceDistance(left, right) {
  if (!left?.position || !right?.position) return Infinity;
  return Math.max(0, Math.hypot(left.position.x - right.position.x,
    left.position.y - right.position.y, left.position.z - right.position.z) -
    Math.max(0, Number(left.radius) || 0) - Math.max(0, Number(right.radius) || 0));
}

function deliveryReceived(instance, policy, entities) {
  const destination = entities.find(entity => entity.dungeonMaterializedContainer === true &&
    entity.dungeonSiteContentRole === "mission_delivery" && entity.dungeonSiteContentKey === policy.containerKey &&
    Number(entity.typeID) === Number(policy.containerTypeID) && Number(entity.ownerID) === 500021 &&
    Number(entity.dunObjectID || entity.dungeonSourceObjectID) === Number(policy.containerObjectID));
  if (!destination || ![policy.typeID, policy.quantity].every(value => Number.isSafeInteger(value) && value > 0)) return false;
  // LU port 261115.2 (persistence review 4a-2): the site tick calls this on every
  // tick while the owner ship is in the delivery room, and the durable check
  // fences the whole items table. Count the live container rows first; the
  // fence runs only once enough units are in, on the delivery tick.
  const live = require("../inventory/itemStore").listContainerItems(500021, destination.itemID, 0, [policy.typeID])
    .reduce((sum, row) => sum + Math.max(0, Math.trunc(Number(row.quantity) || 0)), 0);
  if (live < policy.quantity) return false;
  const custody = require("../inventory/missionRescueCargo").getDurableDeliveryQuantity(500021, destination.itemID, policy.typeID);
  return custody.success === true && custody.durable === true && custody.quantity >= policy.quantity;
}

function transmissionReady(message, ship, state, instance) {
  if (message.roomKey && message.roomKey !== ship.dungeonCurrentRoomKey) return false;
  if (message.condition === "delivery") return Number(state.deliveredAtMs) > 0;
  if (message.condition === "approach") return Number(state.approachedAtMs) > 0;
  if (message.condition === "encounter_spawned") return Number(instance.spawnState?.encounterStatesByKey?.[message.encounterKey]?.spawnedAtMs) > 0;
  if (message.condition === "encounter_cleared") return encounterCleared(instance, message.encounterKey);
  return message.condition === "room_entry";
}

function tick(scene, input, suppliedNowMs) {
  const template = input && require("./dungeonAuthority").getTemplateByID(input.templateID);
  const policy = contract(template);
  if (!policy || !["seeded", "active", "paused"].includes(input.lifecycleState)) return false;
  const ship = ownerShip(scene, input);
  if (!ship) return false;
  const nowMs = Math.max(1, Number(suppliedNowMs) || Date.now());
  require("./epicSceneActions").companions(scene, input, policy.companions, nowMs);
  let instance = durableInstance(input);
  const previous = instance.spawnState?.bloodStainedStars || {}, state = { ...previous };
  const entities = instanceEntities(scene, instance);
  const approach = policy.approach;
  if (approach && !state.approachedAtMs && ship.dungeonCurrentRoomKey === approach.roomKey) {
    const target = entities.find(entity => Number(entity.dunObjectID || entity.dungeonSourceObjectID) === Number(approach.targetObjectID));
    if (target && surfaceDistance(ship, target) <= Number(approach.rangeMeters)) state.approachedAtMs = nowMs;
  }
  if (policy.delivery && !state.deliveredAtMs && ship.dungeonCurrentRoomKey === policy.delivery.roomKey &&
      deliveryReceived(instance, policy.delivery, entities)) state.deliveredAtMs = nowMs;
  const complete = approach && state.approachedAtMs || policy.delivery?.completeObjective === true && state.deliveredAtMs;
  if (complete) state.completedAtMs ||= nowMs;
  if (!isDeepStrictEqual(state, previous) ||
      !isDeepStrictEqual(runtime().getInstance(instance.instanceID)?.spawnState?.bloodStainedStars || {}, previous)) {
    instance = runtime().mergeSpawnState(instance.instanceID, { bloodStainedStars: state }, { nowMs, durable: true, force: true });
  }
  if (complete && !instance.objectiveSatisfiedAtMs) {
    runtime().markInstanceObjectiveSatisfied(instance.instanceID, { nowMs, reason: "blood_stained_stars_captured_action" });
    instance = runtime().getInstance(instance.instanceID) || instance;
  }
  // Persist the notification receipt only after a successful send. A failed
  // connection leaves the same stage ready for the owner's next scene tick.
  for (const [index, message] of (policy.transmissions || []).entries()) {
    const key = message.key || `transmission:${index}`;
    if (state.transmissionsSent?.[key] || !transmissionReady(message, ship, state, instance) ||
        typeof ship.session.sendNotification !== "function") continue;
    ship.session.sendNotification("OnIncomingTransmission", "shipid", [buildKeyVal([
      ["header", message.headerID || message.header || ""], ["text", message.textID || message.text || ""], ["icon", message.icon || ""],
    ]), true]);
    state.transmissionsSent = { ...state.transmissionsSent, [key]: nowMs };
    instance = runtime().mergeSpawnState(instance.instanceID, { bloodStainedStars: state }, { nowMs, durable: true, force: true });
  }
  for (const [index, message] of (policy.messages || []).entries()) {
    const key = message.key || `message:${index}`;
    if (state.messagesSent?.[key] || !transmissionReady(message, ship, state, instance) ||
        typeof ship.session.sendNotification !== "function") continue;
    ship.session.sendNotification("OnDungeonTriggerMessage", message.idType || "charid",
      [Number(message.messageType), Number(message.messageID)]);
    state.messagesSent = { ...state.messagesSent, [key]: nowMs };
    instance = runtime().mergeSpawnState(instance.instanceID, { bloodStainedStars: state }, { nowMs, durable: true, force: true });
  }
  return true;
}

module.exports = { contract, canSpawnEncounter, canMaterializeContainer, encounterCleared, ownerShip, surfaceDistance, deliveryReceived, transmissionReady, tick };
