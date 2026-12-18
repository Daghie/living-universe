"use strict";

// Display evidence only. No scheduler gate reads these fields. A pulse owns its
// recorder; the existing workforce/job walks and candidate visits feed it.
const REASONS = Object.freeze([
  "WORKING", "NO_INPUTS_AT_WORKPLACE", "NO_FREE_SLOT", "AWAITING_DATACORES",
  "NOTHING_TO_BUILD", "TRAVELLING", "AWAITING_SCHEDULER", "AWAITING_BLUEPRINT",
  "JOB_PENDING", "NOT_SCHEDULABLE",
]);
const reasons = new Set(REASONS);
const LEGACY_BLOCKER = "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244";
const active = new Set(["reserving", "running", "output_pending"]);
const time = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.trunc(Number(value)) : 0;

function read(row) {
  return {
    idleReason: reasons.has(row?.idleReason) ? row.idleReason : "AWAITING_SCHEDULER",
    idleSinceMs: reasons.has(row?.idleReason) ? time(row.idleSinceMs) : 0,
  };
}

function workBlocker(row, previous = null) {
  // Retain specific legacy facility restrictions, but retire the #244 placeholder.
  if (previous && previous !== LEGACY_BLOCKER && !reasons.has(previous)) return previous;
  const { idleReason } = read(row);
  return idleReason === "WORKING" ? null : idleReason;
}

function normalize(row) {
  if (!row || typeof row !== "object") return row;
  Object.assign(row, read(row));
  return row;
}

function record(row, reason, nowMs, enteredAtMs = 0) {
  const previous = read(row);
  const observed = row.idleReasonObserved === true || previous.idleSinceMs > 0;
  row.idleReason = reason;
  row.idleSinceMs = previous.idleReason === reason && observed
    ? previous.idleSinceMs
    : time(enteredAtMs) || (observed ? time(nowMs) : 0);
  row.idleReasonObserved = true;
  for (const field of ["industryWorkAvailability", "workAvailability", "productionWorkAvailability"]) {
    if (row[field] && typeof row[field] === "object") {
      row[field].blocker = workBlocker(row, row[field].blocker);
    }
  }
  row.workAvailabilityBlocker = workBlocker(row, row.workAvailabilityBlocker);
}

function createRecorder(nowMs, { getPilot = row => row } = {}) {
  const pilots = new Map(), identities = new Map(), stations = new Map(), jobs = new Map();
  function station(stationID) {
    const key = Number(stationID);
    if (!stations.has(key)) stations.set(key, { evaluated: false, decisions: new Map() });
    return stations.get(key);
  }
  function notePilot(pilot, schedulable, identity) {
    const entry = { pilot, schedulable };
    pilots.set(Number(pilot.pilotID), entry);
    if (identity) identities.set(identity, entry);
  }
  function noteJob(job, reason = null) {
    // Keep only the bounded active-job set, never a second copy of history.
    if (!job || !active.has(job.status)) return;
    jobs.set(job.jobID, { job, reason: reason || jobs.get(job.jobID)?.reason || null });
  }
  function evaluated(stationID) { station(stationID).evaluated = true; }
  function decision(stationID, typeID, reason, score = 0) {
    station(stationID).decisions.set(Number(typeID), { reason, score });
  }
  function candidate(candidate, reason) {
    decision(candidate.station.stationID, candidate.good.typeID, reason, candidate.score);
  }
  function finish({ full = false } = {}) {
    const ownedJobs = new Map();
    const bestByStation = new Map();
    for (const [stationID, workplace] of stations) {
      let best = null;
      for (const item of workplace.decisions.values()) {
        if (!best || item.score > best.score) best = item;
      }
      bestByStation.set(stationID, best);
    }
    for (const { job, reason } of jobs.values()) {
      if (!active.has(job.status)) continue;
      const entry = identities.get(job.manufacturerIdentityID || job.authoritativeManufacturerID) ||
        pilots.get(Number(job.pilotID));
      if (!entry) continue;
      let owned = ownedJobs.get(entry);
      if (!owned) ownedJobs.set(entry, owned = []);
      owned.push({ job, reason });
    }
    for (const entry of pilots.values()) {
      // Identity sync may replace the row during a cooperative yield. Resolve
      // that one row, rather than writing evidence into a detached old object.
      const pilot = getPilot(entry.pilot);
      if (!pilot) continue;
      const { schedulable } = entry;
      const travel = pilot.manufacturerResearchTravel;
      if (travel) {
        record(pilot, "TRAVELLING", nowMs, travel.startedAtMs);
        continue;
      }
      const owned = ownedJobs.get(entry) || [];
      const running = owned.filter(row => row.job.status === "running");
      if (running.length) {
        const began = Math.min(...running.map(row => time(row.job.startedAtMs)).filter(Boolean));
        record(pilot, "WORKING", nowMs, pilot.idleReasonObserved ? 0 : began);
        continue;
      }
      if (owned.length) {
        record(pilot, owned[0].reason || "JOB_PENDING", nowMs);
        continue;
      }
      if (!schedulable) {
        record(pilot, "NOT_SCHEDULABLE", nowMs);
        continue;
      }
      const workplace = stations.get(Number(pilot.stationID));
      if (full) {
        record(pilot, "NO_FREE_SLOT", nowMs);
      } else if (workplace?.evaluated || workplace?.decisions.size) {
        // The scheduler's highest-ranked remaining line explains this workplace.
        // A successful start removes that line; its owner is handled above.
        const best = bestByStation.get(Number(pilot.stationID));
        record(pilot, best?.reason || "NOTHING_TO_BUILD", nowMs);
      } else if (["WORKING", "TRAVELLING", "JOB_PENDING"].includes(read(pilot).idleReason)) {
        // The old work ended, but this region was not planned this pulse.
        record(pilot, "AWAITING_SCHEDULER", nowMs);
      } else {
        normalize(pilot);
        pilot.workAvailabilityBlocker = workBlocker(pilot, pilot.workAvailabilityBlocker);
      }
    }
  }
  function started(candidate, job) {
    noteJob(job);
    station(candidate.station.stationID).decisions.delete(Number(candidate.good.typeID));
  }
  return { notePilot, noteJob, evaluated, decision, candidate, started, finish };
}

module.exports = { REASONS, read, workBlocker, normalize, record, createRecorder };
