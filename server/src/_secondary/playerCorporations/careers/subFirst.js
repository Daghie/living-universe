"use strict";

// Sub first, then any work (2026-11-09 20:26Z): an industrial
// pilot's sub (lib/careers/occupations: Hauler, Trader, Scientist) does its
// own work first, and any industrial work when none of its own is waiting,
// so a corp with few industrialists still gets everything done.
//
// Whose work is what:
//   hauler     courier contracts (lib/jobs/couriers)
//   trader     selling (the trader, lib/market/trader)
//   scientist  research, copying and invention (lib/jobs/research, the copy
//              and invention batches and research claims of
//              lib/jobs/industryWorker)
// Manufacturing belongs to no sub: any industrial pilot builds.

const SCIENCE_KINDS = Object.freeze(["copy", "invention", "research-me", "research-te"]);

// The members whose sub is `sub` first, the rest after, each group in the
// order given.
function bySubFirst(members, sub) {
  const list = Array.isArray(members) ? members : [];
  return [...list.filter((member) => member && member.sub === sub), ...list.filter((member) => !member || member.sub !== sub)];
}

// The sub whose work a job board kind is, or null.
function ownerOfJobKind(kind) {
  return SCIENCE_KINDS.includes(kind) ? "scientist" : null;
}

module.exports = { SCIENCE_KINDS, bySubFirst, ownerOfJobKind };
