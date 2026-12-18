"use strict";

// WHAT BAND A SYSTEM IS IN. One answer, for everybody who asks.
//
// This is a leaf on purpose: `worldData` is its only dependency, so a hot path can ask the
// question without dragging a spawn runtime, a mining authority or an engagement policy in
// behind it. Everything that used to restate the thresholds — the engagement policy, the
// lowsec corridor placement, the empire and corporate territory maps, the ore and ice
// authorities, the conflict casualty tables, the economy route planner — routes through here.
//
// **0.45, not 0.5.** The empire's own line: 0.45 is what the client rounds up to a displayed
// 0.5, so a 0.45 system is a system a player is told is highsec. A second cohort inside
// ambientTraffic used to split at 0.5 instead, which made a 0.45-0.49 system simultaneously
// empire highsec for patrol eligibility and lowsec for casualty odds and for the rule that
// ends an escort assignment on arrival in highsec. Nothing in the tree recorded that 0.5 as
// deliberate and two of its copies were byte-identical, so it is gone; those systems are
// highsec everywhere now.
//
// **`null` is not nullsec.** An unresolvable system means world data has nothing to say, and
// every caller treats that as "assume the law reaches here" rather than handing a pirate a
// licence off the back of a lookup miss.

const path = require("path");

const worldData = require(path.join(__dirname, "./worldData"));

const SECURITY_BAND = Object.freeze({
  HIGHSEC: "highsec",
  LOWSEC: "lowsec",
  NULLSEC: "nullsec",
  WORMHOLE: "wormhole",
});

const HIGHSEC_MINIMUM_SECURITY = 0.45;
const NULLSEC_MAXIMUM_SECURITY = 0;
const WORMHOLE_SYSTEM_ID_MIN = 31_000_000;
const WORMHOLE_SYSTEM_ID_MAX = 31_999_999;

// System security is static for the life of the process, and the admission check runs per
// candidate target per think. One world-data read per system, ever.
const securityBandBySystemID = new Map();

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/**
 * The band a raw security status falls in. All four bands and the one threshold.
 *
 * A security value that is not a finite number is `null` — unknown, not nullsec.
 */
function classifySecurityStatus(securityStatus) {
  const value = Number(securityStatus);
  if (securityStatus === null || securityStatus === undefined || !Number.isFinite(value)) {
    return null;
  }
  return bandForFiniteSecurity(value);
}

/**
 * The one split of a finite security number into highsec, lowsec and nullsec.
 *
 * The dungeon and belt-rat code (stock files, left as they are to keep the port cheap) count a system at
 * exactly 0.0 (and -0) as lowsec, where this file's own answer is nullsec. LU code that must agree with them
 * passes `zeroIsLowsec: true`; tests/securityBandSharedHelper.test.js proves the answers identical on an edge
 * table. A caller still owns what it does with an unknown system, which this function never sees (#87).
 */
function bandForFiniteSecurity(value, { zeroIsLowsec = false } = {}) {
  if (value >= HIGHSEC_MINIMUM_SECURITY) {
    return SECURITY_BAND.HIGHSEC;
  }
  const lowsec = zeroIsLowsec ? value >= NULLSEC_MAXIMUM_SECURITY : value > NULLSEC_MAXIMUM_SECURITY;
  return lowsec ? SECURITY_BAND.LOWSEC : SECURITY_BAND.NULLSEC;
}

/** Is this system's security at or above the highsec line? A non-number is not. */
function isHighsecSecurityStatus(securityStatus) {
  return classifySecurityStatus(securityStatus) === SECURITY_BAND.HIGHSEC;
}

/** The band of a solar system record already in hand, or null when it carries no security. */
function classifySystem(system) {
  if (!system) return null;
  const id = toPositiveInt(system.solarSystemID, 0);
  if (id >= WORMHOLE_SYSTEM_ID_MIN && id <= WORMHOLE_SYSTEM_ID_MAX) {
    return SECURITY_BAND.WORMHOLE;
  }
  return classifySecurityStatus(system.securityStatus ?? system.security);
}

/**
 * The security band of a solar system by ID, or null when the system is unknown.
 *
 * Null is not nullsec: see the header.
 */
function getSecurityBand(systemID) {
  const normalizedSystemID = toPositiveInt(systemID, 0);
  if (!normalizedSystemID) {
    return null;
  }
  const cached = securityBandBySystemID.get(normalizedSystemID);
  if (cached !== undefined) {
    return cached;
  }

  let band = null;
  if (
    normalizedSystemID >= WORMHOLE_SYSTEM_ID_MIN &&
    normalizedSystemID <= WORMHOLE_SYSTEM_ID_MAX
  ) {
    band = SECURITY_BAND.WORMHOLE;
  } else {
    let system = null;
    try {
      system = worldData.getSolarSystemByID(normalizedSystemID) || null;
    } catch (error) {
      // A world-data miss must never break targeting. Treated as unknown below.
      system = null;
    }
    band = system
      ? classifySecurityStatus(toFiniteNumber(system.securityStatus ?? system.security, 0))
      : null;
  }

  securityBandBySystemID.set(normalizedSystemID, band);
  return band;
}

/**
 * High security space, where a predator holds its fire and a hunt ends.
 * An unknown system counts as lawful: see the header.
 */
function isLawfulSpace(systemID) {
  const band = getSecurityBand(systemID);
  return band !== SECURITY_BAND.LOWSEC && band !== SECURITY_BAND.NULLSEC &&
    band !== SECURITY_BAND.WORMHOLE;
}

/**
 * Somewhere a pirate may open on a player it has no quarrel with, and follow one that runs.
 * Low security, null security and wormhole space.
 */
function isHuntingGround(systemID) {
  return !isLawfulSpace(systemID);
}

module.exports = {
  SECURITY_BAND,
  HIGHSEC_MINIMUM_SECURITY,
  NULLSEC_MAXIMUM_SECURITY,
  WORMHOLE_SYSTEM_ID_MIN,
  WORMHOLE_SYSTEM_ID_MAX,
  classifySecurityStatus,
  bandForFiniteSecurity,
  classifySystem,
  isHighsecSecurityStatus,
  getSecurityBand,
  isLawfulSpace,
  isHuntingGround,
};
