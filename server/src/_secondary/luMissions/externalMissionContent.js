"use strict";

// LU's own mission records beside stock's mission catalogue (services/agent/missionAuthority.js).
//
// LU features register their missions at boot, each source as one whole list (one cache drop). Only the LU
// ID range below is accepted. The records are resolvable by content ID; they never enter a stock agent's
// pool, because no template index is built for them: an agent offers one only through stockSeam.offer or
// its own list here (LU's own agents). A stock server, or LU with nothing registered, builds exactly
// stock's catalogue.

const { toInt } = require("../../common/numbers");

const LU_EXTERNAL_MISSION_ID_MIN = 910000000;
const LU_EXTERNAL_MISSION_ID_MAX = 910999999;

function isLuExternalMissionID(missionID) {
  const numeric = toInt(missionID, 0);
  return numeric >= LU_EXTERNAL_MISSION_ID_MIN && numeric <= LU_EXTERNAL_MISSION_ID_MAX;
}

/**
 * `readStockMissionIDs()` answers the IDs stock's static table holds; `clearCache()` drops stock's built
 * catalogue. Both belong to missionAuthority, which owns the one instance.
 */
function createExternalMissionContent({ readStockMissionIDs, clearCache }) {
  // source -> { records, agentMap }: one source re-registering never drops another's records.
  const sources = new Map();

  /**
   * Replaces one source's missions. Refused: an ID outside the LU range, one stock already has, one another
   * source holds. The agent map keeps only accepted missions. An empty list removes the source.
   */
  function registerExternalMissions(records = [], agentIDToMissionIDs = {}, source = "default") {
    const sourceKey = String(source || "default");
    const taken = new Set([...readStockMissionIDs()].map(String));
    for (const [key, entry] of sources) {
      if (key !== sourceKey) for (const record of entry.records) taken.add(String(record.missionID));
    }
    const accepted = [];
    const refused = [];
    for (const raw of Array.isArray(records) ? records : []) {
      const missionID = toInt(raw && raw.missionID, 0);
      if (!isLuExternalMissionID(missionID) || taken.has(String(missionID))) {
        refused.push(missionID);
        continue;
      }
      taken.add(String(missionID));
      accepted.push(Object.freeze({ ...structuredClone(raw), missionID }));
    }
    const acceptedIDs = new Set(accepted.map((record) => record.missionID));
    const agentMap = {};
    for (const [agentID, missionIDs] of Object.entries(agentIDToMissionIDs || {})) {
      const kept = [...new Set((Array.isArray(missionIDs) ? missionIDs : []).map((id) => toInt(id, 0)))]
        .filter((id) => acceptedIDs.has(id));
      if (toInt(agentID, 0) > 0 && kept.length > 0) agentMap[String(toInt(agentID, 0))] = kept;
    }
    if (accepted.length > 0) sources.set(sourceKey, { records: accepted, agentMap });
    else sources.delete(sourceKey);
    clearCache();
    return { accepted: [...acceptedIDs], refused };
  }

  /** Adds the registered records to a catalogue stock has just built. Stock's own entries always win. */
  function addTo({ missionsByID, agentIDToMissionIDs }, normalizeMissionRecord) {
    for (const { records, agentMap } of sources.values()) {
      for (const record of records) {
        const key = String(record.missionID);
        if (!missionsByID.has(key)) missionsByID.set(key, normalizeMissionRecord(record, record.missionID));
      }
      for (const [agentID, missionIDs] of Object.entries(agentMap)) {
        if (!agentIDToMissionIDs.has(agentID)) agentIDToMissionIDs.set(agentID, [...missionIDs]);
      }
    }
  }

  return { addTo, registerExternalMissions };
}

/**
 * The next part of a completed LU chain, offered at the same agent through stock's settlement; null = none.
 * A broken LU catalogue can only mean "no continuation".
 */
function continuationMissionID(missionID, agentRecord) {
  try {
    return require("./chains").continuationForMission(missionID, agentRecord) ?? null;
  } catch (_error) {
    return null;
  }
}

/** The stock missions that do not work here are not offered (config/hiddenStockMissions.js, one switch). */
function withoutHiddenStockMissions(missionIDs) {
  const { isHiddenStockMission } = require("../../config/hiddenStockMissions");
  return missionIDs.filter((missionID) => !isHiddenStockMission(missionID));
}

module.exports = {
  withoutHiddenStockMissions, continuationMissionID, createExternalMissionContent, isLuExternalMissionID };
