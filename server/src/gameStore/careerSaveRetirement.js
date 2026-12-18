// SPDX-License-Identifier: AGPL-3.0-only
"use strict";

// The one-time removal of the retired 24.01 AIR career goal system from a saved game. The offline save
// upgrade (tools/Maintenance/upgrade-legacy-save.js) runs it while it rebuilds a schema 35 save
// (rebuildSharedStore.js) or converts a save from before the shared schema (migrateSharedStore.js):
//
// - Old career goal progress moves into the 24.02 Career Program achievements: a counting achievement takes
//   the largest progress of the old goals that measured the same thing, and the mission set achievements are
//   filled from the saved career agent chains and mission history. Goals whose old measure differs (region
//   visits, standing levels, duel challenges, Project Discovery) carry no progress.
// - A career reward the pilot already claimed marks the matching milestone's rewards claimed, so nothing is
//   paid twice. A claim still being paid counts as claimed once any of its payments was made.
// - Old career goals completed but never claimed become ordinary achievement rewards to claim.
// - Every career field, row and receipt is removed (see transformRow).
//
// It works on saved rows as text ({ key, json }), so it runs on the save itself and never on the running game.

const { createHash } = require("node:crypto");
const data = require("./careerSaveRetirement.data.json");

const SEP = "\u001f";
const CHARACTER_FIELDS = [
  "careerActivityEvidence", "careerProgramProgress", "careerPendingGateArrival", "careerPendingEwarEvents",
  "careerHackingEvidence",
];
const MISSION_FIELDS = ["careerProgramMissionEvidence", "completedCareerMissionIDsByAgentID"];
const KILLMAIL_FIELDS = ["careerNpcShip", "careerFinalShipTypeID"];
const DUNGEON_FIELDS = new Set(["careerCombatOutcomes", "careerWin"]);
const CLAIM_JOB_TYPE = "career.reward";
const EFFECT_TABLES = ["walletAuthorityState", "items", "skills", "characters"];

const positive = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const groupKey = (key, group) => String(key).startsWith(group + SEP) ? String(key).slice(group.length + 1) : null;

function parse(json) {
  try { return JSON.parse(json); } catch (_) { return null; }
}

// The payment receipt the retired claim settlement (careerRewardSettlement.js, removed with schema 36) wrote
// for one reward of a claim.
function claimEffectID(claimID, index) {
  return `campaign:${createHash("sha256").update(JSON.stringify([claimID, "character-delivery", index])).digest("hex")}`;
}

function symbolForStoredGoal(id, row, version) {
  if (version < 2 && data.rotatedV1IDs.includes(id)) return data.rotatedV1BySource[row && row.source && row.source.id] || null;
  return (row && typeof row.goalSymbol === "string" && data.goals[row.goalSymbol] ? row.goalSymbol : null) ||
    data.idToSymbol[id] || null;
}

// The highest progress each counting achievement can take from the character's old goals.
function progressFromCareer(progressState) {
  const version = Number(progressState && progressState.version) || 1;
  const progress = {};
  for (const [id, row] of Object.entries((progressState && progressState.goals) || {})) {
    const symbol = symbolForStoredGoal(id, row, version);
    const goal = symbol && data.goals[symbol];
    if (!goal || !goal.progress || !Number.isSafeInteger(row && row.progress) || row.progress <= 0) continue;
    const value = Math.min(row.progress, goal.target);
    progress[goal.achievementID] = Math.max(progress[goal.achievementID] || 0, value);
  }
  return progress;
}

function newReport() {
  return {
    characters: 0, achievementsImported: 0, claimsMarked: 0, pendingClaimsPaid: 0, pendingClaimsUnpaid: 0,
    missionChainsFolded: 0, rowsRemoved: {}, fieldsRemoved: {},
  };
}

function count(bucket, name, amount = 1) {
  bucket[name] = (bucket[name] || 0) + amount;
}

