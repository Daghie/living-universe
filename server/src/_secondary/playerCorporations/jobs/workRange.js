"use strict";

// Remote work by skill range (work queue phase 2, Q8): how far from its base
// a member may install an industry job or sell, by its skills, as eve.js
// rules it.
//
//   industry   eve.js's industryRestrictions: stargate jumps from the session's
//              solar system to the facility's, at most
//              FACILITY_RANGE_BY_SKILL_LEVEL[level] (0, 5, 10, 15, 20, 25) of
//              Supply Chain Management (manufacturing) or Scientific
//              Networking (research, copying, invention). An unknown route is
//              refused. Delivery has no range in eve.js; the mod gives it the
//              range of the job's install activity.
//   selling    eve.js's marketProxyService: Marketing's JUMPS_PER_SKILL_LEVEL
//              (station only, same system, 5, 10, 20 jumps, region). eve.js
//              takes the order book's region from the session, so a sale from
//              another region sells nothing: the region must be the same too.
//
// Distances are from the member's base station (where its stand-in session
// stands) to the work's station. The tables are read from eve.js when it has
// them, else the copies below (pinned by test/workRange.test.js).
//
// createWorkRange({ jumps(fromSystemID, toSystemID) -> number (NaN when no
// route), systemOf(stationID) -> solar system (0 when unknown),
// regionOf(stationID) -> region (0 when unknown), industryConstants }) -> {
//   industryRange(activityID, skills) -> jumps
//   sellRange(skills) -> -1 (station) | 0 (system) | jumps | Infinity (region)
//   inIndustryRange(member, activityID, stationID) -> { ok, jumps }
//   inSellRange(member, stationID) -> { ok, jumps }
//   rangeSkillOf(activityID) -> skill typeID, rangeSkillName(activityID)
//   jumpsBetween(fromStationID, toStationID) -> jumps | null
//   nearestInRange(member, kind, stationID, { sameRegion }) -> { stationID, jumps } | null
// }
// member: { skills: { typeID: level }, baseStationID }. jumps is null when
// the route is unknown. Without jumps or systemOf only the base station itself
// is in range.
//
// Work trips (phase 2, P2-1b): nearestInRange is where a member out of range
// flies to do the work: the station nearest its base (by jumps) from which
// its skill reaches the work's station. kind is an industry activityID or
// "sell" (Marketing). sameRegion (always on for "sell": eve.js sells into the
// session's region's book) keeps the stop in the work's region. Range 0 (same
// system), station-only Marketing, or no systemsWithin/stationsInSystem: the
// work's own station. A member already in range gets its base station back
// (jumps 0); no route: null. Needs systemsWithin(systemID, radius) ->
// [{ systemID, jumps }] (the system itself left out) and
// stationsInSystem(systemID) -> [stationID | { stationID }].

const SUPPLY_CHAIN_MANAGEMENT = 24268;
const SCIENTIFIC_NETWORKING = 24270;
const REMOTE_REACTIONS = 45750;
const MARKETING = 16598;

// eve.js industryConstants FACILITY_RANGE_BY_SKILL_LEVEL.
const FACILITY_RANGE_BY_SKILL_LEVEL = Object.freeze({ 0: 0, 1: 5, 2: 10, 3: 15, 4: 20, 5: 25 });
// eve.js industryConstants INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY.
const INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY = Object.freeze({
  1: SUPPLY_CHAIN_MANAGEMENT,
  3: SCIENTIFIC_NETWORKING,
  4: SCIENTIFIC_NETWORKING,
  5: SCIENTIFIC_NETWORKING,
  8: SCIENTIFIC_NETWORKING,
  11: REMOTE_REACTIONS,
});
// eve.js marketTopology's range constants and marketRules JUMPS_PER_SKILL_LEVEL
// (not exported by eve.js, so always this copy).
const RANGE_STATION = -1;
const RANGE_SOLAR_SYSTEM = 0;
const RANGE_REGION = 32767;
const MARKETING_JUMPS_BY_LEVEL = Object.freeze({ 0: RANGE_STATION, 1: RANGE_SOLAR_SYSTEM, 2: 5, 3: 10, 4: 20, 5: RANGE_REGION });

