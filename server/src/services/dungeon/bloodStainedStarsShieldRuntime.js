"use strict";

const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");

// Hunting the Lieutenants completes after the first captured shot at the
// residential module. The capture brackets its shield from full to empty; it
// does not reveal the server's numeric threshold. Any shield damage is an
// explicit emulator policy, bound to this one native mission and structure.
function contract(template) {
  const policy = template?.bloodStainedStars;
  const objective = policy?.shieldObjective;
  return template?.templateID === "client-dungeon:3695" && template.sourceDungeonID === 3695 &&
    policy?.version === 1 && policy.epicArcID === 29 && policy.missionID === 14394 &&
    template.requiresMechanics?.includes("blood-stained-stars-shield-v1") &&
    template.populationHints?.completion?.completeObjectiveOnEncounterClear === false &&
    objective?.target?.typeID === 17395 && objective.target.dunObjectID === 939432 &&
    typeof objective.target.roomKey === "string" && objective.target.roomKey.startsWith("room:") &&
    objective.shieldBelow === 1 ? objective : null;
}

function tick(scene, input, template, nowMs, destroyedTarget = null) {
  const policy = contract(template);
  if (!policy || !["seeded", "active", "paused"].includes(input.lifecycleState) ||
      Number(input.solarSystemID) !== Number(scene.systemID)) return false;
  const characterID = Number(input.ownership?.missionOwnerCharacterID || input.ownership?.characterID);
  const agentID = Number(input.metadata?.missionAgentID || input.ownership?.agentID);
  const missions = require("../agent/agentMissionRuntime");
  const mission = missions.getMissionRecord(characterID, agentID);
  if (!(characterID > 0) || mission?.runtimeStatus !== "accepted" || mission.contentID !== 14394 ||
      Number(mission.dungeonInstanceID) !== Number(input.instanceID) || !(mission.missionSequence > 0)) return false;
  const players = scene.getDynamicEntities?.() || [];
  const owner = players.find(entity => Number(entity.characterID || entity.pilotCharacterID) === characterID &&
    Number(entity.dungeonCurrentInstanceID) === Number(input.instanceID) &&
    entity.dungeonCurrentRoomKey === policy.target.roomKey && entity.session &&
    resolveSessionCharacterID(entity.session) === characterID &&
    !entity.session.stationid && !entity.session.stationID);
  if (!owner) return false;
  const candidates = destroyedTarget ? [destroyedTarget] : [...(scene.staticEntities || []), ...players];
  const targets = candidates.filter(entity => Number(entity.dungeonSiteInstanceID) === Number(input.instanceID) &&
    Number(entity.typeID) === policy.target.typeID &&
    Number(entity.dungeonSourceObjectID || entity.dunObjectID) === policy.target.dunObjectID &&
    (destroyedTarget || scene.getEntityByID(entity.itemID) === entity));
  if (targets.length !== 1) return false;
  const shield = targets[0].conditionState?.shieldCharge;
  if (!destroyedTarget && !(typeof shield === "number" && Number.isFinite(shield) && shield >= 0 && shield < policy.shieldBelow)) return false;
  const runtime = require("./dungeonRuntime");
  const current = runtime.getInstance(input.instanceID) || input;
  if (!(current.objectiveSatisfiedAtMs > 0) && !(current.metadata?.objectiveSatisfiedAtMs > 0)) {
    runtime.markInstanceObjectiveSatisfied(input.instanceID, { nowMs, reason: "blood_stained_stars_residential_shield_damaged" });
  }
  if (!current.spawnState?.bloodStainedStarsShield?.completed) {
    runtime.mergeSpawnState(input.instanceID, { bloodStainedStarsShield: { version: 1, missionID: 14394,
      characterID, missionSequence: mission.missionSequence, targetObjectID: 939432, completed: true } },
    { nowMs, durable: true, force: true });
    require("./bloodStainedStarsRemainingRuntime").sendCompletionComms(owner.session, template.bloodStainedStars);
  }
  missions.syncMissionRecordForDungeonInstance(input.instanceID);
  return true;
}

module.exports = { contract, tick };
