"use strict";

// One owner per loaded economy. Authoritative totals and completion receipts
// share the job's economy checkpoint; only the expiry queues are disposable.
const DAY_MS = 86_400_000;
const RETAINED_DAYS = 30;
const ACTIVITIES = new Set(["manufacturing", "invention", "copying"]);
const JOB_NUMBER = /^LEI-(\d+)$/;
const integer = value => Math.max(0, Math.trunc(Number(value) || 0));
const jobNumber = id => integer(JOB_NUMBER.exec(String(id))?.[1]);

function createIndustryHistory({ getFactionID, getOnlineMs, createQueue,
  isUnfinished = job => !["completed", "failed", "adjustment_conflict"].includes(String(job.status)) }) {
  const indexes = new WeakMap();

  function ensure(state, nowMs) {
    const onlineMs = integer(getOnlineMs());
    state.industryJobs ||= {};
    state.industryDailyTotals ||= {};
    let index = indexes.get(state);
    if (index && index.jobs === state.industryJobs && index.totals === state.industryDailyTotals) {
      state.industryHistory.onlineMs = Math.max(state.industryHistory.onlineMs, onlineMs);
      return index;
    }
    const legacy = !state.industryHistory;
    state.industryHistory ||= { revision: 1, startedAtMs: nowMs, startedOnlineMs: onlineMs,
      onlineMs, allocatedThrough: Math.max(0, integer(state.nextIndustryJobNumber) - 1), awaiting: {} };
    const history = state.industryHistory;
    history.onlineMs = Math.max(integer(history.onlineMs), onlineMs);
    index = { jobs: state.industryJobs, totals: state.industryDailyTotals,
      detail: createQueue(), daily: createQueue(), jobsIndexed: 0, totalsIndexed: 0,
      detailsExpired: 0, totalsExpired: 0 };
    // Existing detail stays intact. Historical online timestamps were never
    // saved, so daily totals begin here rather than inventing old online days.
    for (const job of Object.values(state.industryJobs || {})) {
      index.jobsIndexed += 1;
      if (legacy) {
        history.allocatedThrough = Math.max(history.allocatedThrough, jobNumber(job.jobID));
        if (isUnfinished(job)) history.awaiting[job.jobID] = true;
      }
      if (["completed", "failed"].includes(job.status)) scheduleDetail(index, job, nowMs);
    }
    for (const row of Object.values(state.industryDailyTotals)) {
      index.totalsIndexed += 1;
      index.daily.schedule(row.totalID, (row.onlineDay + RETAINED_DAYS - 1) * DAY_MS);
    }
    indexes.set(state, index);
    return index;
  }

  function scheduleDetail(index, job, nowMs) {
    // The existing Industry counter includes the exact 24-hour boundary.
    // Detail expires on wall-clock time, unlike the online-day totals, so
    // downtime shortens the window.
    index.detail.schedule(job.jobID,
      (integer(job.completedAtMs) || integer(job.updatedAtMs) || nowMs) + DAY_MS + 1);
  }

  function allocated(state, jobID, nowMs) {
    ensure(state, nowMs);
    const history = state.industryHistory;
    history.allocatedThrough = Math.max(history.allocatedThrough, jobNumber(jobID));
    history.awaiting[jobID] = true;
  }

  function failed(state, job, nowMs) {
    const index = ensure(state, nowMs);
    delete state.industryHistory.awaiting[job.jobID];
    scheduleDetail(index, { ...job, completedAtMs: nowMs }, nowMs);
  }

  function completed(state, job, nowMs, mutations = {}) {
    const index = ensure(state, nowMs);
    const history = state.industryHistory;
    const number = jobNumber(job.jobID);
    if (job.industryHistoryRecorded === true ||
        (!history.awaiting[job.jobID] && (!number || number <= history.allocatedThrough))) return false;
    const factionID = integer(getFactionID(job.corporationID));
    const activity = String(job.activity || "manufacturing");
    const onlineDay = Math.floor(history.onlineMs / DAY_MS) + 1;
    if (factionID && ACTIVITIES.has(activity)) {
      const totalID = `${onlineDay}:${factionID}:${integer(job.productTypeID)}:${activity}`;
      const row = state.industryDailyTotals[totalID] ||= {
        totalID, factionID, typeID: integer(job.productTypeID), activity, onlineDay,
        jobs: 0, units: 0, successes: 0, failures: 0, copies: 0, copyRuns: 0,
      };
      row.jobs += 1;
      if (activity === "manufacturing") row.units += integer(job.productQuantity);
      if (activity === "invention") {
        row[job.inventionSucceeded === true ? "successes" : "failures"] += 1;
        if (job.inventionSucceeded === true) {
          row.copies += 1;
          row.copyRuns += integer(job.inventionCopy?.runs);
        }
      }
      if (activity === "copying") { row.copies += 1; row.copyRuns += integer(job.copyRuns); }
      index.daily.schedule(totalID, (onlineDay + RETAINED_DAYS - 1) * DAY_MS);
      mutations.changed?.("industryDailyTotals", totalID);
    }
    history.allocatedThrough = Math.max(history.allocatedThrough, number);
    delete history.awaiting[job.jobID];
    job.completedOnlineMs = history.onlineMs;
    job.industryHistoryRecorded = true;
    scheduleDetail(index, { ...job, completedAtMs: nowMs }, nowMs);
    mutations.changed?.("industryJobs", job.jobID);
    for (const id of [job.blueprintAssetID, job.inventedBlueprintAssetID, job.copiedBlueprintAssetID]) {
      if (id) {
        if (state.industryBlueprints?.[id]) mutations.changed?.("industryBlueprints", id);
        else mutations.removed?.("industryBlueprints", id);
      }
    }
    if (job.pilotID) mutations.changed?.("industryPilots", job.pilotID);
    mutations.meta?.();
    return true;
  }

  // `limit` (X3 n2): at most that many removals in this call; a due entry that is not popped stays due in its queue for the next call (nothing is lost, nothing is re-ordered).
  function prune(state, nowMs, mutations = {}, limit = Infinity) {
    const index = ensure(state, nowMs);
    let detail = 0, daily = 0, entry;
    while (detail + daily < limit && (entry = index.detail.popDue(nowMs))) {
      const job = state.industryJobs[entry.key];
      if (["completed", "failed"].includes(job?.status)) {
        delete state.industryJobs[entry.key]; detail += 1;
        mutations.removed?.("industryJobs", entry.key);
      }
    }
    while (detail + daily < limit && (entry = index.daily.popDue(state.industryHistory.onlineMs))) {
      delete state.industryDailyTotals[entry.key];
      daily += 1;
      mutations.removed?.("industryDailyTotals", entry.key);
    }
    index.detailsExpired += detail;
    index.totalsExpired += daily;
    return { detail, daily };
  }

  return { ensure, allocated, completed, failed, prune,
    stats: state => { const index = indexes.get(state); return index && {
      jobsIndexed: index.jobsIndexed, totalsIndexed: index.totalsIndexed,
      detailsExpired: index.detailsExpired, totalsExpired: index.totalsExpired,
      detailQueueSize: index.detail.size, dailyQueueSize: index.daily.size,
    }; } };
}

// A read-only projection, shared by the live Industry bridge and its reader.
// No job scan or mutation; daily totals never masquerade as completed jobs.
function projectIndustryHistory(state, factionID = 0) {
  const history = state.industryHistory;
  const firstDay = Math.floor(integer(history?.onlineMs) / DAY_MS) + 2 - RETAINED_DAYS;
  return {
    available: Boolean(history && state.industryDailyTotals),
    reason: history && !state.industryDailyTotals ? "industry daily total rows were not loaded" : null,
    detailClock: "wall", detailWindowMs: DAY_MS,
    totalsClock: "online", retainedDays: RETAINED_DAYS,
    onlineMs: history ? integer(history.onlineMs) : null,
    startedAtMs: history?.startedAtMs ?? null, startedOnlineMs: history?.startedOnlineMs ?? null,
    dailyTotals: Object.values(state.industryDailyTotals || {}).filter(row =>
      row.onlineDay >= firstDay && (!factionID || row.factionID === factionID)).map(row => ({ ...row })),
  };
}

module.exports = { createIndustryHistory, projectIndustryHistory, DAY_MS, RETAINED_DAYS };