// Pass 1. readRows(table) returns that table's saved rows ({ key, json }) after any unsaved journal batch.
// Builds what the per-row transform needs from other tables.
function createPlan(readRows, { getAgentByID, nowMs = Date.now() } = {}) {
  require("../services/achievement/achievementRuntime");
  const achievementState = require("../services/achievement/achievementState");
  const { buildAgentValues } = require("../services/achievement/sources/missions");
  const careerAgentMissions = require("../services/agent/careerAgentMissions");
  const findAgent = getAgentByID || ((agentID) => require("../services/agent/agentAuthority").getAgentByID(agentID));
  const plan = { nowMs, byCharacter: new Map(), missionStates: new Map(), report: newReport() };
  const forCharacter = (id) => {
    if (!plan.byCharacter.has(id)) plan.byCharacter.set(id, { claimedMilestones: [], progressByAchievementID: {}, valuesByAchievementID: {} });
    return plan.byCharacter.get(id);
  };

  for (const { key, json } of readRows("characters")) {
    const characterID = positive(key), record = characterID ? parse(json) : null;
    if (!record || !record.careerProgramProgress) continue;
    Object.assign(forCharacter(characterID).progressByAchievementID, progressFromCareer(record.careerProgramProgress));
  }

  // Claims: paid ones mark their milestone claimed. A pending claim counts as paid once any payment receipt
  // exists in the wallet, item, skill or character rows.
  const pending = [];
  for (const { key, json } of readRows("newEdenStoreRuntime")) {
    if (groupKey(key, "accounts") === null) continue;
    for (const claim of Object.values((parse(json) || {}).careerProgramClaims || {})) {
      const symbol = (claim && claim.goalSymbol && data.goals[claim.goalSymbol] ? claim.goalSymbol : null) ||
        data.claimIDToSymbol[claim && claim.goalID];
      const goal = symbol && data.goals[symbol], characterID = positive(claim && claim.characterID);
      if (!goal || !goal.claimMilestone || !characterID) continue;
      if (claim.state === "completed") forCharacter(characterID).claimedMilestones.push(goal.claimMilestone);
      else if (claim.state === "pending") pending.push({ claim, characterID, goal });
    }
  }
  if (pending.length > 0) {
    const effects = new Map(pending.map((entry) => [entry,
      (entry.claim.entries || []).map((_, index) => claimEffectID(entry.claim.id, index))]));
    const found = new Set();
    for (const table of EFFECT_TABLES) {
      for (const { json } of readRows(table)) {
        for (const ids of effects.values()) for (const id of ids) if (!found.has(id) && json.includes(id)) found.add(id);
      }
    }
    for (const [entry, ids] of effects) {
      if (ids.some((id) => found.has(id))) {
        forCharacter(entry.characterID).claimedMilestones.push(entry.goal.claimMilestone);
        plan.report.pendingClaimsPaid += 1;
      } else {
        plan.report.pendingClaimsUnpaid += 1;
      }
    }
  }

  // Career agent chains: the old career mission evidence, the older flat completion list and history the
  // chain records lack fold into the chain records once (the running game no longer infers them), then the
  // mission set achievements are filled from the chains and the history.
  for (const { key, json } of readRows("missionRuntimeState")) {
    const characterID = positive(groupKey(key, "charactersByID"));
    const state = characterID ? parse(json) : null;
    if (!state) continue;
    const before = JSON.stringify(state.careerChainProgressByAgentID || {});
    const hadLegacy = MISSION_FIELDS.some((field) => Object.hasOwn(state, field));
    careerAgentMissions.foldLegacyChainProgress(state, findAgent);
    for (const field of MISSION_FIELDS) delete state[field];
    if (hadLegacy || JSON.stringify(state.careerChainProgressByAgentID || {}) !== before) {
      plan.missionStates.set(key, state);
      plan.report.missionChainsFolded += 1;
    }
    const completed = [];
    for (const [agentID, chain] of Object.entries(state.careerChainProgressByAgentID || {})) {
      for (const missionID of chain && Array.isArray(chain.completedMissionIDs) ? chain.completedMissionIDs : []) {
        completed.push([positive(agentID), missionID]);
      }
    }
    for (const entry of Array.isArray(state.history) ? state.history : []) {
      if (entry && entry.runtimeStatus === "completed") completed.push([positive(entry.agentID), entry.contentID]);
    }
    for (const [agentID, missionID] of completed) {
      const agent = agentID ? findAgent(agentID) : null;
      if (!agent || !positive(missionID)) continue;
      const valuesByType = { ...buildAgentValues(agent), mission: [positive(missionID)] };
      for (const { id } of data.missionSetAchievements) {
        if (!achievementState.achievementAcceptsValues(id, valuesByType)) continue;
        const values = forCharacter(characterID).valuesByAchievementID;
        (values[id] ||= { mission: [] }).mission.push(String(positive(missionID)));
      }
    }
  }
  return plan;
}

function stripFields(value, fields, bucket, label) {
  let changed = false;
  for (const field of fields) {
    if (value && Object.hasOwn(value, field)) {
      delete value[field];
      count(bucket, `${label}.${field}`);
      changed = true;
    }
  }
  return changed;
}

function stripDeep(value, bucket) {
  if (!value || typeof value !== "object") return false;
  let changed = false;
  for (const key of Object.keys(value)) {
    if (DUNGEON_FIELDS.has(key)) {
      delete value[key];
      count(bucket, `dungeonRuntimeState.${key}`);
      changed = true;
    } else if (stripDeep(value[key], bucket)) {
      changed = true;
    }
  }
  return changed;
}

