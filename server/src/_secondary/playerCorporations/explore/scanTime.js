"use strict";

// How long an explorer takes to scan a site out (step 3, phase 5). Decided
// 2026-11-10: no scan gate, a timer instead; the better the member's
// scanning skills, the quicker. One scan cycle is eve.js's own probe scan
// duration: the launcher's scanDuration (attribute 73; 10 s for a Core Probe
// Launcher I, 8 s when no launcher is found) times a multiplier per scanning
// skill, implant and online module. A site takes a fixed number of cycles to
// narrow down from a wide probe range to a pinpoint.
//
// The multiplier is eve.js's resolveCharacterScanDurationBonusMultiplier
// (services/exploration/scanMgrService.js:2147-2243), which is not exported,
// so it is reimplemented here with the skill levels passed in.

const DEFAULT_LAUNCHER_MS = 8000;
// Astrometric Rangefinding, Acquisition, Pinpointing, Astrometrics.
const SCAN_SKILL_TYPE_IDS = Object.freeze([25739, 25811, 25810, 3412]);
const ATTR_SCAN_DURATION = 73;
const ATTR_BONUS_PER_LEVEL = 66;
const ATTR_MODULE_DURATION_BONUS = 1906;
// Cycles to pin a site down: a wide scan, then narrower ones.
const SCAN_CYCLES = 5;

const finite = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

// attrs(typeID) -> { [attributeID]: value }
function cycleDurationMs({
  launcherTypeID = 0,
  skillLevels = {},
  implantTypeIDs = [],
  onlineModuleTypeIDs = [],
  attrs = () => ({}),
} = {}) {
  const launcherMs = launcherTypeID ? finite((attrs(launcherTypeID) || {})[ATTR_SCAN_DURATION]) : 0;
  let multiplier = 1;
  const levelOf = (typeID) => (skillLevels instanceof Map ? skillLevels.get(typeID) : skillLevels[typeID]) || 0;
  for (const typeID of SCAN_SKILL_TYPE_IDS) {
    const level = finite(levelOf(typeID));
    if (level <= 0) continue;
    const perLevel = finite((attrs(typeID) || {})[ATTR_BONUS_PER_LEVEL]);
    if (perLevel !== 0) multiplier *= 1 + (level * perLevel) / 100;
  }
  for (const typeID of implantTypeIDs) {
    const bonus = finite((attrs(typeID) || {})[ATTR_BONUS_PER_LEVEL]);
    if (bonus !== 0) multiplier *= 1 + bonus / 100;
  }
  for (const typeID of onlineModuleTypeIDs) {
    const bonus = finite((attrs(typeID) || {})[ATTR_MODULE_DURATION_BONUS]);
    if (bonus !== 0) multiplier *= 1 + bonus / 100;
  }
  return Math.max(1, Math.round((launcherMs > 0 ? launcherMs : DEFAULT_LAUNCHER_MS) * multiplier));
}

function scanTimeMs(options = {}) {
  return cycleDurationMs(options) * (Number(options.cycles) > 0 ? Math.trunc(Number(options.cycles)) : SCAN_CYCLES);
}

// The timer moved to luFleetCore (core.scan.scanTime, v1.4, same API). The
// seam: core's timer when core has one, else the copy above. A core timer
// that throws or answers no positive number is logged once and the copy
// above answers. getCore() -> luFleetCore's API or null.
function createScanTimer({ getCore = () => null, log = null } = {}) {
  let warned = false;
  function coreTimer() {
    let core = null;
    try {
      core = getCore();
    } catch (_) {
      core = null;
    }
    const timer = core && core.scan && core.scan.scanTime;
    return timer && typeof timer.scanTimeMs === "function" ? timer : null;
  }
  function timeMs(options = {}) {
    const timer = coreTimer();
    if (timer) {
      try {
        const value = Number(timer.scanTimeMs(options));
        if (Number.isFinite(value) && value > 0) return value;
        throw new Error(`answered ${value}`);
      } catch (error) {
        if (!warned && log) log.warn(`[ExploreWork] core scan timer failed, using the local one: ${error.message}`);
        warned = true;
      }
    }
    return scanTimeMs(options);
  }
  return Object.freeze({ scanTimeMs: timeMs, fromCore: () => Boolean(coreTimer()) });
}

module.exports = { cycleDurationMs, scanTimeMs, createScanTimer, SCAN_CYCLES, SCAN_SKILL_TYPE_IDS, DEFAULT_LAUNCHER_MS };
