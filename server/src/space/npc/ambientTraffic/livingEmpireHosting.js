"use strict";

// The empire hosting rule, stored as a rule instead of as its expansion.
//
// An empire employer may base at any permitted station in its own faction's
// territory. The planner used to write that out as one grant per employer per
// station -- 10,970 rows on the shipped map, 240 of which back a base -- into
// the persisted territory plan, where it was 1.6 MB of a 2.7 MB row that every
// universe checkpoint rewrote, and where each hosting question scanned the whole
// list. The saved plan now carries `empireHostingRule` and only the grants the
// rule does not produce (authored and cross-faction hosting).
//
//   ruleReason(world, ...)  the rule's answer for one grant, or null
//   expand(policy, world)   the full list, for a planner that wants to iterate
//   compact(rules, world)   the saved form: drops exactly what the rule re-derives
//
// Compaction checks each grant against the rule on the current map, so a grant
// is only dropped when the rule gives it back word for word.

const path = require("path");
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
const territory = require(path.join(__dirname, "livingEmpireTerritory"));
const basePolicy = require(path.join(__dirname, "livingEmpireBasePolicy"));

const RULE_REVISION = 1;

const reasonFor = employer =>
  `Empire-authorized ${(employer?.specialty || "salvage")} base in audited faction territory`;

// Per world, because the answer is a function of the static map alone. Bounded by
// the (corporation, station, owner) triples asked about, at most employers x stations.
const memo = new WeakMap();

function ruleReason(world, corporationID, stationID, ownerCorporationID) {
  if (!world || typeof world.getStationByID !== "function") return null;
  let answers = memo.get(world);
  if (!answers) { answers = new Map(); memo.set(world, answers); }
  const key = `${Number(corporationID)}:${Number(stationID)}:${Number(ownerCorporationID)}`;
  if (answers.has(key)) return answers.get(key);
  let reason = null;
  const employer = employers.getEmployer(Number(corporationID));
  const station = employer ? world.getStationByID(Number(stationID)) : null;
  if (station && Number(station.corporationID || station.ownerID) === Number(ownerCorporationID)) {
    const factionID = territory.owner(world.getSolarSystemByID(station.solarSystemID));
    if (factionID && factionID === employer.factionID && basePolicy.stationPermitted(factionID, station, world)) {
      reason = reasonFor(employer);
    }
  }
  answers.set(key, reason);
  return reason;
}

// Every grant the rule produces, in the planner's historical order: stations as
// the world lists them, employers in registry order within each.
function ruleGrants(world) {
  const grants = [];
  for (const station of world.getStations()) {
    const system = world.getSolarSystemByID(station.solarSystemID);
    const factionID = territory.owner(system);
    if (!factionID || !basePolicy.stationPermitted(factionID, station, world)) continue;
    for (const employer of employers.EMPLOYERS.filter(row => row.factionID === factionID)) {
      grants.push({ corporationID: employer.corporationID, stationID: Number(station.stationID),
        ownerCorporationID: Number(station.corporationID || station.ownerID), reason: reasonFor(employer) });
    }
  }
  return grants;
}

// Rule grants first, stored grants after, so an explicit grant for the same
// triple is the one a planner's keyed map keeps.
function expand(policy, world) {
  if (!policy?.empireHostingRule) return policy;
  return { ...policy, hosting: [...ruleGrants(world), ...(policy.hosting || [])] };
}

function isRuleGrant(world, grant) {
  const reason = String(grant?.reason || "");
  return reason !== "" &&
    ruleReason(world, grant.corporationID, grant.stationID, grant.ownerCorporationID) === reason;
}

// Pre-restructure plans (no employer registry revision) keep their list: they
// were not drawn under this rule. So does a list that lacks any grant the rule
// produces on this map -- switching it to the rule would grant hosting it never
// had, so compaction only ever happens when every answer stays the same.
function compact(rules, world) {
  if (!rules || typeof rules !== "object" || !rules.employerRegistryRevision) return rules;
  if (!world || typeof world.getStations !== "function") return rules;
  const hosting = Array.isArray(rules.hosting) ? rules.hosting : [];
  if (rules.empireHostingRule) {
    return hosting.some(grant => isRuleGrant(world, grant))
      ? { ...rules, hosting: hosting.filter(grant => !isRuleGrant(world, grant)) }
      : rules;
  }
  const listed = new Set(hosting.filter(grant => isRuleGrant(world, grant))
    .map(grant => `${Number(grant.corporationID)}:${Number(grant.stationID)}:${Number(grant.ownerCorporationID)}`));
  const covered = ruleGrants(world).every(grant =>
    listed.has(`${grant.corporationID}:${grant.stationID}:${grant.ownerCorporationID}`));
  if (!covered) return rules;
  return { ...rules, empireHostingRule: RULE_REVISION, hosting: hosting.filter(grant => !isRuleGrant(world, grant)) };
}

// The runtime question: explicit grant, or the rule when the plan was saved under it.
function hosts(rules, world, corporationID, stationID, ownerCorporationID) {
  if (!rules?.empireHostingRule) return false;
  return ruleReason(world, corporationID, stationID, ownerCorporationID) !== null;
}

module.exports = { RULE_REVISION, ruleReason, ruleGrants, expand, compact, hosts };
