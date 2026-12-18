"use strict";

// The territory seam.
//
// `state.corporateTerritories` is a persisted audit blob -- the plan a population
// was built from, saved beside the actors so a restored world can be checked
// against the map it was planned on. It has no schema beyond "is an object", and
// before this module existed nine files reached into its nesting by hand: the
// same `corporations.find(c => c.corporationID === X)` was written six times, and
// `.corporations.find(...).bases.find(...)` twice more on top of it.
//
// Everything that reads a territory now asks a question here instead. Two halves:
//
//   forState(state) / forAudit(audit)  the persisted plan -- who is based where,
//                                      under which rules, with whose permission
//   authority(world) / owner / permits the static map -- who owns a system, which
//                                      systems a faction may traverse
//
// The static half is livingEmpireTerritory's, re-exported rather than copied, so
// there is still one derivation of the stargate graph and the reach search.
//
// Nothing here parses or rewrites the blob. It is read-only by construction: a
// world saved under the current shape keeps working, and the accessors answer
// `null` rather than throwing where a field is absent, because the blob outlives
// the code that wrote it.

const path = require("path");
const empireTerritory = require(path.join(__dirname, "livingEmpireTerritory"));
const empireHosting = require(path.join(__dirname, "livingEmpireHosting"));
let processWorld = null;
const defaultWorld = () => (processWorld ||= require(path.join(__dirname, "../../worldData")));

// Ordinary queries read current rows without constructing whole-world indexes.
// Bulk planners may opt into a snapshot for one synchronous read-only slice.
// Drop that snapshot before any await or mutation: audits change in place.

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function buildIndex(audit) {
  const corporations = Array.isArray(audit.corporations) ? audit.corporations : [];
  const byCorporation = new Map();
  const bases = new Map();
  for (const corporation of corporations) {
    byCorporation.set(Number(corporation.corporationID), corporation);
    for (const base of corporation.bases || []) {
      bases.set(`${Number(corporation.corporationID)}:${Number(base.stationID)}`, base);
    }
  }
  return { corporations, byCorporation, bases };
}

const ABSENT = Object.freeze({
  present: false,
  audit: () => null,
  rules: () => ({}),
  empireRevision: () => null,
  employerRevision: () => null,
  corporations: () => [],
  corporation: () => null,
  empireCorporation: () => null,
  base: () => null,
  baseFor: () => null,
  bases: () => [],
  hosts: () => false,
});

function forAudit(audit, { snapshot = false } = {}) {
  if (!isRecord(audit)) return ABSENT;
  let index = null;
  const indexOf = () => (index ||= buildIndex(audit));
  const rules = () => (isRecord(audit.rules) ? audit.rules : {});
  const corporations = () => Array.isArray(audit.corporations) ? audit.corporations : [];
  const corporation = id => snapshot ? indexOf().byCorporation.get(Number(id)) || null
    : corporations().findLast(row => Number(row.corporationID) === Number(id)) || null;
  const hosting = snapshot ? new Map() : null;
  // An explicit grant, or the empire hosting rule when the plan was saved under
  // it (livingEmpireHosting). `world` is the caller's map; the rule is a question
  // about that map, and the process's own map is the default.
  const hosts = (corporationID, stationID, ownerCorporationID, world = null) => {
    const key = snapshot && `${Number(corporationID)}:${Number(stationID)}:${Number(ownerCorporationID)}`;
    if (hosting?.has(key)) return hosting.get(key);
    const allowed = (rules().hosting || []).some(h => Number(h.corporationID) === Number(corporationID) &&
      Number(h.stationID) === Number(stationID) && Number(h.ownerCorporationID) === Number(ownerCorporationID) &&
      Boolean(String(h.reason || "").trim())) ||
      empireHosting.hosts(rules(), world || defaultWorld(), corporationID, stationID, ownerCorporationID);
    hosting?.set(key, allowed);
    return allowed;
  };
  return {
    present: true,
    audit: () => audit,
    rules,
    // The revision gates are read at least eight times across the tree, always as
    // "is the empire planner the one that drew this plan". Asking once here keeps
    // the answer to a name rather than a path into the blob.
    empireRevision: () => rules().empireTerritoryRevision || null,
    employerRevision: () => rules().employerRegistryRevision || null,
    corporations: () => snapshot ? indexOf().corporations : corporations(),
    corporation,
    // A specialty corporation planned under the empire revision -- the shape four
    // subsystems check before they apply an empire territory rule at all.
    empireCorporation(id) {
      if (!rules().empireTerritoryRevision) return null;
      const found = corporation(id);
      return found && found.specialty ? found : null;
    },
    base: (corporationID, stationID) => snapshot
      ? indexOf().bases.get(`${Number(corporationID)}:${Number(stationID)}`) || null
      : (corporation(corporationID)?.bases || []).findLast(base => Number(base.stationID) === Number(stationID)) || null,
    // The base a flight operates from. Strictly `operationalBaseStationID`: a
    // flight whose operational base is unset has no base here, which is the
    // refusal every caller wants and not the same question as where it was born.
    baseFor(flight) {
      if (flight?.operationalBaseStationID == null) return null;
      return this.base(flight.homeCorporationID, flight.operationalBaseStationID);
    },
    bases: () => [...indexOf().bases.values()],
    hosts,
  };
}

function forState(state) {
  return forAudit(state?.corporateTerritories);
}

// The same plan, read straight out of storage by a caller that never loads a
// state -- the corporation stock ledger authorizing a faction base. The row path
// comes from livingUniverseState, which declares it, and the require is deferred
// so that reaching this module for the audit accessors alone never drags the
// gameStore into the require graph.
function forRepository(repo, table) {
  const store = require(path.join(__dirname, "livingUniverseState"));
  return forAudit(store.readPersistedCorporateTerritories(repo, table));
}

// The static map. One derivation, in livingEmpireTerritory -- the stargate graph,
// the ownership table and the reach search are built there, memoised per world,
// and every other module reaches them through here.
function authority(world) {
  return empireTerritory.forWorld(world);
}

function graph(world) {
  return authority(world).graph;
}

function owner(system) {
  return empireTerritory.owner(system);
}

function permits(world, factionID, systemID) {
  return authority(world).permits(factionID, systemID);
}

module.exports = { forAudit, forState, forRepository, authority, graph, owner, permits };
