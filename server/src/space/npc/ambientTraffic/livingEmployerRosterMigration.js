"use strict";

// This is a population migration policy, not a stock or hosting authority.
// Reconciliation owns its lifetime; no per-tick world scan is introduced here.
const placement = require("./livingFactionPlacementPolicy");
const employers = require("../../../services/corporation/empireEmployers");
const affiliations = require("./livingUniverseAffiliations");
const empireTerritory = require("./livingEmpireTerritory");

const REVISION = 3;
const RETRY_MS = 30_000;
const allowedByFaction = new Map(placement.ACTIVE_FACTION_IDS.map(id => [Number(id), new Set()]));
for (const corporationID of placement.listCoveredCorporationIDs()) {
  const corporation = employers.getEmployer(corporationID) || affiliations.CORPORATIONS[corporationID];
  allowedByFaction.get(Number(corporation && corporation.factionID))?.add(Number(corporationID));
}

function allowed(corporationID, factionID) {
  return allowedByFaction.get(Number(factionID))?.has(Number(corporationID)) === true;
}

function inspect(state) {
  const offRosterActorIDs = [];
  const inconsistentFlightIDs = [];
  const corporationIDsByFaction = new Map();
  for (const [actorID, actor] of Object.entries(state.actors || {})) {
    const factionID = Number(actor.factionID);
    if (!corporationIDsByFaction.has(factionID)) corporationIDsByFaction.set(factionID, new Set());
    corporationIDsByFaction.get(factionID).add(Number(actor.corporationID));
    if (!allowed(actor.corporationID, factionID)) offRosterActorIDs.push(actorID);
  }
  for (const [flightID, flight] of Object.entries(state.flights || {})) {
    if (!reusableFlight(state, flight)) inconsistentFlightIDs.push(flightID);
  }
  return {
    offRosterActorIDs,
    inconsistentFlightIDs,
    factions: [...allowedByFaction].map(([factionID, ids]) => ({
      factionID, targetCorporationIDs: [...ids].sort((a, b) => a - b),
      populatedCorporationIDs: [...(corporationIDsByFaction.get(factionID) || [])].sort((a, b) => a - b),
      missingCorporationIDs: [...ids].filter(id => !corporationIDsByFaction.get(factionID)?.has(id)),
    })),
  };
}

function reusableFlight(state, flight) {
  return Boolean(flight && Number(flight.homeCorporationID) > 0 &&
    Array.isArray(flight.actorIDs) && flight.actorIDs.length > 0 &&
    flight.actorIDs.every(id => {
      const actor = state.actors && state.actors[id];
      return actor && String(actor.flightID) === String(flight.flightID) &&
        Number(actor.corporationID) === Number(flight.homeCorporationID) &&
        Number(actor.factionID) === Number(flight.homeFactionID);
    }));
}

function required(state, target, inspection = inspect(state)) {
  if (Number(target) < 1000 || Object.keys(state.actors || {}).length === 0) return false;
  const migration = state.populationMigration && state.populationMigration.employerRosterMigration;
  return !state.corporateTerritories?.rules?.employerRegistryRevision ||
    Number(migration?.revision || 0) < REVISION ||
    (!migration?.preservesExistingPilots &&
      (inspection.offRosterActorIDs.length > 0 || Object.keys(state.actors || {}).length >= 1000 &&
        inspection.factions.some(row => row.missingCorporationIDs.length))) ||
    inspection.inconsistentFlightIDs.length > 0 ||
    Boolean(migration && migration.status !== "complete");
}

// The saved bases remain the authority for existing jobs and workplaces. New
// capacity may use additional bases from the legally planned saved policy;
// reconciliation must not revoke or relocate the old workers' bases.
function retainTerritories(saved, planned) {
  if (!saved) return planned;
  if (!planned) return saved;
  const corporations = new Map((saved.corporations || []).map(row => [Number(row.corporationID), row]));
  for (const row of planned.corporations || []) {
    const prior = corporations.get(Number(row.corporationID));
    if (!prior) { corporations.set(Number(row.corporationID), row); continue; }
    const bases = new Map((prior.bases || []).map(base => [Number(base.stationID), base]));
    for (const base of row.bases || []) if (!bases.has(Number(base.stationID))) bases.set(Number(base.stationID), base);
    corporations.set(Number(row.corporationID), { ...row, ...prior, bases: [...bases.values()] });
  }
  return { ...planned, ...saved, rules: targetPolicy(saved.rules), corporations: [...corporations.values()] };
}

function targetPolicy(savedRules) {
  // Missing allow-list entries remain missing. Never call genesis's policyFor
  // with no policy: that would recreate grants removed from a saved world.
  // The outpost planner still applies its independent authored-map authority;
  // absence from hosting is not a revocation of that separate grant.
  if (!savedRules || typeof savedRules !== "object") throw new Error("ROSTER_SAVED_TERRITORY_RULES_MISSING");
  return {
    ...savedRules,
    employerRegistryRevision: employers.REVISION,
    empireTerritoryRevision: savedRules.empireTerritoryRevision || empireTerritory.revision,
    hosting: (savedRules.hosting || []).map(row => ({ ...row })),
    exceptions: (savedRules.exceptions || []).map(row => ({ ...row })),
  };
}

function receipt(state, nowMs, blockers = []) {
  const inspection = inspect(state);
  const pending = Object.values(state.retirements || {}).some(row =>
    !["replacement_activated", "replacement_not_required"].includes(String(row.state || "")));
  const preservesExistingPilots = state.populationMigration?.preservesExistingPilots === true;
  const complete = !blockers.length && !pending && inspection.inconsistentFlightIDs.length === 0 &&
    (preservesExistingPilots || inspection.offRosterActorIDs.length === 0 &&
      (Object.keys(state.actors || {}).length < 1000 || inspection.factions.every(row => row.missingCorporationIDs.length === 0)));
  return { revision: REVISION, status: complete ? "complete" : "pending",
    preservesExistingPilots, updatedAtMs: nowMs, blockers: [...blockers], ...inspection };
}

function blockedReceipt(state, nowMs, blocker) {
  return { ...receipt(state, nowMs, [blocker]), nextRetryAtMs: nowMs + RETRY_MS };
}

function retryDue(migration, nowMs) {
  const roster = migration && migration.employerRosterMigration;
  return Boolean(roster && (roster.blockers || []).some(reason =>
    String(reason).startsWith("employer-roster-plan-unavailable:")) &&
    Number(roster.nextRetryAtMs) > 0 && nowMs >= Number(roster.nextRetryAtMs));
}

module.exports = { REVISION, RETRY_MS, allowed, inspect, reusableFlight, required, retainTerritories,
  targetPolicy, receipt, blockedReceipt, retryDue };
