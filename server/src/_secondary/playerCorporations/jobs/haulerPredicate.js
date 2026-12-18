"use strict";

// 87 lane A (BC7 hook, coord C1c from lane B): the ONE "is a hauler" predicate
// the haul jobs (jobs/couriers.js, jobs/centerHauls.js) ask, so a later lane can
// make a new role fly haul work without editing lane A files.
//
// Default behaviour is unchanged: an industrialist with the Hauler
// sub-occupation is a hauler. A registered predicate may add members (the
// answer is the OR); no predicate can remove the default. Register at wiring
// time: registerHaulerPredicate(fn) -> fn, countsAsHauler(member) -> boolean.
// A predicate that throws does not count its member in, and never fails a haul
// pass (the next candidate is asked as before).

const predicates = [];

function registerHaulerPredicate(predicate) {
  if (typeof predicate !== "function") throw new TypeError("registerHaulerPredicate requires a function");
  if (!predicates.includes(predicate)) predicates.push(predicate);
  return predicate;
}

function countsAsHauler(member) {
  if (!member) return false;
  if (member.career === "industrialist" && member.sub === "hauler") return true;
  for (const predicate of predicates) {
    try {
      if (predicate(member) === true) return true;
    } catch (_) {
      // A predicate that throws is not an answer; keep asking the others.
    }
  }
  return false;
}

// Tests and a rebuilt corp start from a clean registry.
function clearHaulerPredicates() { predicates.length = 0; }

module.exports = { registerHaulerPredicate, countsAsHauler, clearHaulerPredicates };
