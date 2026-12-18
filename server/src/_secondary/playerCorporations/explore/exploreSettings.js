"use strict";

// The CEO's explorer range (step 3, phase 5; 2026-11-10): how many
// jumps from its home an explorer scans for sites, and how many systems it
// may load at most. Defaults to 1 jump and 6 systems. Stored per corp in the
// planning table at /explore/<corpID>; set in the LU Corp window's Programs
// page.

const DEFAULT_JUMPS = 1;
const MAX_JUMPS = 5;
const DEFAULT_MAX_SYSTEMS = 6;
const MAX_SYSTEMS = 15; // each cold system costs ~130 ms of server tick (measured on gridcheck)

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A number, or a string of one; anything else (blank, true, false) is NaN so
// it is refused rather than read as 0 or 1.
function wholeNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

function createExploreSettings(deps = {}) {
  const { getCorporationRecord } = deps;
  if (typeof getCorporationRecord !== "function") throw new TypeError("createExploreSettings requires getCorporationRecord");
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();

  function clamp(entry) {
    const jumps = entry && entry.jumps !== null && entry.jumps !== undefined ? Number(entry.jumps) : NaN;
    const maxSystems = entry && entry.maxSystems !== null && entry.maxSystems !== undefined ? Number(entry.maxSystems) : NaN;
    return {
      jumps: Number.isInteger(jumps) && jumps >= 0 && jumps <= MAX_JUMPS ? jumps : DEFAULT_JUMPS,
      maxSystems: Number.isInteger(maxSystems) && maxSystems >= 1 && maxSystems <= MAX_SYSTEMS ? maxSystems : DEFAULT_MAX_SYSTEMS,
    };
  }

  // { value, readable }: an unreadable row is not cached, so the next call
  // reads it again, and set() refuses to write over it.
  function load(corpID) {
    if (cache.has(corpID)) return { value: cache.get(corpID), readable: true };
    let value = clamp(null);
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/explore/${corpID}`);
        if (result && result.success && result.data) value = clamp(result.data);
      } catch (error) {
        if (log) log.warn(`[explore] settings unreadable corp=${corpID}: ${error.message}`);
        return { value, readable: false };
      }
    }
    cache.set(corpID, value);
    return { value, readable: true };
  }

  // A copy: callers never change the cached range.
  function of(corporationID) {
    return { ...load(toPositiveInt(corporationID, 0)).value };
  }

  // CEO only. request: { corporationID, characterID, jumps?, maxSystems? }; a
  // field left out keeps its value.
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
    // Writing over a row we could not read would reset the field left out.
    if (!current.readable) return { success: false, errorMsg: "PLAYER_CORP_EXPLORE_NOT_SAVED" };
    const next = { ...current.value };
    if (request.jumps !== undefined && request.jumps !== null) {
      const jumps = wholeNumber(request.jumps);
      if (!Number.isInteger(jumps) || jumps < 0 || jumps > MAX_JUMPS) return { success: false, errorMsg: "PLAYER_CORP_EXPLORE_JUMPS_INVALID" };
      next.jumps = jumps;
    }
    if (request.maxSystems !== undefined && request.maxSystems !== null) {
      const maxSystems = wholeNumber(request.maxSystems);
      if (!Number.isInteger(maxSystems) || maxSystems < 1 || maxSystems > MAX_SYSTEMS) return { success: false, errorMsg: "PLAYER_CORP_EXPLORE_SYSTEMS_INVALID" };
      next.maxSystems = maxSystems;
    }
    if (repo) {
      try {
        const written = repo.write(table, `/explore/${corpID}`, { ...next, updatedAtMs: now() });
        if (written && written.success === false) return { success: false, errorMsg: "PLAYER_CORP_EXPLORE_NOT_SAVED" };
      } catch (_) {
        return { success: false, errorMsg: "PLAYER_CORP_EXPLORE_NOT_SAVED" };
      }
    }
    cache.set(corpID, next);
    return { success: true, data: { ...next } };
  }

  return Object.freeze({ of, set });
}

module.exports = { createExploreSettings, DEFAULT_JUMPS, DEFAULT_MAX_SYSTEMS, MAX_JUMPS, MAX_SYSTEMS };
