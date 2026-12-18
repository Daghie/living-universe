"use strict";
const path = require("path");
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const territory = require(path.join(__dirname, "livingEmpireTerritory"));
const empireHosting = require(path.join(__dirname, "livingEmpireHosting"));
const specialties = require("./livingSpecialtyProtection");

function policyFor(worldData, getRegionalFaction, policy) {
  // Saved pre-restructure territory policies keep their original employers,
  // including during resizing. Migration is a separate, custody-aware operation.
  if (policy && !policy.employerRegistryRevision) return policy;
  // Planners iterate the grants, so a plan saved under the hosting rule is
  // expanded back to the list here; livingEmpireHosting compacts it again on save.
  const hosting = [...(empireHosting.expand(policy, worldData)?.hosting || [])];
  if (!policy) hosting.push(...empireHosting.ruleGrants(worldData));
    return { ...(!policy ? { empireTerritoryRevision: territory.revision, lowsecDeploymentRevision: 1 } : {}),
    ...policy, employerRegistryRevision: employers.REVISION, hosting };
}

function templatesFor(templates, legacy) {
  if (legacy) return templates;
  const result = templates.map(row => ({ ...row }));
  const patrol = result.find(row => row.family === "police");
  if (!patrol) return result;
  // Half the existing security flight budget patrols. One quarter waits for
  // defence assignments and one quarter for escort assignments. No extra pilots.
  const reserve = Math.floor(patrol.count / 4);
  for (const family of ["defence", "escort"]) result.find(row => row.family === family).count = reserve;
  patrol.count -= reserve * 2;
  return result;
}

function placeReserve(state, flight, nowMs) {
  const employer = specialties.employer(flight);
  if (!employer && flight.family !== "salvage") return;
  flight.employerSpecialty = (employer?.specialty || "salvage");
  for (const id of flight.actorIDs) {
    state.actors[id].employerSpecialty = (employer?.specialty || "salvage");
    state.actors[id].profession = (employer?.specialty || "salvage");
  }
  if (!employer?.reserve && flight.family !== "salvage") return;
  flight.phase = "docked";
  flight.currentNodeIndex = flight.homeNodeIndex;
  flight.currentSystemID = flight.homeSystemID;
  flight.virtualTravel = null;
  flight.nextTransitionAtMs = nowMs + 60_000;
  flight.lastTransitionReason = `${(employer?.specialty || "salvage")}-reserve-ready`;
  for (const id of flight.actorIDs) state.actors[id].currentSystemID = flight.homeSystemID;
}

function holdReserve(flight, nowMs, mark) {
  const employer = specialties.employer(flight);
  if (!employer?.reserve || flight.missionJourney || flight.encounterID) return false;
  // Upgrading a travelling pirate convoy must let it finish its old return.
  if (employer.pirate && (flight.phase !== "docked" ||
      Number(flight.currentSystemID) !== Number(flight.homeSystemID))) return false;
  flight.nextTransitionAtMs = nowMs + 60_000;
  flight.lastTransitionReason = `${(employer?.specialty || "salvage")}-reserve-ready`;
  mark(flight, { actors: false });   // T3d: a re-armed reserve wait changes flight fields only
  return true;
}

function summarize(state) {
  const rows = employers.EMPLOYERS.map(employer => ({ corporationID: employer.corporationID,
    corporationName: employer.corporationName, factionID: employer.factionID,
    specialty: (employer?.specialty || "salvage"), shipPilots: 0, reservePilots: 0, flights: 0 }));
  const byID = new Map(rows.map(row => [row.corporationID, row]));
  for (const flight of Object.values(state.flights || {})) {
    const row = byID.get(flight.homeCorporationID);
    if (!row) continue;
    row.flights++;
    row.shipPilots += flight.actorIDs.length;
    if (employers.getEmployer(row.corporationID).reserve) row.reservePilots += flight.actorIDs.length;
  }
  return { employers: rows, shipPilots: Object.keys(state.actors || {}).length,
    industryWorkersIncluded: false,
    missing: rows.filter(row => !row.shipPilots).map(row => ({ corporationID: row.corporationID,
      specialty: row.specialty, reason: "No suitable base/route or insufficient pilot budget" })) };
}
module.exports = { policyFor, templatesFor, placeReserve, holdReserve, summarize };
