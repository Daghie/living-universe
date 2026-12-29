"use strict";

// Port 261223.2: stock repairs the saved missions at EVERY start (bootstrap.js: reconcileSavedMissionState, before the
// scheduler) and deletes the "retired" ones, bookmarks included. By then LU's missions are registered (the secondary
// services load earlier), and an LU combat mission looks exactly like a retired one: kind encounter, no script, no
// chain, not its agent's own. One line keeps them: missionAuthority.isRetiredOrdinaryEncounterMissionForAgent answers
// "no" for an LU ID (_secondary/luMissions/externalMissionContent.js). Without it the first row below is red.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const needsReference = {
  skip: reference.available && reference.linked.includes("missionAuthority") && reference.linked.includes("dungeonAuthority")
    ? false
    : reference.reason || "mission or dungeon reference table absent",
};

const missionAuthority = require("../src/services/agent/missionAuthority");
const missionState = require("../src/services/agent/missionRuntimeState");
const runtime = require("../src/services/agent/agentMissionRuntime");
const content = require("../src/_secondary/luMissions/content");
const templateRegistry = require("../src/_secondary/luMissions/templateRegistry");
const { SHELL_SOURCE } = require("../src/_secondary/luMissions/framework");

const CONTROL_AGENT_ID = 3990490;
const quiet = { info() {}, warn() {}, error() {}, err() {} };

function savedMission(agentID, missionSequence, contentID, missionKind, missionTemplateID) {
  return {
    missionSequence, agentID, contentID, missionTemplateID, missionKind,
    missionTypeLabel: "UI/Agents/MissionTypes/Encounter", missionTitle: `LU - ${contentID}`,
    runtimeStatus: "accepted", placeholder: false,
    objectiveMode: missionKind === "courier" ? "transport" : "dungeon",
    offeredAtFileTime: missionState.currentFileTimeString(), acceptedAtFileTime: missionState.currentFileTimeString(),
    expiresAtFileTime: missionState.futureFileTimeString(24 * 60 * 60 * 1000), lastUpdatedAtMs: Date.now(),
    dungeonTemplateID: missionKind === "courier" ? "" : missionTemplateID,
    // An item that lies in a wreck: LU's own fields of the saved mission.
    cargo: { typeID: 34, quantity: 1, volume: 0.01, hasCargo: false, granted: true,
      placedInWreckID: 980402000001, placedWreckItemID: 980402000002, placedAtMs: 1000 },
    rewards: { isk: 1000, bonusIsk: 0, loyaltyPoints: 0, itemRewards: [], bonusItemRewards: [] },
  };
}

// The pilot as an LU 1.0.2 world saved them: one running LU mission per kind, LU's chain progress, and one mission of
// stock's own retired ID range (900,000,000), which the repair must delete: it proves that the repair ran.
function savePilot(characterID, missions) {
  const saved = missionState.mutateCharacterState(characterID, (characterState) => {
    missions.forEach((mission, index) => {
      const agentID = 3990401 + index;
      characterState.missionsByAgentID[String(agentID)] =
        savedMission(agentID, index + 1, mission.missionID, mission.missionKind, mission.missionTemplateID);
    });
    characterState.missionsByAgentID[String(CONTROL_AGENT_ID)] =
      savedMission(CONTROL_AGENT_ID, missions.length + 1, 900000001, "encounter", "mission:900000001");
    characterState.luMissionChainProgressByAgentID = { 3990401: { note: "kept as saved" } };
    return null;
  });
  assert.equal(saved.success, true);
  return missionState.getCharacterStateSnapshot(characterID);
}

function restartKeeps(characterID, missions) {
  const before = savePilot(characterID, missions);
  assert.ok(before.missionsByAgentID[String(CONTROL_AGENT_ID)], "the control is saved");
  const summary = missionState.reconcileSavedMissionState();
  assert.deepEqual(summary.failedCharacters, []);
  const after = missionState.getCharacterStateSnapshot(characterID);
  assert.equal(after.missionsByAgentID[String(CONTROL_AGENT_ID)], undefined, "the repair ran and deleted the retired control");
  missions.forEach((mission, index) => {
    const agentID = String(3990401 + index);
    assert.deepEqual(after.missionsByAgentID[agentID], before.missionsByAgentID[agentID],
      `LU ${mission.missionKind} mission ${mission.missionID} is kept field by field`);
    assert.equal(after.missionsByAgentID[agentID].cargo.placedInWreckID, 980402000001);
  });
  assert.deepEqual(after.luMissionChainProgressByAgentID, before.luMissionChainProgressByAgentID);
}

test("a running LU mission of a 1.0.2 world survives the start-up repair, LU's missions registered as at a real start", needsReference, (t) => {
  t.after(() => {
    missionAuthority.registerExternalMissions([], {}, SHELL_SOURCE);
    templateRegistry._testing.reset();
  });
  const registered = content.registerContent({ missionAuthority, templateRegistry, log: quiet });
  const byKind = new Map();
  for (const missionID of registered.accepted) {
    const mission = missionAuthority.getMissionByID(missionID);
    if (!byKind.has(mission.missionKind)) byKind.set(mission.missionKind, { missionID, missionKind: mission.missionKind,
      missionTemplateID: mission.missionTemplateID || `mission:${missionID}` });
  }
  for (const kind of ["encounter", "mining", "courier"]) assert.ok(byKind.has(kind), `an LU ${kind} mission is registered`);
  const missions = [...byKind.values()];
  restartKeeps(140000951, missions);
  // The second start-up step, for missions whose content is gone (bootstrap.js, after the scheduler).
  assert.equal(runtime.reconcileUnavailableContentPackMissions().retired, 0);
  for (let index = 0; index < missions.length; index += 1) {
    assert.ok(runtime.getMissionRecord(140000951, 3990401 + index), `${missions[index].missionKind} still held`);
  }
});

test("it also survives when LU's missions are not registered yet", needsReference, () => {
  assert.equal(missionAuthority.getMissionByID(910200001), null, "nothing registered");
  restartKeeps(140000952, [{ missionID: 910200001, missionKind: "encounter",
    missionTemplateID: "lu-missions:gen:combat:0:guristas:1" }]);
});
