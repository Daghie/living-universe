"use strict";

// Item 87 lane B, BC7 (coord final decision 87-B): lane A's jobs/haulerPredicate
// hook is the ONE "is a hauler" question the haul jobs ask; its default is
// today's industrialist + Hauler sub. This file registers lane B's predicate:
// a miner or combat pilot on Mining/Combat Logistics duty hauls too.
//
// Under the same decision the logistics subs are second ships: every pilot of
// the career climbs "[Auto Corp] Mining Logistics N" / "Combat Supply Hauler N"
// beside its own hull, and the member's hauling ship is the branch hull its
// ladder supplies (branchID miningCommand / combatCommand). A member whose row
// carries the logistics sub (a CEO-set ladder or a test) counts as well.
//
// The member shape is the jobs' projection (plannerRuntime.createMemberReader):
// { career, sub, hulls: [{ branchID }], ... }. The predicate never removes the
// default; the hook's answer is the OR.

const { registerHaulerPredicate } = require("./haulerPredicate");
const { logisticsRoleOf } = require("../careers/occupations");

const LOGISTICS_BRANCHES = Object.freeze(new Set(["miningCommand", "combatCommand"]));

function hasLogisticsShip(member) {
  return Boolean(member && Array.isArray(member.hulls)
    && member.hulls.some((hull) => hull && LOGISTICS_BRANCHES.has(hull.branchID)));
}

function isLogisticsHauler(member) {
  if (!member) return false;
  if (logisticsRoleOf(member.career, member.sub)) return true;
  return hasLogisticsShip(member);
}

// Wiring time (playerCorpFlightsWiring's composition or the corp wiring file):
// registering twice is a no-op (the hook dedupes by function identity).
function registerLogisticsHauler() {
  return registerHaulerPredicate(isLogisticsHauler);
}

module.exports = { registerLogisticsHauler, isLogisticsHauler, hasLogisticsShip, LOGISTICS_BRANCHES };
