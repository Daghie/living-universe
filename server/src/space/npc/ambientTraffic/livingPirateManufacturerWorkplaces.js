"use strict";

const identity = require("./manufacturerIndustryIdentityBridge");
const { getEmployer } = require("./factionProductionOwners");
const { policy } = require("./livingPirateIndustryStations");
const ACTIVE = new Set(["reserving", "running", "output_pending"]);
const TERMINAL = new Set(["completed", "delivered", "cancelled", "failed", "lost", "released", "closed", "expired"]);

function hasReservation(row) {
  if (!row) return false;
  return Boolean(row.retirementOperationID || row.researchReservation || row.projectReservation ||
    row.activeJourney || row.manufacturingJourney || row.researchJourney ||
    row.reservationID ||
    ["reserved", "reserving", "active", "pending", "running"].includes(String(row.reservationState || "")));
}

function retirementManufacturers(actors) {
  return identity.listManufacturerActors(actors).map(actor => ({ actorID: String(actor.actorID),
    corporationID: Number(actor.corporationID), factionID: Number(actor.factionID) }));
}

function linkReplacementWorkplaces(retirement, actors) {
  const inherited = retirement.replacement.manufacturerWorkplaceInheritances ||= [];
  const used = new Set(inherited.map(row => String(row.predecessorActorID)));
  for (const actor of identity.listManufacturerActors(actors)) {
    const existing = inherited.find(row => row.actorID === actor.actorID);
    if (existing) {
      actor.manufacturerWorkplacePredecessorActorID = existing.predecessorActorID;
      continue;
    }
    const predecessor = (retirement.manufacturerPredecessors || []).find(row => !used.has(row.actorID) &&
      row.corporationID === Number(actor.corporationID) && row.factionID === Number(actor.factionID));
    if (!predecessor) continue;
    actor.manufacturerWorkplacePredecessorActorID = predecessor.actorID;
    inherited.push({ actorID: actor.actorID, predecessorActorID: predecessor.actorID });
    used.add(predecessor.actorID);
  }
}

