"use strict";

// Pilots in space and docked per solar system, for the star map's "Pilots in
// space" and "Pilots docked" views.
//
// The client asks machoNet.GetClusterGameStatisticsForClient("EVE", default)
// and unpacks (sol, sta, statDivisor) in mapSvc.GetInfoOnPilotsBySolarSystemIDs:
// for each key of sol, docked = sta.get(key, 0) / statDivisor and in space =
// (sol[key] - sta.get(key, 0)) / statDivisor, both rounded, for solar system
// key + 30000000. So sol counts everyone in the system, docked or not, and sta
// counts those docked.
//
// The client's own eveMachoNet keeps how retail builds these: sol counts the
// sessions whose solarsystemid2 is the system; sta counts those of them not in
// space (docked in a station, or in a structure), and has an entry only when
// that is above zero; SetClientSafeStatistics then gives the client known
// space only (IsKnownSpaceSystem: 30000000 to 30999999), so wormhole, Abyssal
// and other systems outside known space are never reported. Retail sums
// several samples and sends their count as the divisor; this sends one sample,
// so the divisor is 1.
//
// The counts come from the live sessions the server already holds (one per
// character), never from the game store, and are rebuilt at most once per
// STATISTICS_CACHE_MS.

const path = require("path");

const sessionRegistry = require(path.join(__dirname, "../chat/sessionRegistry"));
const {
  isDockedSession,
} = require(path.join(__dirname, "../structure/structureLocation"));

// const.minSolarSystem: the client's keys are offsets from it.
const SOLAR_SYSTEM_KEY_BASE = 30000000;
// const.mapKnownSpaceSystemMax.
const KNOWN_SPACE_SYSTEM_MAX = 30999999;
const STATISTICS_CACHE_MS = 30_000;

let cached = null;

function toPositiveInteger(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : 0;
}

function sortedEntries(counts) {
  return [...counts.entries()].sort((left, right) => left[0] - right[0]);
}

// { inSystem, docked }: [solarSystemID - 30000000, count] pairs, ascending, for
// the known-space systems the given sessions' characters are in. `docked`
// lists only systems with someone docked.
function buildPilotStatistics(sessions) {
  const inSystem = new Map();
  const docked = new Map();
  const countedCharacterIDs = new Set();
  for (const session of sessions || []) {
    const characterID = toPositiveInteger(
      session && (session.characterID || session.charid),
    );
    const solarSystemID = toPositiveInteger(
      session && (session.solarsystemid2 || session.solarsystemid),
    );
    if (
      characterID === 0 ||
      countedCharacterIDs.has(characterID) ||
      solarSystemID < SOLAR_SYSTEM_KEY_BASE ||
      solarSystemID > KNOWN_SPACE_SYSTEM_MAX
    ) {
      continue;
    }
    countedCharacterIDs.add(characterID);
    const key = solarSystemID - SOLAR_SYSTEM_KEY_BASE;
    inSystem.set(key, (inSystem.get(key) || 0) + 1);
    if (isDockedSession(session)) {
      docked.set(key, (docked.get(key) || 0) + 1);
    }
  }
  return {
    inSystem: sortedEntries(inSystem),
    docked: sortedEntries(docked),
  };
}

// The statistics for the live sessions, from the cache while it is younger
// than STATISTICS_CACHE_MS.
function getPilotStatistics(nowMs = Date.now()) {
  if (cached && nowMs >= cached.builtAtMs && nowMs - cached.builtAtMs < STATISTICS_CACHE_MS) {
    return cached.statistics;
  }
  const statistics = buildPilotStatistics(sessionRegistry.getSessions());
  cached = { builtAtMs: nowMs, statistics };
  return statistics;
}

module.exports = {
  STATISTICS_CACHE_MS,
  buildPilotStatistics,
  getPilotStatistics,
  _testing: {
    resetCache() {
      cached = null;
    },
  },
};
