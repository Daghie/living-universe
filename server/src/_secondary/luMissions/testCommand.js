"use strict";

// TEST ONLY: `/lumission offer|accept|deliver|complete|status <agentID>` drives one LU mission without a
// game client, so a scripted (Gridcheck) login can prove a supply-mission offer, hand-in and payment on a
// test world. It answers only while EVEJS_TEST_LU_MISSION_SHORTAGE is set (the same test lever that makes
// the shortage); otherwise it refuses and touches nothing. `deliver` creates the mission's cargo in the
// agent station's item hangar, which is why it must never run in a played world: the lever is read through
// testOnlyEnv (testLever.js), so a player install refuses it.
//
// Mission builder v1 (#565): `/lumission clear <agentID>` finishes the private site of any accepted LU mission
// that has one (combat, mining, sample) as if the pilot had done the site: its objective is marked satisfied
// through the stock dungeon runtime. For a combat recover job the mission item is also placed in the agent
// station's item hangar (mining ore is `deliver`'s job). Then `complete` hands in and pays as for any mission
// (Gridcheck rows G1/G2/G3, design section 8). Same lever gate.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const testLever = require("./testLever");
const { parseContentID } = require("./contentIds");

const USAGE = "Usage: /lumission offer|accept|deliver|clear|complete|status <agentID> (test lever only)";

function leverOn() {
  return testLever.lever() !== null;
}

function describe(record) {
  if (!record) return "no mission with this agent";
  const cargo = record.cargo ? `${record.cargo.quantity} x type ${record.cargo.typeID}` : "no cargo";
  const rewards = record.rewards || {};
  return `content=${record.contentID} status=${record.runtimeStatus} mode=${record.objectiveMode} cargo=${cargo} ` +
    `reward=${rewards.isk || 0} bonus=${rewards.bonusIsk || 0} lp=${rewards.loyaltyPoints || 0}`;
}

let lastClearMs = 0;

function createTestCommand({ runtime = engine.agentMissionRuntime, agents = engine.agentAuthority,
  missionAuthority = engine.missionAuthority, itemStore = engine.itemStore, characters = engine.characterState,
  dungeons = engine.dungeonRuntime, isLeverOn = leverOn } = {}) {
  async function run(session, argumentText) {
    if (!isLeverOn()) return "/lumission is a test command: set EVEJS_TEST_LU_MISSION_SHORTAGE (source checkout only) to use it.";
    const [action = "", agentText = ""] = String(argumentText || "").trim().split(/\s+/);
    const characterID = Number(session && (session.characterID || session.charid)) || 0;
    const agentID = Number(agentText) || 0;
    const agent = agentID ? agents.getAgentByID(agentID) : null;
    if (!characterID || !agent) return USAGE;
    const balance = () => Number(characters.getCharacterRecord(characterID)?.balance || 0);
    switch (action.toLowerCase()) {
      case "offer":
        runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_REQUEST);
        return `offer: ${describe(runtime.getMissionRecord(characterID, agentID))}`;
      case "accept":
        // The lever stands in for the pilot sitting at the agent: stock refuses a remote Accept of a mission that
        // hands over cargo (courier/supply), so pass a session at the agent's location (a gridcheck session is
        // not docked there, and the accept would silently return the offer again).
        runtime.doAgentAction(characterID, agentID, runtime.AGENT_DIALOGUE_ACTION_TOKEN_ACCEPT, {
          session: { ...session, stationid: agent.stationID, locationid: agent.solarSystemID },
        });
        return `accept: ${describe(runtime.getMissionRecord(characterID, agentID))}`;
      case "status":
        return `status: ${describe(runtime.getMissionRecord(characterID, agentID))}`;
      case "deliver": {
        const record = runtime.getMissionRecord(characterID, agentID);
        if (!record || !missionAuthority.isLuExternalMissionID(record.contentID) || !record.cargo ||
            record.runtimeStatus !== "accepted") {
          return "deliver: only an accepted LU mission with cargo";
        }
        const stationID = Number(record.dropoffLocation && record.dropoffLocation.locationID) || agent.stationID;
        const result = itemStore.grantItemsToOwnerLocation(characterID, stationID, itemStore.ITEM_FLAGS.HANGAR,
          [{ itemType: record.cargo.typeID, quantity: record.cargo.quantity }]);
        return result && result.success
          ? `deliver: ${record.cargo.quantity} x type ${record.cargo.typeID} placed in your hangar at ${stationID}`
          : `deliver: failed ${result && result.errorMsg}`;
      }
      case "clear": {
        const record = runtime.getMissionRecord(characterID, agentID);
        if (!record || !missionAuthority.isLuExternalMissionID(record.contentID) || record.runtimeStatus !== "accepted") {
          return "clear: only an accepted LU mission with a site";
        }
        const instanceID = Number(record.dungeonInstanceID) || 0;
        if (!instanceID) return "clear: this mission has no site (or it does not exist yet)";
        // The runtime keeps the first satisfied time: only a call that sets it hands the recover item over, so repeated
        // /lumission clear calls cannot print the item again (first-pass nit 7).
        const nowMs = Math.max(Date.now(), lastClearMs + 1); // strictly newer than any earlier call, so a repeat is told apart
        lastClearMs = nowMs;
        const marked = dungeons.markInstanceObjectiveSatisfied(instanceID, { reason: "lumission-clear", nowMs });
        if (!marked) return `clear: site ${instanceID} could not be cleared`;
        if (Number(marked.objectiveSatisfiedAtMs) !== nowMs) return `clear: site ${instanceID} was already cleared`;
        // A combat recover job's item is the kill mission's objective (the record's cargo is not set for it).
        const parsed = parseContentID(record.contentID);
        const kill = parsed && parsed.kind === "combat" ? (missionAuthority.getMissionByID(record.contentID) || {}).killMission : null;
        const item = kill && Number(kill.objectiveTypeID) > 0
          ? { typeID: Number(kill.objectiveTypeID), quantity: Number(kill.objectiveQuantity) || 1 } : null;
        if (item) {
          const result = itemStore.grantItemsToOwnerLocation(characterID, agent.stationID, itemStore.ITEM_FLAGS.HANGAR,
            [{ itemType: item.typeID, quantity: item.quantity }]);
          if (!(result && result.success)) return `clear: site cleared, item grant failed ${result && result.errorMsg}`;
          return `clear: site ${instanceID} cleared; ${item.quantity} x type ${item.typeID} placed in your hangar at ${agent.stationID}`;
        }
        return `clear: site ${instanceID} cleared`;
      }
      case "complete": {
        const record = runtime.getMissionRecord(characterID, agentID);
        const rewards = (record && record.rewards) || {};
        const before = balance();
        const result = await runtime.completeMission(characterID, agent);
        if (!(result && result.success)) return `complete: refused ${result && result.errorMsg}`;
        // The reward saga credits the wallet a moment after completion returns: wait briefly for it.
        let gained = balance() - before;
        for (let tries = 0; gained === 0 && tries < 20; tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          gained = balance() - before;
        }
        return `complete: done, reward=${rewards.isk || 0} bonus=${rewards.bonusIsk || 0} lp=${rewards.loyaltyPoints || 0}, ` +
          `wallet +${gained} ISK${gained === 0 ? " (credit still pending; check the wallet)" : ""}`;
      }
      default:
        return USAGE;
    }
  }
  return { run };
}

let shared = null;
function run(session, argumentText) {
  shared ||= createTestCommand();
  return shared.run(session, argumentText);
}

module.exports = { USAGE, leverOn, createTestCommand, run };