// Pass 2. Returns the row to write ({ key, json }) or null to leave it out.
function transformRow(table, row, plan) {
  const { key } = row;
  const report = plan.report;
  const removed = () => { count(report.rowsRemoved, table); return null; };
  const rewrite = (value) => ({ key, json: JSON.stringify(value) });
  switch (table) {
    case "characters": {
      const record = parse(row.json);
      if (!record || typeof record !== "object") return row;
      let changed = stripFields(record, CHARACTER_FIELDS, report.fieldsRemoved, "characters");
      if (record.projectDiscovery && typeof record.projectDiscovery === "object") {
        changed = stripFields(record.projectDiscovery, ["samplesSubmitted", "samplesSubmittedAtMs"],
          report.fieldsRemoved, "characters.projectDiscovery") || changed;
      }
      return changed ? rewrite(record) : row;
    }
    case "achievements": {
      if (key === "characters") plan.achievementGroupRowSaved = true;
      const characterID = positive(groupKey(key, "characters"));
      const characterPlan = characterID && plan.byCharacter.get(characterID);
      if (!characterPlan) return row;
      plan.imported.add(characterID);
      return importedRow(key, parse(row.json), characterID, characterPlan, plan) || row;
    }
    case "items": {
      if (key === "__evejsCareerCombatOutcomes" || groupKey(key, "__evejsCareerCombatOutcomes") !== null) return removed();
      const receiptKey = groupKey(key, "__evejsInventoryGrantReceipts");
      if (receiptKey && decodeURIComponent(receiptKey).startsWith("stargate-arrival:")) {
        const receipt = parse(row.json);
        const transitionID = String(receipt && receipt.fingerprint && receipt.fingerprint.transitionID || "");
        if (!transitionID.startsWith("void-replay:")) return removed();
        return row;
      }
      if (groupKey(key, "__evejsIncursionCombatOutcomes") !== null) {
        const receipt = parse(row.json);
        return stripFields(receipt, ["careerDeferred"], report.fieldsRemoved, "items.incursion") ? rewrite(receipt) : row;
      }
      return row;
    }
    case "killmails": {
      if (groupKey(key, "records") === null && groupKey(key, "pending") === null) return row;
      const record = parse(row.json);
      let changed = stripFields(record, KILLMAIL_FIELDS, report.fieldsRemoved, "killmails");
      if (record && record.record && typeof record.record === "object") {
        changed = stripFields(record.record, KILLMAIL_FIELDS, report.fieldsRemoved, "killmails") || changed;
      }
      return changed ? rewrite(record) : row;
    }
    case "mail":
      return key === "careerPlayerMailSent" ? removed() : row;
    case "miningLedger":
      return key === "careerOreQuantities" || groupKey(key, "careerOreQuantities") !== null ? removed() : row;
    case "missionRuntimeState":
      return plan.missionStates.has(key) ? rewrite(plan.missionStates.get(key)) : row;
    case "newEdenStoreRuntime": {
      if (groupKey(key, "accounts") === null) return row;
      const account = parse(row.json);
      return stripFields(account, ["careerProgramClaims"], report.fieldsRemoved, "newEdenStoreRuntime") ? rewrite(account) : row;
    }
    case "dungeonRuntimeState": {
      if (groupKey(key, "instancesByID") === null) return row;
      const instance = parse(row.json);
      return stripDeep(instance, report.fieldsRemoved) ? rewrite(instance) : row;
    }
    case "scheduledJobs": {
      const job = parse(row.json);
      return job && job.type === CLAIM_JOB_TYPE ? removed() : row;
    }
    default:
      return row;
  }
}

// The character's achievements row with the career import applied, or null when the import changes nothing
// (the saved row, if any, is then kept as it is).
function importedRow(key, value, characterID, characterPlan, plan) {
  const achievementState = require("../services/achievement/achievementState");
  const next = achievementState.importCareerProgram(value, characterID, characterPlan, plan.nowMs);
  plan.report.claimsMarked += characterPlan.claimedMilestones.length;
  if (!next) return null;
  plan.report.characters += 1;
  plan.report.achievementsImported += Object.keys(characterPlan.progressByAchievementID).length +
    Object.keys(characterPlan.valuesByAchievementID).length;
  return { key, json: JSON.stringify(next) };
}

// Rows for characters that had career progress or claims but no achievements row yet, after the group's
// skeleton row when the save had none (the row the store writes for a group; sqliteStore explodeToRows).
// Call once after every achievements row went through transformRow.
function newAchievementRows(plan) {
  const rows = [];
  for (const [characterID, characterPlan] of plan.byCharacter) {
    if (plan.imported.has(characterID)) continue;
    const empty = !characterPlan.claimedMilestones.length && !Object.keys(characterPlan.progressByAchievementID).length &&
      !Object.keys(characterPlan.valuesByAchievementID).length;
    if (empty) continue;
    const row = importedRow(`characters${SEP}${characterID}`, null, characterID, characterPlan, plan);
    if (row) rows.push(row);
  }
  if (rows.length > 0 && !plan.achievementGroupRowSaved) rows.unshift({ key: "characters", json: "{}" });
  return rows;
}

function prepare(readRows, options) {
  const plan = createPlan(readRows, options);
  plan.imported = new Set();
  plan.achievementGroupRowSaved = false;
  return plan;
}

module.exports = { prepare, transformRow, newAchievementRows, claimEffectID };
