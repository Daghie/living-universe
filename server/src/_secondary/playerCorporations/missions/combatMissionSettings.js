"use strict";

// Corp combat missions v1 (b34, owner order 46): the CEO's top mission level and the retired agent-range alias.
// Item 87 Q5 (owner 7 Dec): the effective agent range is the member's Center Radius (centers/operationCenters.js
// SetCenter radius field, 0-5, here missions/combatMissionWiring rangeFor). The 0-10 `rangeJumps` below is kept only
// as a display alias for old rows and the window: a corp with no center record falls back to it, default 5.
// The highest mission level its pilots run can only lower the ship cap.

const { DEFAULTS } = require("../playerCorpCombatMissions");

const DEFAULT_RANGE_JUMPS = DEFAULTS.rangeJumps;
const DEFAULT_MAX_LEVEL = DEFAULTS.ownerMaxLevel;
const MAX_RANGE_JUMPS = 10;
// Order 47: the ladder ends at level 4 (battleship); level 5 is not reachable.
const MAX_LEVEL = 4;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A number, or a string of one; anything else (blank, true, false) is NaN so it is refused.
function wholeNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

function clamp(entry) {
  const range = entry && entry.rangeJumps !== null && entry.rangeJumps !== undefined ? Number(entry.rangeJumps) : NaN;
  const level = entry && entry.maxLevel !== null && entry.maxLevel !== undefined ? Number(entry.maxLevel) : NaN;
  return {
    rangeJumps: Number.isInteger(range) && range >= 0 && range <= MAX_RANGE_JUMPS ? range : DEFAULT_RANGE_JUMPS,
    maxLevel: Number.isInteger(level) && level >= 1 && level <= MAX_LEVEL ? level : DEFAULT_MAX_LEVEL,
  };
}

function createCombatMissionSettings(deps = {}) {
  const { getCorporationRecord } = deps;
  if (typeof getCorporationRecord !== "function") throw new TypeError("createCombatMissionSettings requires getCorporationRecord");
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();

  function load(corpID) {
    if (cache.has(corpID)) return { value: cache.get(corpID), readable: true };
    let value = clamp(null);
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/combatMissions/${corpID}`);
        if (result && result.success && result.data) value = clamp(result.data);
      } catch (error) {
        if (log) log.warn(`[combatMissions] settings unreadable corp=${corpID}: ${error.message}`);
        return { value, readable: false };
      }
    }
    cache.set(corpID, value);
    return { value, readable: true };
  }

  function of(corporationID) {
    return { ...load(toPositiveInt(corporationID, 0)).value };
  }

  // CEO only. request: { corporationID, characterID, rangeJumps?, maxLevel? }; a field left out keeps its value.
  function set(request = {}) {
    const corpID = toPositiveInt(request.corporationID, 0);
    let corporation = null;
    try {
      corporation = corpID ? getCorporationRecord(corpID) : null;
    } catch (_) {
      corporation = null;
    }
    if (!corporation) return { success: false, errorMsg: "PLAYER_CORP_NOT_FOUND" };
    if (toPositiveInt(request.characterID, 0) !== toPositiveInt(corporation.ceoID, 0)) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
    const current = load(corpID);
    if (!current.readable) return { success: false, errorMsg: "PLAYER_CORP_COMBAT_MISSIONS_NOT_SAVED" };
    const next = { ...current.value };
    if (request.rangeJumps !== undefined && request.rangeJumps !== null) {
      const range = wholeNumber(request.rangeJumps);
      if (!Number.isInteger(range) || range < 0 || range > MAX_RANGE_JUMPS) return { success: false, errorMsg: "PLAYER_CORP_COMBAT_MISSIONS_RANGE_INVALID" };
      next.rangeJumps = range;
    }
    if (request.maxLevel !== undefined && request.maxLevel !== null) {
      const level = wholeNumber(request.maxLevel);
      if (!Number.isInteger(level) || level < 1 || level > MAX_LEVEL) return { success: false, errorMsg: "PLAYER_CORP_COMBAT_MISSIONS_LEVEL_INVALID" };
      next.maxLevel = level;
    }
    if (repo) {
      try {
        const written = repo.write(table, `/combatMissions/${corpID}`, { ...next, updatedAtMs: now() });
        if (written && written.success === false) return { success: false, errorMsg: "PLAYER_CORP_COMBAT_MISSIONS_NOT_SAVED" };
      } catch (_) {
        return { success: false, errorMsg: "PLAYER_CORP_COMBAT_MISSIONS_NOT_SAVED" };
      }
    }
    cache.set(corpID, next);
    return { success: true, data: { ...next } };
  }

  return Object.freeze({ of, set });
}

module.exports = { createCombatMissionSettings, MAX_LEVEL, MAX_RANGE_JUMPS };
