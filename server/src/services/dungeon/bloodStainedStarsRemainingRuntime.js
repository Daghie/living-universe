"use strict";

// Captured arc handovers, including Dagan, use narrow NPC inventory ports.
// The accepted command and custody receipt survive an interrupted response or
// a replacement scene ball.
const { isDeepStrictEqual } = require("node:util");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");
const items = require("../inventory/itemStore");
const custody = require("../inventory/itemCustody");
const log = require("../../utils/logger");
const FINAL_MISSIONS = new Set([14467, 14468, 14469, 14470]);
const positive = value => Number.isSafeInteger(value) && value > 0;
const runtime = () => require("./dungeonRuntime");

// Every site tick and NPC container move reaches these lookups. Copy the
// template only when it carries this arc's policy: one copy of a large mission
// template takes milliseconds.
function arcTemplate(templateID) {
  const authority = require("./dungeonAuthority");
  return authority.getTemplateByIDReadOnly(templateID)?.bloodStainedStars
    ? authority.getTemplateByID(templateID)
    : null;
}

function contract(template) {
  const policy = template?.bloodStainedStars, delivery = policy?.delivery;
  if (policy?.version !== 1 || policy.epicArcID !== 29 || !Array.isArray(template.requiresMechanics) ||
      !template.requiresMechanics.includes("blood-stained-stars-delivery-v1") ||
      ![delivery?.containerObjectID, delivery?.containerTypeID, delivery?.itemTypeID, delivery?.quantity, delivery?.ownerID].every(positive) ||
      delivery.completeOnDelivery !== undefined && typeof delivery.completeOnDelivery !== "boolean" ||
      template.populationHints?.completion?.completeObjectiveOnEncounterClear !== false) return null;
  if (Number(template.sourceDungeonID) === 3758 && !policy.missionID) {
    return delivery.containerObjectID === 945266 && delivery.containerTypeID === 30899 && delivery.itemTypeID === 30827 &&
      delivery.quantity === 1 && delivery.ownerID === 500021 ? { ...delivery, missionID: null } : null;
  }
  const native = positive(policy.missionID) && require("../agent/missionAuthority").getMissionByID(policy.missionID);
  return native?.epicArcID === 29 && Number(native.killMission?.dungeonID) === Number(template.sourceDungeonID)
    ? { ...delivery, missionID: policy.missionID } : null;
}

function missionFor(instance, expectedMissionID = null) {
  const characterID = Number(instance?.ownership?.missionOwnerCharacterID || instance?.ownership?.characterID);
  const agentID = Number(instance?.metadata?.missionAgentID || instance?.ownership?.agentID);
  const mission = positive(characterID) && positive(agentID)
    ? require("../agent/agentMissionRuntime").getMissionRecord(characterID, agentID) : null;
  const matchesMission = expectedMissionID === null ? FINAL_MISSIONS.has(Number(mission?.contentID))
    : Number(mission?.contentID) === expectedMissionID;
  return mission?.runtimeStatus === "accepted" && matchesMission &&
    Number(mission.dungeonInstanceID) === Number(instance.instanceID) && positive(Number(mission.missionSequence))
    ? { mission, characterID, agentID } : null;
}

function findReceiver(session, receiverID) {
  const scene = require("../../space/runtime").getSceneForSession(session);
  const entity = scene?.getEntityByID(Number(receiverID));
  if (!entity || !positive(Number(entity.dungeonSiteInstanceID))) return null;
  const instance = runtime().getInstance(entity.dungeonSiteInstanceID);
  const policy = instance && contract(arcTemplate(instance.templateID));
  return policy && Number(entity.typeID) === policy.containerTypeID &&
    Number(entity.dungeonSourceObjectID || entity.dunObjectID) === policy.containerObjectID
    ? { scene, entity, instance, policy } : null;
}

function isReceiver(session, receiverID) { return findReceiver(session, receiverID) !== null; }