function assignWorkplaces(state, actors, stations, nowMs, authorize = () => true, projectionMatches = () => true) {
  const stationByID = new Map(stations.map(s => [Number(s.stationID), s]));
  const factories = new Map(stations.filter(s => s.selectedPirateIndustryStation && s.pirateFacility)
    .map(s => [Number(s.factionID), s]));
  const actorsByID = new Map(identity.listManufacturerActors(actors).map(actor => [String(actor.actorID), actor]));
  const groups = new Map();
  const predecessorRows = new Map();
  for (const row of Object.values(state.industryPilots || {})) {
    if (row.pirateWorkplaceAssignment && row.identitySource === "living-universe-manufacturer-actor") {
      predecessorRows.set(String(row.authoritativeActorID), row);
    }
    if (row.identityStatus !== "authoritative" || row.countsAsPopulation === false || row.retirementOperationID) continue;
    const actor = actorsByID.get(String(row.authoritativeActorID));
    const employer = getEmployer(row.corporationID), factory = factories.get(Number(row.factionID));
    if (!actor || !employer?.pirate || !factory || employer.corporationID !== Number(factory.corporationID) ||
        employer.factionID !== Number(row.factionID) || Number(actor.corporationID) !== employer.corporationID) continue;
    if (!groups.has(employer.factionID)) groups.set(employer.factionID, []);
    groups.get(employer.factionID).push({ row, actor, factory });
  }
  let changed = false;
  const unresolvedInheritance = new Set();
  for (const entries of groups.values()) for (const { row, actor } of entries) {
    const predecessorID = String(actor.manufacturerWorkplacePredecessorActorID || "");
    if (row.pirateWorkplaceAssignment || !predecessorID) continue;
    const previous = predecessorRows.get(predecessorID);
    const assignment = previous?.pirateWorkplaceAssignment;
    if (!actor.retirementReplacementOperationID || predecessorID === String(actor.actorID) ||
        !assignment || assignment.revision !== policy.revision ||
        Number(previous.corporationID) !== Number(row.corporationID) ||
        Number(previous.factionID) !== Number(row.factionID) ||
        Number(assignment.corporationID) !== Number(row.corporationID) ||
        Number(assignment.factionID) !== Number(row.factionID)) {
      unresolvedInheritance.add(String(row.authoritativeActorID));
      if (row.manufacturerWorkplaceInheritancePending !== true) changed = true;
      row.manufacturerWorkplaceInheritancePending = true;
      continue;
    }
    // The old workforce row remains durable migration history after retirement.
    // Transfer its exact assignment, including a pending destination, before any
    // new-hire balancing. Ship home and fit custody stay on the new actor.
    row.stationID = Number(previous.stationID);
    row.systemID = Number(previous.systemID);
    row.securityBand = previous.securityBand;
    row.pirateWorkplaceAssignment = { ...assignment, inheritedFromActorID: predecessorID,
      retirementOperationID: actor.retirementReplacementOperationID };
    delete row.manufacturerWorkplaceInheritancePending;
    changed = true;
  }
  const pending = [], actorUpdates = [], work = { jobsVisited: 0, reservationRowsVisited: 0 };
  for (const entries of groups.values()) {
    entries.sort((a, b) => String(a.row.manufacturerIdentityID).localeCompare(String(b.row.manufacturerIdentityID)));
    const extraCount = Math.floor(entries.length / 2);
    const allocatedExtra = entries.filter(({ row, factory }) => row.pirateWorkplaceAssignment?.revision === policy.revision &&
      Number(row.pirateWorkplaceAssignment.stationID) === Number(factory.stationID)).length;
    // Persist the complete roster decision before anybody can move. Never
    // reselect its people because a busy worker finishes or a row is reordered.
    const unassigned = entries.filter(({ row }) => !row.pirateWorkplaceAssignment &&
      !unresolvedInheritance.has(String(row.authoritativeActorID)));
    const needed = Math.max(0, extraCount - allocatedExtra);
    for (const [index, entry] of unassigned.entries()) {
      const { row, factory } = entry;
      const destination = index >= unassigned.length - needed ? Number(factory.stationID) : Number(row.stationID);
      row.pirateWorkplaceAssignment = { revision: policy.revision, factionID: Number(row.factionID),
        corporationID: Number(row.corporationID), sourceStationID: Number(row.stationID),
        stationID: destination, status: destination === Number(row.stationID) ? "assigned" : "waiting",
        decidedAtMs: nowMs, completedAtMs: destination === Number(row.stationID) ? nowMs : null };
      changed = true;
    }
    for (const entry of entries) {
      const assignment = entry.row.pirateWorkplaceAssignment;
      if (assignment?.revision !== policy.revision || assignment.corporationID !== Number(entry.row.corporationID) ||
          assignment.factionID !== Number(entry.row.factionID)) continue;
      if (Number(assignment.stationID) !== Number(entry.row.stationID)) pending.push(entry);
    }
  }
  // One synchronous index for the whole move batch, discarded before returning.
  // Once everybody is assigned there are no extra job/reservation scans.
  const busyIdentities = new Set(), busyPilots = new Set();
  const remember = row => {
    const key = identity.getIdentityID(row);
    if (key) busyIdentities.add(key);
    if (Number(row.pilotID || row.workerID || row.personID) > 0) busyPilots.add(Number(row.pilotID || row.workerID || row.personID));
  };
  if (pending.length) {
    for (const job of Object.values(state.industryJobs || {})) {
      work.jobsVisited++;
      if (ACTIVE.has(String(job.status))) remember(job);
    }
    for (const collection of ["industryReservations", "researchReservations", "reservations", "researchProjects", "manufacturerResearchWorkflows"]) {
      for (const row of Object.values(state[collection] || {})) {
        work.reservationRowsVisited++;
        if (!TERMINAL.has(String(row.status || row.state))) remember(row);
      }
    }
    for (const { row, actor, factory } of pending) {
      const assignment = row.pirateWorkplaceAssignment;
      if (Number(assignment.stationID) !== Number(factory.stationID) || !authorize(row.corporationID, factory.stationID) ||
          busyIdentities.has(identity.getIdentityID(row)) || busyPilots.has(Number(row.pilotID)) ||
          hasReservation(row) || hasReservation(actor) || row.activeWorkID || actor.activeWorkID) continue;
      // An actor's stockReservationID is its issued ship/fit custody receipt,
      // not an industry reservation. Its home and that receipt stay untouched.
      row.stationID = Number(factory.stationID);
      row.systemID = Number(factory.systemID);
      row.securityBand = Number(factory.security) <= 0 ? "nullsec" : "lowsec";
      assignment.status = "assigned";
      assignment.completedAtMs = nowMs;
      changed = true;
    }
  }
  for (const entries of groups.values()) for (const { row, actor } of entries) {
    const assignment = row.pirateWorkplaceAssignment;
    if (unresolvedInheritance.has(String(row.authoritativeActorID))) {
      row.industryWorkAvailability = { ...row.industryWorkAvailability, schedulerEligible: false,
        blocker: "WORKPLACE_INHERITANCE_SOURCE_MISSING" };
      row.workAvailability = row.industryWorkAvailability;
      row.workAvailabilityBlocker = row.industryWorkAvailability.blocker;
      continue;
    }
    if (!assignment) continue;
    row.industryWorkAvailability = identity.buildIndustryWorkAvailability(row, stationByID);
    if (assignment.status === "waiting") {
      row.industryWorkAvailability = { ...row.industryWorkAvailability, schedulerEligible: false,
        blocker: "WORKPLACE_MOVE_WAITING_FOR_CURRENT_WORK" };
    }
    row.workAvailability = row.industryWorkAvailability;
    row.workAvailabilityBlocker = row.industryWorkAvailability.blocker;
    if (assignment.status === "assigned" && (Number(actor.manufacturerWorkplaceStationID) !== Number(row.stationID) ||
        Number(actor.manufacturerWorkplaceSystemID) !== Number(row.systemID) || !projectionMatches(actor, row))) {
      actorUpdates.push({ actorID: actor.actorID, corporationID: row.corporationID,
        stationID: row.stationID, systemID: row.systemID });
    }
  }
  return { changed, actorUpdates, work, waiting: pending.filter(e => e.row.pirateWorkplaceAssignment.status === "waiting").length };
}

module.exports = { assignWorkplaces, retirementManufacturers, linkReplacementWorkplaces };
