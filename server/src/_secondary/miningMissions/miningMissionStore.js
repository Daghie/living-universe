"use strict";

// The durable half of the mining mission layer.
//
// A mission's whole point is that it outlives the thing running it. Its phase,
// the system it is working, the systems it has already tried and how long is
// left on the current wait are all on disk, so a restart resumes a mission in
// flight instead of losing it and the ore with it.
//
// One gameStore table, per CLAUDE.md -- not a second SQLite file. Two row
// groups: the missions themselves, and the demands they were raised against.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const { getSyncWaitMs } = require("../persistenceSyncBudget");

const createTableRepository = (...args) => engine.tableRepository.createTableRepository(...args);

const MISSION_TABLE = "miningMissionState";

// Completed missions are kept so a demand can be audited after the fact, but
// not forever. The oldest fall off the front once the table is over this.
const DEFAULT_MAX_CLOSED_MISSIONS = 2_000;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// gameStore paths are slash-separated, so a key that could carry a slash would
// address a different row than the one it names.
function isSafeSegment(value) {
  return /^[A-Za-z0-9_:.-]+$/.test(String(value || ""));
}

function createMiningMissionStore(options = {}) {
  const repo = options.repo || createTableRepository("service:mining", { strict: true });
  const maxClosedMissions = Math.max(
    50,
    toInt(options.maxClosedMissions, DEFAULT_MAX_CLOSED_MISSIONS),
  );

  let ensured = false;
  function ensureTable() {
    if (ensured) {
      return;
    }
    repo.ensureTable(MISSION_TABLE);
    ensured = true;
  }

  function readGroup(group) {
    ensureTable();
    const result = repo.read(MISSION_TABLE, `/${group}`);
    return result && result.success && result.data && typeof result.data === "object"
      ? result.data
      : {};
  }

  function writeRow(group, key, value) {
    ensureTable();
    if (!isSafeSegment(key)) {
      return { success: false, errorMsg: "UNSAFE_ROW_KEY" };
    }
    const result = repo.write(MISSION_TABLE, `/${group}/${key}`, cloneValue(value));
    return result && result.success === true
      ? { success: true }
      : { success: false, errorMsg: String(result && result.errorMsg || "WRITE_FAILED") };
  }

  function removeRow(group, key) {
    ensureTable();
    if (!isSafeSegment(key)) {
      return false;
    }
    const result = repo.remove(MISSION_TABLE, `/${group}/${key}`);
    return Boolean(result && (
      result.success === true ||
      result.errorMsg === "ENTRY_NOT_FOUND"
    ));
  }

  function listMissions() {
    return Object.values(readGroup("missionsByID"))
      .filter((mission) => mission && typeof mission === "object")
      .map(cloneValue)
      .sort((left, right) => (
        toInt(left.createdAtMs, 0) - toInt(right.createdAtMs, 0) ||
        String(left.missionID || "").localeCompare(String(right.missionID || ""))
      ));
  }

  // Missions the tick still has work for: not closed, or closed but still
  // carrying a flight release to finish. Only those rows are cloned, so the
  // cost does not grow with the closed history.
  function listUnsettledMissions(closedPhases) {
    return Object.values(readGroup("missionsByID"))
      .filter((mission) => mission && typeof mission === "object" && (
        !closedPhases.has(String(mission.phase || "")) || Boolean(mission.pendingFlightRelease)
      ))
      .map(cloneValue)
      .sort((left, right) => (
        toInt(left.createdAtMs, 0) - toInt(right.createdAtMs, 0) ||
        String(left.missionID || "").localeCompare(String(right.missionID || ""))
      ));
  }

  function getMission(missionID) {
    const mission = readGroup("missionsByID")[String(missionID || "")];
    return mission ? cloneValue(mission) : null;
  }

  function saveMission(mission) {
    return writeRow("missionsByID", String(mission && mission.missionID || ""), mission);
  }

  function removeMission(missionID) {
    return removeRow("missionsByID", String(missionID || ""));
  }

  // Closed missions are history, and history is bounded. The open ones are
  // never swept -- a mission still in flight is the thing this table exists for.
  // Neither is a closed one that still carries a flight release: that marker is
  // the only record that a flight (and its cargo) has yet to be handed back.
  function pruneClosedMissions(closedPhases, pendingMissionIDs = new Set()) {
    // Reads the live rows without cloning; this runs on every tick.
    const closed = Object.values(readGroup("missionsByID"))
      .filter((mission) => mission && typeof mission === "object" &&
      closedPhases.has(String(mission.phase || "")) && !mission.pendingFlightRelease &&
      !pendingMissionIDs.has(String(mission.missionID)));
    if (closed.length <= maxClosedMissions) {
      return 0;
    }
    const excess = closed
      .sort((left, right) => toInt(left.closedAtMs, 0) - toInt(right.closedAtMs, 0))
      .slice(0, closed.length - maxClosedMissions)
      .map((mission) => mission.missionID);
    let removed = 0;
    for (const missionID of excess) {
      if (removeMission(missionID)) {
        removed += 1;
      }
    }
    return removed;
  }

  function listDemands() {
    return Object.values(readGroup("demandsByID"))
      .filter((demand) => demand && typeof demand === "object")
      .map(cloneValue);
  }

  function saveDemand(demand) {
    return writeRow("demandsByID", String(demand && demand.demandID || ""), demand);
  }

  function removeDemand(demandID) {
    return removeRow("demandsByID", String(demandID || ""));
  }

  function flush() {
    ensureTable();
    if (typeof repo.flushTableSync !== "function") {
      return { success: false, errorMsg: "DURABLE_FLUSH_UNAVAILABLE" };
    }
    const result = repo.flushTableSync(MISSION_TABLE, { syncWaitMs: getSyncWaitMs() });
    return result && result.success
      ? { success: true }
      : { ...result, success: false,
        ...(result && (result.pending || result.busy || result.timedOut) ? { pending: true, errorMsg: "MISSION_FLUSH_PENDING" }
          : { errorMsg: String(result && result.errorMsg || "FLUSH_FAILED") }) };
  }

  return {
    MISSION_TABLE,
    listMissions,
    listUnsettledMissions,
    getMission,
    saveMission,
    removeMission,
    pruneClosedMissions,
    listDemands,
    saveDemand,
    removeDemand,
    flush,
  };
}

module.exports = {
  MISSION_TABLE,
  DEFAULT_MAX_CLOSED_MISSIONS,
  createMiningMissionStore,
};