function resolveReceiver(session, receiverID) {
  const context = findReceiver(session, receiverID);
  if (!context) return null;
  const { scene, entity, instance } = context;
  const actingID = resolveSessionCharacterID(session), active = missionFor(instance, context.policy.missionID);
  const ship = scene.getEntityByID(Number(session?._space?.shipID || session?.shipID || session?.shipid));
  if (!active || active.characterID !== actingID || !ship || session.stationid || session.stationID ||
      Number(ship.characterID || ship.pilotCharacterID || ship.ownerID) !== actingID ||
      Number(ship.dungeonCurrentInstanceID) !== Number(instance.instanceID) ||
      Number(instance.solarSystemID) !== Number(scene.systemID) || Number(entity.ownerID) !== context.policy.ownerID ||
      !["seeded", "active", "paused"].includes(instance.lifecycleState)) return null;
  const distance = Math.hypot(ship.position?.x - entity.position?.x, ship.position?.y - entity.position?.y,
    ship.position?.z - entity.position?.z) - Math.max(0, Number(ship.radius) || 0) - Math.max(0, Number(entity.radius) || 0);
  if (!Number.isFinite(distance) || distance > 2500) return null;
  return { ...context, ...active, ship };
}

function listReceived(session, receiverID) {
  const context = resolveReceiver(session, receiverID);
  return context ? items.listContainerItems(context.policy.ownerID, Number(receiverID), 0)
    .filter(item => Number(item.typeID) === context.policy.itemTypeID) : [];
}

function receiverItem(session, receiverID) {
  const context = resolveReceiver(session, receiverID);
  if (!context) return null;
  const type = require("../inventory/itemTypeRegistry").resolveItemByTypeID(context.policy.containerTypeID);
  return { itemID: Number(receiverID), typeID: context.policy.containerTypeID, ownerID: context.policy.ownerID, locationID: context.scene.systemID,
    flagID: 0, quantity: 1, stacksize: 1, singleton: 1, groupID: type?.groupID, categoryID: type?.categoryID,
    customInfo: "", itemName: context.entity.itemName || context.entity.slimName || type?.name || "Sisters of EVE" };
}

function identityFor(instance) {
  const policy = contract(arcTemplate(instance.templateID));
  const active = policy && missionFor(instance, policy.missionID);
  if (!active) return null;
  const missionID = Number(active.mission.contentID), missionSequence = Number(active.mission.missionSequence);
  return { instanceID: Number(instance.instanceID), characterID: active.characterID, agentID: active.agentID,
    missionID, missionSequence, receiverObjectID: policy.containerObjectID, receiverOwnerID: policy.ownerID,
    itemTypeID: policy.itemTypeID, quantity: policy.quantity,
    idempotencyKey: `blood-stained-stars-delivery:${instance.instanceID}:${active.characterID}:${missionSequence}:${policy.containerObjectID}` };
}

function matches(intent, identity) {
  const command = intent?.command;
  return intent?.version === 1 && identity && ["instanceID", "characterID", "agentID", "missionID", "missionSequence",
    "receiverObjectID", "receiverOwnerID", "itemTypeID", "quantity", "idempotencyKey"].every(key => intent[key] === identity[key]) &&
    command?.idempotencyKey === identity.idempotencyKey && command.actor === identity.characterID &&
    command.reason === custody.CUSTODY_REASON.INV_BROKER_OWNER_TRANSFER && command.items?.quantity === identity.quantity &&
    command.from?.ownerID === identity.characterID && command.from.flagID === items.ITEM_FLAGS.CARGO_HOLD &&
    command.to?.ownerID === identity.receiverOwnerID && command.to.flagID === 0 &&
    [command.items.itemID, command.from.locationID, command.to.locationID].every(positive);
}

// A refused handover names one cargo item. Once that item has left the
// accepted cargo hold and the transfer left no receipt, the command can never
// commit, so it is dropped and the pilot may hand the cargo over again. While
// the item is still aboard, or a receipt exists, the command stays to resume.
function abandoned(command) {
  const receipt = custody.getCommittedReceipt(command.idempotencyKey);
  if (receipt.success !== true || receipt.ambiguous || receipt.receipt) return false;
  const item = items.findItemById(command.items.itemID);
  if (item && Number(item.ownerID) === command.to.ownerID && Number(item.locationID) === command.to.locationID) return false;
  return !item || Number(item.ownerID) !== command.from.ownerID || Number(item.locationID) !== command.from.locationID ||
    Number(item.flagID) !== command.from.flagID || Number(item.stacksize ?? item.quantity) < command.items.quantity;
}

