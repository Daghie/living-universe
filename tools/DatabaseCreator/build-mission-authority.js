"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { sanitizeMissionAuthority, policyViolationCount } = require("./production-mission-policy");
const preferences = require("./setupInputs/overrides/missionPreferences.json");

function readRows(folder, name, select = () => true) {
  const result = new Map();
  // Localization text can contain U+2028. Only LF delimits records in this export.
  const lines = fs.readFileSync(path.join(folder, name + ".jsonl"), "utf8").split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    const { _key, ...record } = JSON.parse(line);
    if (!select(_key)) continue;
    assert.ok(Number.isSafeInteger(_key) && !result.has(_key), `Invalid or repeated ${name} key ${_key}`);
    result.set(_key, record);
  }
  return result;
}

function classifyMission(contentTemplate) {
  const match = /^agent\.missionTemplatizedContent_(Basic|EpicArc|GenericStoryline|Heraldry|Research|Storyline)(AgentInteraction|Courier|Kill|Mining|TalkToAgent|Trade)?Mission$/.exec(contentTemplate);
  assert.ok(match, `Unsupported mission template ${contentTemplate}`);
  const [, flavor, kind] = match;
  const missionKind = { Kill: "encounter", Courier: "courier", Trade: "trade", Mining: "mining",
    AgentInteraction: "agentInteraction", TalkToAgent: "talkToAgent" }[kind] || "trade";
  return {
    missionKind,
    missionFlavor: flavor[0].toLowerCase() + flavor.slice(1),
    isEpicArc: flavor === "EpicArc",
    isHeraldry: flavor === "Heraldry",
    isResearch: flavor === "Research",
    isStoryline: flavor === "Storyline" || flavor === "GenericStoryline",
    isGenericStoryline: flavor === "GenericStoryline",
    isAgentInteraction: kind === "AgentInteraction",
    isTalkToAgent: kind === "TalkToAgent",
  };
}

function rewardEntry(value) {
  return value == null ? null : {
    rewardTypeID: value.rewardTypeID ?? null,
    rewardQuantity: value.rewardQuantity ?? null,
  };
}

function projectMission(missionID, raw, localized) {
  const record = { missionID, ...raw, ...classifyMission(raw.contentTemplate) };
  record.contentTags = raw.contentTags || [];
  record.messages = raw.messages || {};
  record.localizedName = localized(raw.nameID);
  record.localizedMessages = Object.fromEntries(Object.entries(record.messages)
    .map(([key, messageID]) => [key, localized(messageID)]));
  // evemissions.client.data.has_standing_rewards defaults missing values to true.
  assert.ok(raw.hasStandingRewards == null || [0, 1, true, false].includes(raw.hasStandingRewards),
    `Invalid standing reward flag for mission ${missionID}`);
  record.hasStandingRewards = raw.hasStandingRewards == null || Boolean(raw.hasStandingRewards);
  for (const key of ["expirationTime", "agentTypeID", "corporationID", "factionID", "initialAgentGiftTypeID",
    "initialAgentGiftQuantity", "nodeGraphID", "killMission", "courierMission", "clientObjectives", "extraStandings"]) {
    record[key] = raw[key] ?? null;
  }
  record.missionRewards = raw.missionRewards ? {
    reward: rewardEntry(raw.missionRewards.reward),
    bonusReward: rewardEntry(raw.missionRewards.bonusReward),
    bonusTimeInterval: raw.missionRewards.bonusTimeInterval ?? null,
  } : null;
  record.remoteCompletable = null;
  return record;
}

async function buildMissionAuthority(folder, build, generatedAt) {
  const native = await readRows(folder, "missions");
  assert.ok(native.size > 0, "Missing client missions");
  const messageIDs = new Set([...native.values()].flatMap(row => [row.nameID, ...Object.values(row.messages || {})]));
  const localization = await readRows(folder, "localization_fsd_en-us", key => messageIDs.has(key));
  const localized = messageID => {
    const row = localization.get(messageID);
    assert.ok(row && typeof row.text === "string", `Missing mission localization ${messageID}`);
    return { messageID, text: row.text, metadata: row.metadata ?? null, tokens: row.tokens ?? null };
  };
  const missionsByID = Object.fromEntries([...native].map(([id, raw]) => [id, projectMission(id, raw, localized)]));
  const agentIDToMissionIDs = {};
  for (const [arcID, arc] of await readRows(folder, "epicarcs")) {
    for (const [id, node] of Object.entries(arc.missions || {})) {
      const mission = missionsByID[id];
      assert.ok(mission && mission.isEpicArc && !mission.epicArcID, `Invalid arc ${arcID} mission ${id}`);
      const nextMissionIDs = node.nextMissions || [];
      const nextAgentIDs = [...new Set(nextMissionIDs.map(nextID => {
        assert.ok(arc.missions[nextID], `Missing successor ${nextID} in arc ${arcID}`);
        return arc.missions[nextID].agentID;
      }))].sort((a, b) => a - b);
      Object.assign(mission, { epicArcID: arcID, sourceAgentID: node.agentID, nextMissionIDs, nextAgentIDs,
        targetAgentID: mission.isTalkToAgent || mission.isAgentInteraction ? nextAgentIDs[0] ?? null : null });
      (agentIDToMissionIDs[node.agentID] ||= []).push(Number(id));
    }
  }
  for (const [key, id] of Object.entries(preferences.preferredMissionIDs)) {
    assert.ok(missionsByID[id], `Preferred mission ${key} refers to missing client mission ${id}`);
  }
  const resources = JSON.parse(fs.readFileSync(path.join(folder, "resources.json"), "utf8"));
  const result = {
    version: 1, generatedAt,
    source: { provider: "Matching installed EVE client", build, localizationLanguageID: "en-us",
      resources: Object.fromEntries(["missions", "epicarcs", "localization_fsd_en-us"].map(name => [name, resources[name]])),
      preferences: "tools/DatabaseCreator/setupInputs/overrides/missionPreferences.json" },
    missionsByID,
    indexes: { agentIDToMissionIDs, preferredMissionIDs: preferences.preferredMissionIDs },
  };
  sanitizeMissionAuthority(result);
  assert.equal(policyViolationCount("missionAuthority", result), 0, "Generated missions violate production policy");
  return result;
}

module.exports = { buildMissionAuthority };
