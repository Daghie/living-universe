"use strict";

// Preserve the original phase's contracts and standing quotes. The extension
// adds observed contracts while the native graph continues to own branches,
// referrals and the faction-specific endings.
const DATA = require("./bloodStainedStars.data.json");
const REMAINING = require("./bloodStainedStarsRemaining.data.json");
const remoteActions = require("./bloodStainedStarsRemoteActions.json");
const { requireStaticJsonTable, staticJsonTablePath } = require("../_shared/staticJsonTableReader");
const PACK_ID = "evejs.blood-stained-stars";
const clone = value => JSON.parse(JSON.stringify(value));
const has = (object, key) => Object.prototype.hasOwnProperty.call(object || {}, key);
const CONTRACTS = { ...REMAINING.missionsByID, ...DATA.missionsByID };
let nativeArcCache;

function nativeArc() {
  const key = `${staticJsonTablePath("missionAuthority")}|${staticJsonTablePath("agentAuthority")}`;
  if (!nativeArcCache || nativeArcCache.key !== key) {
    const missions = Object.fromEntries(Object.entries(requireStaticJsonTable("missionAuthority").missionsByID)
      .filter(([, mission]) => Number(mission.epicArcID) === DATA.arc.epicArcID));
    const ids = new Set(Object.values(missions).flatMap(mission =>
      [mission.sourceAgentID, mission.targetAgentID, ...(mission.nextAgentIDs || [])]).filter(Boolean).map(String));
    const agents = Object.fromEntries(Object.entries(requireStaticJsonTable("agentAuthority").agentsByID)
      .filter(([id]) => ids.has(id)));
    nativeArcCache = { key, missions, agents: { ...agents, ...DATA.agentsByID } };
  }
  return nativeArcCache;
}

function isAgent(agentID) { return has(nativeArc().agents, String(agentID)); }
function isMission(missionID) { return has(nativeArc().missions, String(missionID)); }
function missionIDs() { return Object.keys(nativeArc().missions).map(Number); }
function isAvailable() {
  // The runtime snapshot holds registry descriptors only (a38ad97f1 bounds
  // startup memory by never retaining parsed packs), so the pack is named by
  // its descriptor's validation.id, not by a parsed manifest.
  return require("../../contentPacks/contentPackManager").isContentPackInstalled(PACK_ID);
}

function scopedContract(missionID, agentRecord) {
  const record = CONTRACTS[String(missionID)];
  const agent = nativeArc().agents[String(record?.sourceAgentID)];
  return record && Number(agentRecord?.agentID) === Number(record.sourceAgentID) &&
    Number(agentRecord?.solarSystemID) === Number(record.sourceSolarSystemID || agent?.solarSystemID)
    ? record : null;
}

function resolveCapturedRewardPresentation(missionID, agentRecord) {
  const reward = scopedContract(missionID, agentRecord)?.capturedRewardPresentation;
  return reward ? clone(reward) : null;
}

function resolveCapturedStandingPresentation(missionID, agentRecord) {
  const record = scopedContract(missionID, agentRecord);
  const nativeAgent = nativeArc().agents[String(record?.sourceAgentID)];
  if (!nativeAgent || ["corporationID", "factionID"].some(key => agentRecord?.[key] !== undefined &&
      Number(agentRecord[key]) !== Number(nativeAgent[key]))) return null;
  return record?.capturedStandingPresentation ? clone(record.capturedStandingPresentation) : null;
}

function resolveCapturedCourierLocations(missionID, agentRecord) {
  const record = scopedContract(missionID, agentRecord);
  return record?.capturedPickupLocation && record?.capturedDropoffLocation
    ? { pickupLocation: clone(record.capturedPickupLocation), dropoffLocation: clone(record.capturedDropoffLocation) }
    : record?.courierRoute ? { pickupLocation: clone(record.courierRoute.pickup), dropoffLocation: clone(record.courierRoute.dropoff) } : null;
}

function getMissionContract(missionID) {
  const record = CONTRACTS[String(missionID)];
  return record ? clone(record) : null;
}

function applyToAgentAuthorityPayload(payload = {}) {
  if (!isAvailable()) return payload;
  const agentsByID = { ...payload.agentsByID };
  for (const [id, record] of Object.entries(DATA.agentsByID)) {
    if (!agentsByID[id]) continue;
    // Captured locations and the retained native localization ID supplement
    // generated identity, affiliation and agent rules rather than replacing them.
    const retained = Object.fromEntries(["locationEvidence", "ownerNameID", "solarSystemID", "stationID", "stationTypeID", "isInSpace", "agentInSpace"]
      .filter(key => has(record, key)).map(key => [key, clone(record[key])]));
    agentsByID[id] = { ...agentsByID[id], ...retained };
  }
  require("./bloodStainedStarsCommanders").applyCommanderHomebases(agentsByID, payload.agentsInSpaceByID);
  return { ...payload, agentsByID };
}