function reconcileDelivery(input, options = {}) {
  try {
    const identity = identityFor(input);
    if (!identity) return { success: true, delivered: false, changes: [] };
    const saved = runtime().getPersistedInstance(input.instanceID);
    const acknowledged = saved?.spawnState?.bloodStainedStarsDelivery;
    const current = runtime().getInstance(input.instanceID) || input;
    const intent = current.spawnState?.bloodStainedStarsDelivery || acknowledged;
    if (!intent) return { success: true, delivered: false, changes: [] };
    if (!matches(intent, identity)) return { success: false, errorMsg: "BLOOD_STAINED_STARS_DELIVERY_MISMATCH" };
    const template = arcTemplate(input.templateID);
    const policy = contract(template);
    if (matches(acknowledged, identity) && acknowledged.status === "completed" &&
        (policy.completeOnDelivery === false || Number(saved.objectiveSatisfiedAtMs) > 0))
      return { success: true, delivered: true, changes: [] };
    let changes = [], command;
    if (!matches(acknowledged, identity) || acknowledged.status !== "completed") {
      // The site tick retries a pending handover every second; the accepted
      // command is already on disk after the first write.
      const prepared = { ...intent, status: "prepared" };
      if (!isDeepStrictEqual(acknowledged, prepared)) {
        runtime().mergeSpawnState(input.instanceID, { bloodStainedStarsDelivery: prepared }, { durable: true, force: true });
      }
      const result = custody.transfer(intent.command);
      if (!result?.success || result.durable !== true) {
        if (abandoned(intent.command)) {
          runtime().mergeSpawnState(input.instanceID, { bloodStainedStarsDelivery: null }, { durable: true, force: true });
        }
        return { success: false, errorMsg: result?.errorMsg || "BLOOD_STAINED_STARS_DELIVERY_PENDING" };
      }
      changes = result.data?.receipt?.resultData?.changes || result.data?.changes || [];
      command = intent.command;
    }
    if (policy.completeOnDelivery !== false) runtime().markInstanceObjectiveSatisfied(input.instanceID,
      { nowMs: options.nowMs, reason: "blood_stained_stars_cargo_delivered" });
    // This durable write also fences the preceding objective update.
    runtime().mergeSpawnState(input.instanceID, { bloodStainedStarsDelivery: { ...intent, status: "completed",
      deliveredAtMs: intent.deliveredAtMs || options.nowMs || intent.acceptedAtMs || 1 } },
      { durable: true, force: true });
    sendCompletionComms(options.session, template.bloodStainedStars);
    require("../agent/agentMissionRuntime").syncMissionRecordForDungeonInstance(input.instanceID);
    return { success: true, delivered: true, changes, command };
  } catch (error) { return { success: false, errorMsg: error.message || "BLOOD_STAINED_STARS_DELIVERY_PENDING" }; }
}

function currentChanges(result) {
  if (!result.success || !result.changes?.length) return [];
  return result.changes.map(change => {
    const previous = change.item || change.previousData, current = items.findItemById(previous.itemID);
    const visible = current && (Number(current.ownerID) === result.command.actor ||
      Number(current.ownerID) === result.command.to.ownerID && Number(current.locationID) === result.command.to.locationID);
    return { ...change, item: visible ? current : items.buildRemovedItemNotificationState(previous) };
  });
}

