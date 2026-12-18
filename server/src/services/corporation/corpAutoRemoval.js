"use strict";

const { randomUUID } = require("node:crypto");
const config = require("../../config");
const database = require("../../gameStore");
const log = require("../../utils/logger");
const { getNextClusterDowntimeAtMs } = require("../_shared/clusterDowntime");
const {
  CORPORATION_RUNTIME_TABLE,
  ensureRuntimeInitialized,
  getCorporationMember,
  getCorporationRuntime,
  updateCorporationRuntime,
} = require("./corporationRuntimeState");

const JOB_TYPE = "corporation.auto-remove-member";
let scheduler = null;

function getPendingRemovals(corporationID) {
  return getCorporationRuntime(corporationID)?.pendingAutoKicks || [];
}

function getPendingRows(corporationID) {
  return getPendingRemovals(corporationID)
    .filter((entry) => {
      if (Array.isArray(entry)) return true;
      if (!entry?.requestID) return false;
      const member = getCorporationMember(corporationID, entry.characterID);
      return member && String(member.startDate) === entry.memberStartDate;
    })
    .map((entry) => Array.isArray(entry)
      ? entry : [entry.characterID, entry.kickedByCharacterID]);
}

function getPendingRemovalForMember(corporationID, member) {
  return getPendingRemovals(corporationID).find((entry) => entry?.requestID &&
    entry.characterID === Number(member.characterID) && entry.memberStartDate === String(member.startDate));
}

function buildJob(corporationID, entry) {
  return {
    jobID: `${JOB_TYPE}:${entry.requestID}`,
    type: JOB_TYPE,
    dueAtMs: entry.dueAtMs,
    payload: { corporationID, requestID: entry.requestID },
  };
}

function saveRemovals(corporationID, update) {
  const write = updateCorporationRuntime(corporationID, (runtime) => {
    runtime.pendingAutoKicks = update(runtime.pendingAutoKicks);
    return runtime;
  });
  return write?.success && database.flushTableSync(CORPORATION_RUNTIME_TABLE)?.success;
}

function queueRemoval(corporationID, member, kickedByCharacterID, sanctioned) {
  const memberID = Number(member.characterID);
  const memberStartDate = String(member.startDate);
  const existing = getPendingRemovalForMember(corporationID, member);
  const entry = existing ? { ...existing, sanctioned: existing.sanctioned || sanctioned } : {
    requestID: randomUUID(),
    characterID: memberID,
    memberStartDate,
    kickedByCharacterID,
    sanctioned,
    dueAtMs: getNextClusterDowntimeAtMs(Date.now(), config.clusterDowntimeStarts),
  };
  if (!saveRemovals(corporationID, (entries) => [
    ...entries.filter((row) => Number(Array.isArray(row) ? row[0] : row?.characterID) !== memberID),
    entry,
  ])) {
    return { success: false, errorMsg: "CORPORATION_AUTO_REMOVAL_WRITE_FAILED" };
  }
  if (scheduler) {
    void scheduler.schedule(buildJob(corporationID, entry)).catch((error) => {
      log.warn(`[CorpAutoRemoval] Could not schedule ${entry.requestID}: ${error.message}`);
    });
  }
  return { success: true, queued: true };
}

function bindDurableScheduler(nextScheduler) {
  scheduler = nextScheduler;
}

function unbindDurableScheduler(currentScheduler) {
  if (scheduler === currentScheduler) scheduler = null;
}

async function reconcileDurableRemovals() {
  let scheduled = 0;
  if (!scheduler) return { scheduled };
  for (const [corporationID, runtime] of Object.entries(ensureRuntimeInitialized().corporations)) {
    for (const entry of runtime.pendingAutoKicks || []) {
      if (entry?.requestID) {
        await scheduler.schedule(buildJob(Number(corporationID), entry));
        scheduled += 1;
      }
    }
  }
  return { scheduled };
}

function handleJob(job, { nowMs = Date.now() } = {}) {
  const { corporationID, requestID } = job.payload || {};
  if (job.type !== JOB_TYPE || job.jobID !== `${JOB_TYPE}:${requestID}`) {
    throw new Error("Invalid corporation Auto Removal job");
  }
  const entry = getPendingRemovals(corporationID).find((row) => row?.requestID === requestID);
  if (!entry) return;
  if (nowMs < entry.dueAtMs) throw new Error("Corporation Auto Removal is not due");
  const result = require("./corpRegistryRuntime").applyPendingAutoRemoval(corporationID, entry);
  if (!result.success) throw new Error(result.errorMsg || "Corporation Auto Removal failed");
  if (!saveRemovals(corporationID, (entries) => entries.filter((row) => row?.requestID !== requestID))) {
    throw new Error("Could not clear the completed corporation Auto Removal entry");
  }
}

module.exports = {
  JOB_TYPE,
  bindDurableScheduler,
  getPendingRemovalForMember,
  getPendingRows,
  handleJob,
  queueRemoval,
  reconcileDurableRemovals,
  unbindDurableScheduler,
};
