"use strict";

// Where a territory plan is built, and the only place that knows there are two
// planners behind it.
//
// This composition used to be a recursion. `createTerritories` checked the
// empire revision and, if it was set, handed the whole job to
// `livingEmpireOutposts.createOutposts` along with a `legacy` callback that
// called `createTerritories` again with the revision stripped off. The outpost
// planner invoked that callback and concatenated the two results. So the entry
// point was the legacy planner calling the planner that replaced it, which then
// called the legacy planner back -- invisible from the call site, and easy to
// read as the new rule and the old one both running over the same corporations.
//
// They do not. The two planners partition the corporation list and always did:
//
//   specialty corporations  -> livingEmpireOutposts, faction-owned highsec,
//                              coverage-budgeted, one cluster per empire
//   everything else         -> livingCorporateTerritories, regional faction
//                              geography, and every pirate corporation
//
// Pirates have no specialty, so retiring the legacy planner is not a matter of
// switching the revision on -- it owns a population the empire planner has no
// rule for. Until that is written the composition stays, but it is a composition
// now: two planners named side by side over disjoint inputs, merged here.

const path = require("path");
const corporateTerritories = require(path.join(__dirname, "livingCorporateTerritories"));

function planTerritories({ corporations, routes, worldData, getRegionalFaction,
  registeredHQ = () => null, policy = corporateTerritories.DEFAULT_POLICY }) {
  const empire = policy.empireTerritoryRevision;
  // Without the revision there is one planner and it takes everyone.
  const regional = corporateTerritories.createTerritories({
    corporations: empire ? corporations.filter(c => !c.specialty) : corporations,
    routes, worldData, getRegionalFaction, registeredHQ,
    policy: empire ? { ...policy, empireTerritoryRevision: null } : policy,
  });
  if (!empire) return regional;
  return require(path.join(__dirname, "livingEmpireOutposts")).createOutposts({
    corporations: corporations.filter(c => c.specialty),
    routes, worldData, registeredHQ, policy, regional,
  });
}

module.exports = { planTerritories, DEFAULT_POLICY: corporateTerritories.DEFAULT_POLICY };