function applyToMissionAuthorityPayload(payload = {}) {
  if (!isAvailable()) return payload;
  const missionsByID = { ...payload.missionsByID };
  const { missions: nativeMissions } = nativeArc();
  for (const id of Object.keys(nativeMissions)) {
    if (!missionsByID[id]) continue;
    const contract = REMAINING.missionsByID[id];
    if (!contract || has(DATA.missionsByID, id) || Number(missionsByID[id].epicArcID) !== DATA.arc.epicArcID ||
        Number(missionsByID[id].sourceAgentID) !== contract.sourceAgentID) continue;
    const record = missionsByID[id] = clone(missionsByID[id]);
    const objective = record.killMission || record.courierMission;
    if (objective && contract.cargoObjective) Object.assign(objective, {
      objectiveTypeID: contract.cargoObjective.typeID, objectiveQuantity: contract.cargoObjective.quantity,
    });
    if (contract.initialAgentGifts?.length === 1) {
      record.initialAgentGiftTypeID = contract.initialAgentGifts[0].typeID;
      record.initialAgentGiftQuantity = contract.initialAgentGifts[0].quantity;
    }
    if (record.missionRewards?.reward && !Number(record.missionRewards.reward.rewardTypeID) && contract.capturedRewardPresentation?.normalReward) {
      record.missionRewards.reward.rewardTypeID = contract.capturedRewardPresentation.normalReward.typeID;
    }
  }
  for (const [id, record] of Object.entries(DATA.missionsByID)) {
    const native = missionsByID[id];
    if (!native || Number(native.epicArcID) !== DATA.arc.epicArcID || Number(native.sourceAgentID) !== record.sourceAgentID) continue;
    const retained = Object.fromEntries(["capturedRewardPresentation", "capturedStandingPresentation", "evidence", "standingEvidence",
      "missionSetup", "missionPresentation", "capturedPickupLocation", "capturedDropoffLocation", "sourceSolarSystemID"]
      .filter(key => has(record, key)).map(key => [key, clone(record[key])]));
    const updated = missionsByID[id] = { ...native, ...retained, expirationTime: 0 };
    // The phase's captured fetch/transport quantities and three acceptance gifts
    // remain explicit corrections; dungeon identity and native graphs stay current.
    for (const kind of ["killMission", "courierMission"]) {
      if (!updated[kind] || !record[kind]) continue;
      const cargo = Object.fromEntries(["objectiveTypeID", "objectiveQuantity"]
        .filter(key => record[kind][key] > 0).map(key => [key, record[kind][key]]));
      updated[kind] = { ...updated[kind], ...cargo };
    }
    if (record.initialAgentGiftTypeID > 0 && record.initialAgentGiftQuantity > 0) {
      updated.initialAgentGiftTypeID = record.initialAgentGiftTypeID;
      updated.initialAgentGiftQuantity = record.initialAgentGiftQuantity;
    }
  }
  for (const [ids, remoteOfferable, remoteCompletable] of [
    [remoteActions.remoteAcceptOnly, true, false],
    [remoteActions.remoteTurnInOnly, false, true],
    [remoteActions.remoteAcceptAndTurnIn, true, true],
    [remoteActions.inPerson, false, false],
  ]) {
    for (const id of ids) {
      const record = missionsByID[id];
      if (Number(record?.epicArcID) === DATA.arc.epicArcID &&
          Number(record.sourceAgentID) === Number(nativeMissions[id]?.sourceAgentID)) {
        missionsByID[id] = { ...record, remoteOfferable, remoteCompletable };
      }
    }
  }
  return { ...payload, missionsByID };
}

function isMissionDungeonAvailable(record, template) {
  if (!isMission(record?.missionID) || !isAvailable()) return false;
  if (!(Number(record?.killMission?.dungeonID) > 0)) return true;
  if (has(DATA.missionsByID, String(record.missionID))) {
    return template?._contentPack?.id === PACK_ID &&
      template.populationHints?.bloodStainedStars?.version === 1 &&
      Number(template.populationHints.bloodStainedStars.missionID) === Number(record.missionID);
  }
  // Unrecorded alternatives retain the existing native/inferred template.
  // They do not borrow another branch's captured layout or reward quote.
  return Number(template?.sourceDungeonID) === Number(record.killMission.dungeonID) &&
    (template?._contentPack?.id !== PACK_ID || isTemplate(template));
}

