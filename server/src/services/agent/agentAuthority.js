"use strict";

const path = require("path");

const {
  TABLE,
  readStaticTable,
} = require(path.join(__dirname, "../_shared/referenceData"));

let cache = null;
// LU mission sample seam (b23 sample, _secondary/luMissionSample): agents added at boot by an LU
// feature, merged into every cache build. Registered once as a whole list (one cache rebuild, Perf
// C1/C2); empty unless the feature is switched on, so a stock server builds exactly what it did.
let externalAgentRecords = [];
let cacheBuildCount = 0;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizePositiveInt(value, fallback = 0) {
  const numeric = toInt(value, fallback);
  return numeric > 0 ? numeric : fallback;
}

function normalizePayload(payload = {}) {
  return {
    version: toInt(payload.version, 0),
    generatedAt: String(payload.generatedAt || "").trim(),
    source: normalizeObject(payload.source),
    counts: normalizeObject(payload.counts),
    missionPoolsByKindAndLevel: normalizeObject(payload.missionPoolsByKindAndLevel),
    agentsByID: normalizeObject(payload.agentsByID),
    agentsInSpaceByID: normalizeObject(payload.agentsInSpaceByID),
    indexes: normalizeObject(payload.indexes),
  };
}

function applyInSpaceOverlay(record, inSpaceRow) {
  if (!record || !inSpaceRow) {
    return record;
  }
  const originalStationID = normalizePositiveInt(record.sourceStationID ?? record.stationID, 0);
  const originalSolarSystemID = normalizePositiveInt(record.sourceSolarSystemID ?? record.solarSystemID, 0);
  return {
    ...record,
    stationID: null,
    sourceStationID: originalStationID || null,
    sourceSolarSystemID: originalSolarSystemID || null,
    solarSystemID: inSpaceRow.solarSystemID,
    isInSpace: true,
    agentInSpace: {
      ...clone(inSpaceRow),
      source: inSpaceRow.source || "sde:agentsInSpace",
      agentID: inSpaceRow.agentID,
      dungeonID: inSpaceRow.dungeonID || null,
      spawnPointID: inSpaceRow.spawnPointID || null,
      solarSystemID: inSpaceRow.solarSystemID,
      typeID: inSpaceRow.typeID || null,
    },
  };
}

function addIndexValue(indexes, indexName, key, agentID) {
  const normalizedKey = normalizePositiveInt(key, 0);
  const normalizedAgentID = normalizePositiveInt(agentID, 0);
  if (!normalizedKey || !normalizedAgentID) {
    return;
  }
  if (!indexes[indexName].has(String(normalizedKey))) {
    indexes[indexName].set(String(normalizedKey), []);
  }
  indexes[indexName].get(String(normalizedKey)).push(normalizedAgentID);
}

function buildIndexes(agentsByID) {
  const indexes = {
    stationIDToAgentIDs: new Map(),
    corporationIDToAgentIDs: new Map(),
    factionIDToAgentIDs: new Map(),
    solarSystemIDToAgentIDs: new Map(),
  };

  for (const record of agentsByID.values()) {
    const agentID = normalizePositiveInt(record && record.agentID, 0);
    addIndexValue(indexes, "stationIDToAgentIDs", record && record.stationID, agentID);
    addIndexValue(indexes, "corporationIDToAgentIDs", record && record.corporationID, agentID);
    addIndexValue(indexes, "factionIDToAgentIDs", record && record.factionID, agentID);
    addIndexValue(indexes, "solarSystemIDToAgentIDs", record && record.solarSystemID, agentID);
  }

  for (const index of Object.values(indexes)) {
    for (const [key, agentIDs] of index.entries()) {
      index.set(
        key,
        [...new Set(agentIDs)].sort((left, right) => left - right),
      );
    }
  }

  return indexes;
}

function buildCache() {
  const payload = normalizePayload(require("./bloodStainedStars").applyToAgentAuthorityPayload(
    require("./visionsOfGreatness").applyToAgentAuthorityPayload(readStaticTable(TABLE.AGENT_AUTHORITY)),
  ));
  const agentsInSpaceByID = new Map(
    Object.entries(payload.agentsInSpaceByID).map(([id, placement]) => [Number(id), placement]),
  );
  for (const record of Object.values(payload.agentsByID)) {
    if (record.isInSpace && record.agentInSpace) agentsInSpaceByID.set(Number(record.agentID), clone(record.agentInSpace));
  }
  const agentsByID = new Map();
  for (const [agentID, record] of Object.entries(payload.agentsByID || {})) {
    const normalizedAgentID = toInt(agentID, 0);
    agentsByID.set(normalizedAgentID, applyInSpaceOverlay({
      ...clone(record),
      agentID: toInt(record && record.agentID, normalizedAgentID),
    }, agentsInSpaceByID.get(normalizedAgentID)));
  }
  for (const record of externalAgentRecords) {
    if (!agentsByID.has(record.agentID)) {
      agentsByID.set(record.agentID, clone(record));
    }
  }
  cacheBuildCount += 1;

  return {
    payload,
    agentsByID,
    agentsInSpaceByID,
    indexes: buildIndexes(agentsByID),
  };
}