function tryDeliver(session, receiverID, item, requestedQuantity) {
  if (!isReceiver(session, receiverID)) return null;
  const reject = { handled: true, success: false, changes: [] };
  try {
    const context = resolveReceiver(session, receiverID);
    if (!context) return reject;
    const identity = identityFor(context.instance);
    if (!identity) return reject;
    const pending = runtime().getInstance(context.instance.instanceID)?.spawnState?.bloodStainedStarsDelivery;
    if (pending && pending.status !== "completed" && matches(pending, identity) && abandoned(pending.command)) {
      runtime().mergeSpawnState(context.instance.instanceID, { bloodStainedStarsDelivery: null }, { durable: true, force: true });
    }
    if (!runtime().getInstance(context.instance.instanceID)?.spawnState?.bloodStainedStarsDelivery) {
      const available = Number(item?.stacksize ?? item?.quantity);
      const quantity = requestedQuantity == null ? available : Number(requestedQuantity);
      if (Number(item?.ownerID) !== context.characterID || Number(item.typeID) !== context.policy.itemTypeID ||
          Number(item.locationID) !== Number(context.ship.itemID) || Number(item.flagID) !== items.ITEM_FLAGS.CARGO_HOLD ||
          quantity !== context.policy.quantity || available < quantity) return reject;
      const command = { items: { itemID: Number(item.itemID), quantity },
        from: custody.custodyRef.ownerLocation(context.characterID, context.ship.itemID, items.ITEM_FLAGS.CARGO_HOLD),
        to: custody.custodyRef.ownerLocation(context.policy.ownerID, Number(receiverID), 0), actor: context.characterID,
        reason: custody.CUSTODY_REASON.INV_BROKER_OWNER_TRANSFER, idempotencyKey: identity.idempotencyKey };
      runtime().mergeSpawnState(context.instance.instanceID,
        { bloodStainedStarsDelivery: { version: 1, ...identity, status: "prepared", command,
          acceptedAtMs: context.scene.getCurrentSessionSimTimeMs?.(session) || context.scene.getCurrentSimTimeMs?.() || 1 } },
        { durable: true, force: true });
    }
    const result = reconcileDelivery(context.instance, { session });
    return { handled: true, success: result.success === true && result.delivered === true,
      changes: currentChanges(result), errorMsg: result.errorMsg };
  } catch (error) { return { ...reject, errorMsg: error.message || "BLOOD_STAINED_STARS_DELIVERY_PENDING" }; }
}

function tick(scene, instance, nowMs) {
  const template = arcTemplate(instance.templateID);
  tickCinematics(scene, instance, template, nowMs);
  const pickup = pickupContract(template);
  if (pickup) return tickPickup(scene, instance, pickup, nowMs);
  if (require("./bloodStainedStarsShieldRuntime").contract(template)) {
    require("./bloodStainedStarsShieldRuntime").tick(scene, instance, template, nowMs);
    return true;
  }
  const objective = objectiveContract(template);
  if (objective) return tickObjective(scene, instance, template, objective, nowMs);
  if (!contract(template)) return true;
  const active = missionFor(instance, template?.bloodStainedStars?.missionID ?? null);
  const session = active && ownerShipInInstance(scene, instance, active.characterID)?.session;
  const result = reconcileDelivery(instance, { nowMs, session });
  const changes = currentChanges(result);
  if (changes.length) for (const session of scene.sessions?.values?.() || []) {
    if (resolveSessionCharacterID(session) === result.command.actor)
      require("../character/characterState").emitItemsChangedBatchForSession(session, changes);
  }
  return result.success;
}

function ownerShipInInstance(scene, instance, characterID) {
  return (scene.getDynamicEntities?.() || []).find(entity =>
    Number(entity.dungeonCurrentInstanceID) === Number(instance.instanceID) &&
    !entity.session?.stationid && !entity.session?.stationID &&
    resolveSessionCharacterID(entity.session) === characterID);
}

function tickCinematics(scene, instance, template, nowMs) {
  const policy = template?.bloodStainedStars;
  if (template?._contentPack?.id !== "evejs.blood-stained-stars" ||
      !policy?.retailCorrection || policy.cinematics?.version !== 1) return;
  const active = missionFor(instance, policy.missionID);
  if (!active) return;
  const owner = ownerShipInInstance(scene, instance, active.characterID);
  const snapshot = runtime().getInstanceReadOnly(instance.instanceID) || instance;
  const admittedHints = snapshot.spawnState?.populationHints;
  if (admittedHints && admittedHints.retailCorrectionVersion !== 1) return;
  require("./epicSceneActions").timeline(scene, snapshot, template, policy.cinematics, owner, nowMs);
}