const SKILL_NAMES = Object.freeze({
  [SUPPLY_CHAIN_MANAGEMENT]: "Supply Chain Management",
  [SCIENTIFIC_NETWORKING]: "Scientific Networking",
  [REMOTE_REACTIONS]: "Remote Reactions",
  [MARKETING]: "Marketing",
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function levelOf(skills, skillTypeID) {
  const level = Math.trunc(Number(skills && (skills[skillTypeID] ?? skills[String(skillTypeID)])) || 0);
  return Math.max(0, Math.min(5, level));
}

// A level table from eve.js when it is a whole one (levels 0..5, numbers), else the copy.
function levelTable(candidate, fallback) {
  if (!candidate || typeof candidate !== "object") return fallback;
  for (let level = 0; level <= 5; level += 1) if (!Number.isFinite(Number(candidate[level]))) return fallback;
  return candidate;
}

function skillTable(candidate, fallback) {
  if (!candidate || typeof candidate !== "object" || !toPositiveInt(candidate[1], 0)) return fallback;
  return candidate;
}

function createWorkRange(deps = {}) {
  const jumps = typeof deps.jumps === "function" ? deps.jumps : null;
  const systemOf = typeof deps.systemOf === "function" ? deps.systemOf : null;
  const regionOf = typeof deps.regionOf === "function" ? deps.regionOf : null;
  const systemsWithin = typeof deps.systemsWithin === "function" ? deps.systemsWithin : null;
  const stationsInSystem = typeof deps.stationsInSystem === "function" ? deps.stationsInSystem : null;
  const constants = deps.industryConstants || null;
  const facilityRanges = levelTable(constants && constants.FACILITY_RANGE_BY_SKILL_LEVEL, FACILITY_RANGE_BY_SKILL_LEVEL);
  const distanceSkills = skillTable(constants && constants.INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY, INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY);

  const safe = (fn, value) => {
    try {
      return toPositiveInt(fn(value), 0);
    } catch (_) {
      return 0;
    }
  };

  const rangeSkillOf = (activityID) => toPositiveInt(distanceSkills[toPositiveInt(activityID, 1)], 0);
  const rangeSkillName = (activityID) => SKILL_NAMES[rangeSkillOf(activityID)] || "its range skill";

  function industryRange(activityID, skills) {
    const skillTypeID = rangeSkillOf(activityID);
    if (!skillTypeID) return 0;
    return Math.max(0, Math.trunc(Number(facilityRanges[levelOf(skills, skillTypeID)]) || 0));
  }

  function sellRange(skills) {
    const jumpsAllowed = Number(MARKETING_JUMPS_BY_LEVEL[levelOf(skills, MARKETING)]);
    return jumpsAllowed >= RANGE_REGION ? Infinity : jumpsAllowed;
  }

  // Jumps from the base station to the station: 0 for the same system, null
  // when either system or the route is unknown.
  function jumpsBetween(fromStationID, toStationID) {
    if (!systemOf || !jumps) return null;
    const fromSystem = safe(systemOf, fromStationID);
    const toSystem = safe(systemOf, toStationID);
    if (!fromSystem || !toSystem) return null;
    if (fromSystem === toSystem) return 0;
    let count;
    try {
      count = Number(jumps(fromSystem, toSystem));
    } catch (_) {
      return null;
    }
    return Number.isFinite(count) && count >= 0 ? Math.trunc(count) : null;
  }

  function inIndustryRange(member, activityID, stationID) {
    const target = toPositiveInt(stationID, 0);
    const base = toPositiveInt(member && member.baseStationID, 0);
    if (!target || base === target) return { ok: true, jumps: 0 };
    if (!base) return { ok: false, jumps: null };
    const distance = jumpsBetween(base, target);
    if (distance === null) return { ok: false, jumps: null };
    return { ok: distance <= industryRange(activityID, member && member.skills), jumps: distance };
  }

  function inSellRange(member, stationID) {
    const target = toPositiveInt(stationID, 0);
    const base = toPositiveInt(member && member.baseStationID, 0);
    if (!target || base === target) return { ok: true, jumps: 0 };
    if (!base) return { ok: false, jumps: null };
    const range = sellRange(member && member.skills);
    if (range === RANGE_STATION) return { ok: false, jumps: jumpsBetween(base, target) };
    // eve.js sells into the session's region's book: another region sells nothing.
    const fromRegion = regionOf ? safe(regionOf, base) : 0;
    const toRegion = regionOf ? safe(regionOf, target) : 0;
    const distance = jumpsBetween(base, target);
    if (!fromRegion || fromRegion !== toRegion || distance === null) return { ok: false, jumps: distance };
    return { ok: distance <= range, jumps: distance };
  }

  // Systems to stations, both ways asked once per system (the map never changes).
  const stationCache = new Map();
  function stationsOf(systemID) {
    if (!stationsInSystem) return [];
    if (!stationCache.has(systemID)) {
      let list = [];
      try {
        list = (stationsInSystem(systemID) || []).map((entry) => toPositiveInt(entry && typeof entry === "object" ? entry.stationID : entry, 0)).filter(Boolean);
      } catch (_) {
        list = [];
      }
      if (stationCache.size > 5000) stationCache.clear();
      stationCache.set(systemID, [...new Set(list)].sort((a, b) => a - b));
    }
    return stationCache.get(systemID);
  }
  function ringOf(systemID, radius) {
    try {
      return (systemsWithin(systemID, radius) || []).map((entry) => ({ systemID: toPositiveInt(entry && entry.systemID, 0), jumps: Number(entry && entry.jumps) }))
        .filter((entry) => entry.systemID && entry.systemID !== systemID);
    } catch (_) {
      return [];
    }
  }
  function systemJumps(fromSystem, toSystem) {
    if (fromSystem === toSystem) return 0;
    try {
      const count = Number(jumps(fromSystem, toSystem));
      return Number.isFinite(count) && count >= 0 ? Math.trunc(count) : null;
    } catch (_) {
      return null;
    }
  }

  const nearestCache = new Map();
  function nearestInRange(member, kind, stationID, options = {}) {
    const target = toPositiveInt(stationID, 0);
    const base = toPositiveInt(member && member.baseStationID, 0);
    if (!target) return null;
    const selling = kind === "sell";
    const sameRegion = selling || options.sameRegion === true;
    const range = selling ? sellRange(member && member.skills) : industryRange(toPositiveInt(kind, 1), member && member.skills);
    const distance = base ? jumpsBetween(base, target) : null;
    if (base === target) return { stationID: base, jumps: 0 };
    if (distance === null) return null;
    const inRange = selling ? inSellRange(member, target).ok : distance <= range;
    if (inRange) return { stationID: base, jumps: 0 };
    const own = { stationID: target, jumps: distance };
    if (range <= 0 || !systemsWithin || !stationsInSystem) return own;
    const key = `${selling ? "sell" : kind}|${range}|${sameRegion ? 1 : 0}|${base}|${target}`;
    if (nearestCache.has(key)) return nearestCache.get(key);
    const targetSystem = safe(systemOf, target);
    const baseSystem = safe(systemOf, base);
    const targetRegion = sameRegion && regionOf ? safe(regionOf, target) : 0;
    const regionOk = (candidate) => !sameRegion || (targetRegion && safe(regionOf, candidate) === targetRegion);
    let best = own;
    const consider = (systemID, fromBase) => {
      if (fromBase === null || fromBase >= best.jumps) return;
      const found = stationsOf(systemID).find(regionOk);
      if (found) best = { stationID: found, jumps: fromBase };
    };
    if (range === Infinity) {
      // Region-wide: the nearest station to the base in the work's region.
      for (const entry of [{ systemID: baseSystem, jumps: 0 }, ...ringOf(baseSystem, distance - 1)].sort((a, b) => a.jumps - b.jumps || a.systemID - b.systemID)) {
        consider(entry.systemID, Number.isFinite(entry.jumps) ? entry.jumps : systemJumps(baseSystem, entry.systemID));
        if (best !== own) break;
      }
    } else {
      // The systems the skill reaches the work from, nearest to the base wins.
      const ring = [{ systemID: targetSystem, jumps: 0 }, ...ringOf(targetSystem, range)]
        .filter((entry) => entry.jumps <= range)
        .map((entry) => ({ systemID: entry.systemID, fromBase: systemJumps(baseSystem, entry.systemID) }))
        .sort((a, b) => (a.fromBase === null) - (b.fromBase === null) || (a.fromBase - b.fromBase) || (a.systemID - b.systemID));
      for (const entry of ring) consider(entry.systemID, entry.fromBase);
    }
    if (nearestCache.size > 5000) nearestCache.clear();
    nearestCache.set(key, best);
    return best;
  }

  return Object.freeze({ industryRange, inIndustryRange, inSellRange, jumpsBetween, nearestInRange, rangeSkillName, rangeSkillOf, sellRange });
}

module.exports = {
  FACILITY_RANGE_BY_SKILL_LEVEL,
  INDUSTRY_DISTANCE_SKILL_BY_ACTIVITY,
  MARKETING,
  MARKETING_JUMPS_BY_LEVEL,
  RANGE_REGION,
  RANGE_SOLAR_SYSTEM,
  RANGE_STATION,
  SCIENTIFIC_NETWORKING,
  SUPPLY_CHAIN_MANAGEMENT,
  createWorkRange,
};