function ensureCache() {
  if (!cache) {
    cache = buildCache();
  }
  return cache;
}

function clearCache() {
  cache = null;
}

// LU mission sample seam: replace the externally registered agents with `records` (the whole list in
// one call) and drop the cache once. A record whose agentID the static data already has is refused,
// so a registration can never shadow a CCP agent.
function registerExternalAgents(records = []) {
  const staticIDs = new Set(Object.keys(normalizePayload(readStaticTable(TABLE.AGENT_AUTHORITY)).agentsByID || {}).map((id) => toInt(id, 0)));
  const accepted = [];
  const refused = [];
  const seen = new Set();
  for (const raw of Array.isArray(records) ? records : []) {
    const agentID = normalizePositiveInt(raw && raw.agentID, 0);
    if (!agentID || staticIDs.has(agentID) || seen.has(agentID)) {
      refused.push(agentID);
      continue;
    }
    seen.add(agentID);
    accepted.push(Object.freeze({ ...clone(raw), agentID }));
  }
  externalAgentRecords = accepted;
  cache = null;
  return { accepted: accepted.map((record) => record.agentID), refused };
}

function getCacheBuildCount() {
  return cacheBuildCount;
}

function getPayload() {
  return clone(ensureCache().payload);
}

function getAgentByID(agentID) {
  const record = ensureCache().agentsByID.get(toInt(agentID, 0));
  return record ? clone(record) : null;
}

function listAgents() {
  return [...ensureCache().agentsByID.values()]
    .map((record) => clone(record))
    .sort((left, right) => left.agentID - right.agentID);
}

/**
 * Every agent in agentID order as the cache was built: one shared list for each build, not to be changed. For a
 * reader that changes nothing and wants them all (agentMgr.GetAgents' table), where listAgents' copies of every
 * record, made afresh at each asking, are the most of what the asking costs.
 */
function listAgentsAsBuilt() {
  const built = ensureCache();
  if (!built.agentsInOrder) {
    built.agentsInOrder = Object.freeze([...built.agentsByID.values()].sort((left, right) => left.agentID - right.agentID));
  }
  return built.agentsInOrder;
}

function listAgentIDsByIndex(indexName, key) {
  const index = ensureCache().indexes[indexName];
  if (!index || typeof index.get !== "function") {
    return [];
  }
  const agentIDs = index.get(String(normalizePositiveInt(key, 0)));
  return Array.isArray(agentIDs) ? clone(agentIDs) : [];
}

function listAgentsByStationID(stationID) {
  return listAgentIDsByIndex("stationIDToAgentIDs", stationID)
    .map((agentID) => getAgentByID(agentID))
    .filter(Boolean);
}

function listAgentsByCorporationID(corporationID) {
  return listAgentIDsByIndex("corporationIDToAgentIDs", corporationID)
    .map((agentID) => getAgentByID(agentID))
    .filter(Boolean);
}

function listAgentsByFactionID(factionID) {
  return listAgentIDsByIndex("factionIDToAgentIDs", factionID)
    .map((agentID) => getAgentByID(agentID))
    .filter(Boolean);
}

function listAgentsBySolarSystemID(solarSystemID) {
  return listAgentIDsByIndex("solarSystemIDToAgentIDs", solarSystemID)
    .map((agentID) => getAgentByID(agentID))
    .filter(Boolean);
}

function listMissionTemplateIDsForAgent(agentID) {
  const agent = getAgentByID(agentID);
  return Array.isArray(agent && agent.missionTemplateIDs)
    ? clone(agent.missionTemplateIDs)
    : [];
}

function getMissionPoolForAgent(agentID) {
  const agent = getAgentByID(agentID);
  if (!agent) {
    return [];
  }
  return listMissionTemplateIDsForAgent(agentID);
}

function getAgentInSpaceByID(agentID) {
  const row = ensureCache().agentsInSpaceByID.get(toInt(agentID, 0));
  return row ? clone(row) : null;
}

function listAgentsInSpace() {
  return [...ensureCache().agentsInSpaceByID.values()]
    .map((record) => {
      const copy = clone(record);
      delete copy.sourceBuild;
      return copy;
    })
    .sort((left, right) => left.agentID - right.agentID);
}

module.exports = {
  clearCache,
  getCacheBuildCount,
  getAgentInSpaceByID,
  getAgentByID,
  getMissionPoolForAgent,
  getPayload,
  listAgents,
  listAgentsAsBuilt,
  listAgentsInSpace,
  listAgentsByCorporationID,
  listAgentsByFactionID,
  listAgentsBySolarSystemID,
  listAgentsByStationID,
  listMissionTemplateIDsForAgent,
  registerExternalAgents,
};
