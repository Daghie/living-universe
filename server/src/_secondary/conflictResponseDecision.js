"use strict";

// b25 (raid-mix report, #443/#285): the conflict response decision line names WHY a raid went unanswered.
// The runtime counts, during the one response search it already runs, the wings that passed the mandate
// (permitted), those refused as late, and those admitted in time at the lowsec arrival check; this turns them into one detail word.
// No extra search, no world scan: counters only.
//
// detail:
//   dispatched                a wing was sent
//   readiness-capped          the readiness refusal cap stopped the search (reason no-ready-wing-near)
//   no-permitted-wing         no wing passed the mandate (faction, evidence, area) check
//   no-legal-road-or-not-ready  lowsec target: wings passed the mandate, but none with a legal road (all
//                             lowsec hops in own corridors, <= the jump limit) reached the arrival check
//                             (no such road, or those wings were not ready / needed for home cover)
//   none-in-time              every wing that reached the arrival check was late
//   capability                a wing was permitted (and in time where that is checked) but the pick fell short
//                             (1.25x power, home cover, class order)

function detailOf({ success = false, searchCapped = false, tooFar = false, permitted = 0, inTime = 0, late = 0,
  lowsec = false } = {}) {
  if (success) return "dispatched";
  if (searchCapped) return "readiness-capped";
  if (permitted <= 0) return "no-permitted-wing";
  if (lowsec && inTime <= 0 && late <= 0) return "no-legal-road-or-not-ready";
  if (inTime <= 0 && (late > 0 || tooFar)) return "none-in-time";
  return "capability";
}

function createCounters() {
  const permitted = new Set();
  let late = 0, inTime = 0;
  return {
    permitted: guard => { if (guard) permitted.add(guard.flightID || guard); },
    late: () => { late += 1; },
    inTime: () => { inTime += 1; },
    snapshot: () => ({ permitted: permitted.size, late, inTime }),
  };
}

// b28: when no wing was permitted at all, the wings are counted under the first rule that refused each
// (livingProtection.explainRefusals): refused=faction:4,area:30,range:12 ... Zero counts are left out.
const REFUSAL_ORDER = ["faction", "evidence", "area", "range", "route", "hostility", "busy"];
function formatRefusals(refusals) {
  if (!refusals) return "";
  const parts = REFUSAL_ORDER.filter(key => Number(refusals[key]) > 0).map(key => `${key}:${refusals[key]}`);
  return ` refused=${parts.length ? parts.join(",") : "none"} wings=${Number(refusals.wings) || 0}`;
}

function formatDecision({ encounterID, virtual, result, counts = {}, lowsec = false, searchCapped = false, tooFar = false,
  refusals = null }) {
  const success = Boolean(result && result.success);
  const detail = detailOf({ success, searchCapped, tooFar, lowsec, ...counts });
  return `[LivingConflict] response decision encounter=${encounterID} ` +
    `virtual=${virtual === true} result=${success ? "dispatched" : result && result.status} ` +
    `reason=${success ? `flight=${result.flightID}` : result && result.reason} ` +
    `detail=${detail} lowsec=${lowsec === true} candidates=${Number(counts.permitted) || 0} ` +
    `inTime=${Number(counts.inTime) || 0} late=${Number(counts.late) || 0}${formatRefusals(refusals)}`;
}

module.exports = { detailOf, createCounters, formatDecision, formatRefusals };
