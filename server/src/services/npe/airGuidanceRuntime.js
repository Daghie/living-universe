"use strict";

const characters = require("../character/characterState");
const inventory = require("../inventory/itemStore");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");

// The native navigation lesson selects a nearby type-12 career agent. A pilot
// may choose another career station; the server verifies the actual arrival.
function careerStations() {
  return [...new Set(require("../agent/agentAuthority").listAgents()
    .filter(agent => Number(agent.agentTypeID) === 12)
    .map(agent => Number(agent.stationID)).filter(Boolean))];
}
function atCareerStation(session) {
  const characterID = resolveSessionCharacterID(session);
  const record = characters.getCharacterRecord(characterID), ship = characters.getActiveShipRecord(characterID);
  return Boolean(record && ship?.ownerID === characterID && !inventory.isCapsuleTypeID(ship.typeID)
    && !session._space && Number(session.stationid || session.stationID) === Number(record.stationID)
    && ship.locationID === record.stationID && careerStations().includes(record.stationID));
}
// Step 2.5.01 (client graph 683, 24.02) waits for the first milestone of one of the five career
// agent achievements (nodegraph/client/conditions/achievement.py IsAnyCareerAgentMissionCompleted,
// NPE_CAREER_ACHIEVEMENTS: Enforcer, Explorer, Soldier of Fortune and the two Industrialist
// agents), then for no achievement reward left to claim (HasUnclaimedAchievementReward, negated),
// then for the Achievements window to close. Nothing in chapter 2.5 asks where the pilot is: a
// reward claimed in space completes the step there. The 24.01 version of the step read the AIR
// career goals and their claims; 24.02 has no career goal window to claim them in.
const CAREER_AGENT_ACHIEVEMENT_IDS = Object.freeze([
  "80474e8d-36c4-592f-b4c2-874f141a1ce9", // Explorer Career (acp_explorer_agent_i)
  "51a40e9c-6ed0-5444-81b1-2df54cf89624", // Enforcer Career (acp_enforcer_agent_i)
  "4d02e982-1743-5817-8fa1-dd62b93336b9", // Entrepreneur Career (acp_industrialist_agent_i)
  "97d4a68e-e8e8-5f5e-8ba9-4fde4af94044", // Producer Career (acp_industrialist_agent_ii)
  "03291629-f2db-5598-adb7-4254fa2f3ce6", // Soldier Career (acp_sof_agent_i)
]);
function hasCareerAgentAchievementMilestone(characterID) {
  const achievements = require("../achievement/achievementState");
  return CAREER_AGENT_ACHIEVEMENT_IDS.some(achievementID => Object.keys(
    achievements.getAchievementState(characterID, achievementID)?.reachedMilestonesById || {}).length > 0);
}
function agentIntroductionDone(session) {
  const characterID = resolveSessionCharacterID(session);
  if (!characterID) return false;
  if (hasCareerAgentAchievementMilestone(characterID)) return true;
  const missions = require("../agent/missionRuntimeState").getCharacterStateSnapshot(characterID);
  const authority = require("../agent/agentAuthority"), runtime = require("../agent/agentMissionRuntime");
  if (Object.keys(missions?.missionsByAgentID || {}).some(agentID => Number(authority.getAgentByID(Number(agentID))?.agentTypeID) === 12
      && runtime.getMissionRecord(characterID, Number(agentID))?.runtimeStatus === "accepted")) return true;
  return atCareerStation(session);
}
function acpRewardReminderDone(session) {
  const characterID = resolveSessionCharacterID(session);
  if (!characterID || !hasCareerAgentAchievementMilestone(characterID)) return false;
  const achievements = require("../achievement/achievementState");
  // The client counts the unclaimed rewards of the reward list the gateway serves.
  return achievements.getUnclaimedRewardSources(characterID).length === 0;
}
function register(graphs) {
  graphs.registerAtom(4, 290, async ({ root, session, parameters }) => {
    if (root.ownerKey !== "air" || root.graphID !== 715 || root.activeTask !== "2.5.03_handoff"
        || resolveSessionCharacterID(session) !== root.characterID || Number(parameters.character_id) !== root.characterID)
      throw require("../nodegraph/nodeGraphCompiler").graphError("AIR_COMPLETION_GRAPH_FORBIDDEN");
    const state = characters.getCharacterRecord(root.characterID).authoredAirTutorial;
    const result = await require("./tutorialRuntime").markCharacterTutorialCompleted(root.characterID, { rootID: root.instanceID, runID: state.runID });
    if (!result.success) throw require("../nodegraph/nodeGraphCompiler").graphError("AIR_COMPLETION_FLUSH_FAILED", result.errorMsg);
    if (!result.duplicate && !session.socket?.destroyed)
      session.sendNotification("OnAirNpeStateChanged", "charid", [root.characterID, 2]);
    return {};
  }, ({ graphID, ownerKey }) => ownerKey === "air" && graphID === 715);
}
module.exports = { careerStations, atCareerStation, agentIntroductionDone, acpRewardReminderDone, CAREER_AGENT_ACHIEVEMENT_IDS, register };