function sendCompletionComms(session, policy) {
  if (!session?.sendNotification || !policy?.retailCorrection) return;
  try {
    const message = policy.completionDungeonMessage;
    if (message) session.sendNotification("OnDungeonTriggerMessage", "charid", [message.messageType, message.messageID]);
    const agent = policy.completionAgentMessage;
    if (agent) session.sendNotification("OnIncomingAgentMessage", "charid", [agent.agentID, [agent.messageID, null]]);
    const transmission = policy.completionTransmission;
    if (transmission) session.sendNotification("OnIncomingTransmission", "charid", [
      require("./dungeonTrackingRuntime").buildTransmission({
        textID: transmission.text, headerID: transmission.header, icon: transmission.icon,
      }), false,
    ]);
  } catch (error) {
    log.debug(`[BloodStainedStars] completion comms failed for mission ${policy.missionID}: ${error.message}`);
  }
}

function pickupContract(template) {
  const policy = template?.bloodStainedStars, pickup = policy?.pickup;
  return Number(template?.sourceDungeonID) === 3658 && policy?.version === 1 && policy.epicArcID === 29 &&
    policy.missionID === 14130 && Array.isArray(template.requiresMechanics) &&
    template.requiresMechanics.includes("blood-stained-stars-pickup-v1") &&
    template.populationHints?.completion?.completeObjectiveOnEncounterClear === false &&
    pickup?.containerObjectID === 945935 && pickup.containerTypeID === 30785 && pickup.itemTypeID === 30784 &&
    pickup.quantity === 1 ? pickup : null;
}

function tickPickup(scene, input, policy, nowMs) {
  const active = missionFor(input, 14130);
  if (!active || Number(input.solarSystemID) !== Number(scene.systemID) ||
      !["seeded", "active", "paused"].includes(input.lifecycleState)) return true;
  const players = scene.getDynamicEntities?.() || [];
  const ship = players.find(entity => Number(entity.characterID || entity.pilotCharacterID) === active.characterID &&
    Number(entity.dungeonCurrentInstanceID) === Number(input.instanceID) && entity.session &&
    !entity.session.stationid && !entity.session.stationID && resolveSessionCharacterID(entity.session) === active.characterID);
  if (!ship) return true;
  const current = runtime().getInstance(input.instanceID) || input;
  if (!current.spawnState?.bloodStainedStarsPickup?.completed) {
    const sources = players.filter(entity => Number(entity.dungeonSiteInstanceID) === Number(input.instanceID) &&
      entity.dungeonMaterializedContainer === true && Number(entity.typeID) === policy.containerTypeID &&
      Number(entity.dungeonSourceObjectID) === policy.containerObjectID && scene.getEntityByID(entity.itemID) === entity);
    if (sources.length !== 1) return true;
    const source = sources[0], ref = current.spawnState?.contentEntityRefsByKey?.[source.dungeonSiteContentKey];
    const sourceRecord = items.findItemById(source.itemID);
    if (ref?.lootSeeded !== true || Number(ref.itemID) !== Number(source.itemID) ||
        Number(sourceRecord?.typeID) !== policy.containerTypeID ||
        sourceRecord.spaceState?.dungeonMaterializedContainer !== true ||
        Number(sourceRecord.spaceState?.dungeonSiteInstanceID) !== Number(input.instanceID)) return true;
    const count = (ownerID, locationID, flagID = null) => items.listContainerItems(ownerID, locationID, flagID)
      .filter(row => Number(row.typeID) === policy.itemTypeID).reduce((sum, row) => sum + Number(row.quantity || 0), 0);
    if (count(null, source.itemID) !== 0 || count(active.characterID, ship.itemID, items.ITEM_FLAGS.CARGO_HOLD) < policy.quantity) return true;
    runtime().markInstanceObjectiveSatisfied(input.instanceID, { nowMs, reason: "blood_stained_stars_destroyed_ship_looted" });
    runtime().mergeSpawnState(input.instanceID, { bloodStainedStarsPickup: { version: 1, completed: true,
      missionID: 14130, missionSequence: Number(active.mission.missionSequence), characterID: active.characterID,
      sourceObjectID: policy.containerObjectID, sourceItemID: Number(source.itemID) } }, { nowMs, durable: true, force: true });
  }
  require("../agent/agentMissionRuntime").syncMissionRecordForDungeonInstance(input.instanceID);
  return true;
}