// Remaining scenes are retail captures, except a mission with no recording, which
// is rebuilt from the client layout and mission guides and keeps that label.
const REMAINING_SOURCES = new Set(["blood_stained_stars_retail_reconstruction", "blood_stained_stars_client_layout_reconstruction"]);
function isTemplate(template) {
  const policy = template?.populationHints?.bloodStainedStars;
  const mission = DATA.missionsByID[String(policy?.missionID)];
  const nativeDungeonID = Number(mission?.killMission?.dungeonID);
  const phaseOne = policy?.version === 1 && template?.source === "client" &&
    template.populationHints.source === "blood_stained_stars_retail_reconstruction" &&
    template.requiresMechanics?.includes("blood-stained-stars-v1") &&
    (nativeDungeonID > 0 && Number(template.sourceDungeonID) === nativeDungeonID ||
      policy.role === "agent-homebase" && Number(policy.agentID) === 3019369 && Number(template.sourceDungeonID) === 3750);
  const remainingPolicy = template?.bloodStainedStars;
  const capturedMissionID = Number(remainingPolicy?.missionID || template?.populationHints?.missionID);
  return phaseOne || !has(DATA.missionsByID, String(capturedMissionID)) &&
    (!remainingPolicy || remainingPolicy.version === 1 && Number(remainingPolicy.epicArcID) === DATA.arc.epicArcID) &&
    template?.source === "client" && REMAINING_SOURCES.has(template.populationHints?.source) &&
    template.templateID === `client-dungeon:${Number(template.sourceDungeonID)}` &&
    REMAINING.arc.dungeonMissionIDs[String(template.sourceDungeonID)]?.includes(capturedMissionID);
}

function fileTime(value) { try { return BigInt(value || 0); } catch { return 0n; } }
function continuationMissionIDs(missionID) {
  return (nativeArc().missions[String(missionID)]?.nextMissionIDs || []).filter(isMission).map(Number);
}

function frontierMissionIDs(characterState, nowFileTime) {
  const progress = characterState?.epicArcProgress || {};
  const arcID = String(DATA.arc.epicArcID), lastCompletion = progress.completedArcsByID?.[arcID];
  const now = nowFileTime === undefined
    ? BigInt(Date.now()) * 10000n + 116444736000000000n : fileTime(nowFileTime);
  if (fileTime(lastCompletion?.replayUntilFileTime) > now) return [];
  const cycleBoundary = fileTime(lastCompletion?.completedAtFileTime);
  const statuses = progress.missionStatusByArcID?.[arcID] || {};
  const completed = id => fileTime(statuses[id]?.completedDate) > cycleBoundary;
  const seen = new Set(Object.entries(statuses).filter(([, status]) =>
    [status.completedDate, status.acceptedDate].some(value => fileTime(value) > cycleBoundary)).map(([id]) => Number(id)));
  for (const record of Object.values(characterState?.missionsByAgentID || {})) {
    if (["offered", "accepted"].includes(record.runtimeStatus) && isMission(record.contentID)) seen.add(Number(record.contentID));
  }
  const descendants = (id, visited = new Set()) => {
    if (visited.has(id)) return visited;
    visited.add(id);
    for (const child of continuationMissionIDs(id)) descendants(child, visited);
    return visited;
  };
  const walk = (id, visited = new Set()) => {
    if (visited.has(id)) return [];
    visited.add(id);
    if (!completed(id)) return [id];
    const children = continuationMissionIDs(id);
    if (children.length <= 1) return children.flatMap(child => walk(child, visited));
    const branches = children.map(child => descendants(child));
    const selected = children.filter((child, index) => [...branches[index]].some(candidate => seen.has(candidate) &&
      !branches.some((other, otherIndex) => otherIndex !== index && other.has(candidate))));
    if (selected.length > 1) return [];
    return (selected.length ? selected : children).flatMap(child => walk(child, new Set(visited)));
  };
  return walk(DATA.arc.missionIDs[0]);
}
function nextMissionIDs(characterState, agentID, nowFileTime) {
  if (!isAgent(agentID)) return [];
  return frontierMissionIDs(characterState, nowFileTime).filter(id =>
    Number(nativeArc().missions[id].sourceAgentID) === Number(agentID));
}
function nextMissionID(characterState, agentID, nowFileTime) {
  return nextMissionIDs(characterState, agentID, nowFileTime)[0] ?? null;
}
function canOfferMission(characterState, agentID, missionID, nowFileTime) {
  return isMission(missionID) && nextMissionIDs(characterState, agentID, nowFileTime).includes(Number(missionID));
}
function continuationMissionID(missionID) {
  const children = continuationMissionIDs(missionID);
  return children.length === 1 ? children[0] : null;
}

module.exports = { PACK_ID, isAgent, isMission, missionIDs, isAvailable, isMissionDungeonAvailable, isTemplate,
  applyToAgentAuthorityPayload, applyToMissionAuthorityPayload, resolveCapturedRewardPresentation,
  resolveCapturedStandingPresentation, resolveCapturedCourierLocations, nextMissionID, canOfferMission,
  continuationMissionID, continuationMissionIDs, nextMissionIDs, frontierMissionIDs, getMissionContract,
  resolveCapturedLocations: resolveCapturedCourierLocations, isCapturedDungeonTemplate: isTemplate };
