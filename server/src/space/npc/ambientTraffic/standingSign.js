"use strict";

// Port onto EveJS 261108.1 (CPL follow-up): stock no longer rounds standings
// (standingRuntime clamps them), so a standing that nets to 0 after equal gains and
// losses can keep a 1e-16 residue. LU's gates that compare a raw standing against zero
// read it through these, so that residue counts as zero.
const STANDING_EPSILON = 1e-6;

function isPositiveStanding(value) {
  return Number(value) > STANDING_EPSILON;
}

// NaN is a sentinel some callers use on purpose (hunterReportRelay.rawHomePlayerStanding when the
// faction's live leases are full: no sensing exception). It is neither positive nor non-positive,
// exactly as the plain `> 0` / `<= 0` comparisons treated it before.
function isNonPositiveStanding(value) {
  const number = Number(value);
  return Number.isFinite(number) && number <= STANDING_EPSILON;
}

module.exports = { STANDING_EPSILON, isPositiveStanding, isNonPositiveStanding };