function objectiveContract(template) {
  const policy = template?.bloodStainedStars, objective = policy?.objective;
  if (policy?.version !== 1 || policy.epicArcID !== 29 || !positive(policy.missionID) ||
      !Array.isArray(template.requiresMechanics) || !template.requiresMechanics.includes("blood-stained-stars-objectives-v1") ||
      template.populationHints?.completion?.completeObjectiveOnEncounterClear !== false ||
      !["approach", "room_entry"].includes(objective?.kind) || !positive(objective.target?.typeID) ||
      !positive(objective.target.dunObjectID) || typeof objective.target.roomKey !== "string" ||
      !objective.target.roomKey.startsWith("room:") || objective.kind === "approach" && objective.rangeMeters !== 2500) return null;
  const native = require("../agent/missionAuthority").getMissionByID(policy.missionID);
  return native?.epicArcID === 29 && Number(native.killMission?.dungeonID) === Number(template.sourceDungeonID)
    ? objective : null;
}

function tickObjective(scene, input, template, objective, nowMs) {
  const active = missionFor(input, template.bloodStainedStars.missionID);
  if (!active || Number(input.solarSystemID) !== Number(scene.systemID) ||
      !["seeded", "active", "paused"].includes(input.lifecycleState)) return true;
  const ship = (scene.getDynamicEntities?.() || []).find(entity =>
    Number(entity.characterID || entity.pilotCharacterID) === active.characterID &&
    Number(entity.dungeonCurrentInstanceID) === Number(input.instanceID) &&
    entity.dungeonCurrentRoomKey === objective.target.roomKey && entity.session &&
    !entity.session.stationid && !entity.session.stationID && resolveSessionCharacterID(entity.session) === active.characterID);
  if (!ship) return true;
  const targets = [...(scene.staticEntities || []), ...(scene.getDynamicEntities?.() || [])].filter(entity =>
    Number(entity.dungeonSiteInstanceID) === Number(input.instanceID) && Number(entity.typeID) === objective.target.typeID &&
    Number(entity.dungeonSourceObjectID || entity.dunObjectID) === objective.target.dunObjectID &&
    scene.getEntityByID(entity.itemID) === entity);
  if (targets.length !== 1) return true;
  if (objective.kind === "approach") {
    const target = targets[0];
    const distance = Math.hypot(ship.position?.x - target.position?.x, ship.position?.y - target.position?.y,
      ship.position?.z - target.position?.z) - Math.max(0, Number(ship.radius) || 0) - Math.max(0, Number(target.radius) || 0);
    if (!Number.isFinite(distance) || distance > objective.rangeMeters) return true;
  }
  const current = runtime().getInstance(input.instanceID) || input;
  if (!current.spawnState?.bloodStainedStarsObjective?.completed) {
    runtime().markInstanceObjectiveSatisfied(input.instanceID, { nowMs, reason: `blood_stained_stars_${objective.kind}` });
    runtime().mergeSpawnState(input.instanceID, { bloodStainedStarsObjective: { version: 1,
      missionID: Number(active.mission.contentID), missionSequence: Number(active.mission.missionSequence),
      characterID: active.characterID, targetObjectID: objective.target.dunObjectID, completed: true } },
    { nowMs, durable: true, force: true });
    sendCompletionComms(ship.session, template.bloodStainedStars);
  }
  require("../agent/agentMissionRuntime").syncMissionRecordForDungeonInstance(input.instanceID);
  return true;
}

function deliveryEncounterReady(instance, template, plan, nowMs) {
  if (plan.trigger !== "blood_stained_stars_delivery") return true;
  const policy = contract(template), identity = policy && identityFor(instance);
  const receipt = runtime().getPersistedInstance(instance.instanceID)?.spawnState?.bloodStainedStarsDelivery;
  return policy?.completeOnDelivery === false && matches(receipt, identity) && receipt.status === "completed" &&
    Number(nowMs) >= Number(receipt.deliveredAtMs) + Math.max(0, Number(plan.delaySeconds) || 0) * 1000;
}

module.exports = { contract, objectiveContract, pickupContract, isReceiver, resolveReceiver, listReceived, receiverItem, tryDeliver,
  reconcileDelivery, deliveryEncounterReady, sendCompletionComms, tick };
