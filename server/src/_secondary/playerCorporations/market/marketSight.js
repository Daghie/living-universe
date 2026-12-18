"use strict";

// Seen regions (regional sales, S-2). The corp may read a region's buy orders
// only for 24 hours after one of its members has been in that region. A member
// is "in" a region while it is based there (refreshed every pass for every
// member, any career) and when a work trip lands there.
// Saved per corp in the planning table at /marketSight/<corpID> =
// { [regionID]: { seenAtMs } }.
//
//   see(corpID, regionID, atMs?) -> boolean   marks the region seen (now by default)
//   seenRegions(corpID) -> [regionID]         seen within SIGHT_MS, ascending
//   isSeen(corpID, regionID) -> boolean
//
// A region whose saved sight is less than REWRITE_MS old is not written again
// (one write per region per 10 minutes, not one per member per pass); a later
// sighting moves it in memory and is written once the saved one is that old.
// A restart loses at most those 10 minutes of a region's sight; based members
// see theirs again on the first pass.

const SIGHT_MS = 24 * 60 * 60 * 1000;
const REWRITE_MS = 10 * 60 * 1000;

const toId = (value) => Math.trunc(Number(value)) || 0;

function createMarketSight(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const cache = new Map();
  // corpID -> { [regionID]: seenAtMs } as last written (or read): what a
  // restart would find, so a sighting is written once that is REWRITE_MS old.
  const saved = new Map();
  const savedOf = (value) => Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, entry.seenAtMs]));
  // Records read while the row was unreadable: never written back, so a read
  // error cannot wipe the saved regions.
  const unreadable = new WeakSet();

  function clean(map) {
    const out = {};
    for (const [key, entry] of Object.entries(map && typeof map === "object" ? map : {})) {
      const regionID = toId(key);
      const seenAtMs = Number(entry && entry.seenAtMs) || 0;
      if (regionID > 0 && seenAtMs > 0) out[regionID] = { seenAtMs };
    }
    return out;
  }

  function load(corpID) {
    if (cache.has(corpID)) return cache.get(corpID);
    let value = {};
    if (repo && corpID) {
      try {
        const result = repo.read(table, `/marketSight/${corpID}`);
        if (result && result.success && result.data) value = clean(result.data);
        saved.set(corpID, savedOf(value));
      } catch (error) {
        if (log) log.warn(`[sight] record unreadable corp=${corpID}: ${error.message}`);
        unreadable.add(value);
        return value;
      }
    }
    cache.set(corpID, value);
    return value;
  }

  function see(corporationID, regionID, atMs) {
    const corpID = toId(corporationID);
    const region = toId(regionID);
    if (!corpID || region <= 0) return false;
    const value = load(corpID);
    if (unreadable.has(value)) return false;
    const at = Number(atMs) > 0 ? Number(atMs) : now();
    const old = value[region];
    if (old && old.seenAtMs >= at) return true;
    value[region] = { seenAtMs: at };
    // Saved lately (within REWRITE_MS, and still live): kept in memory only.
    const prior = Number((saved.get(corpID) || {})[region]) || 0;
    if (prior && now() - prior < SIGHT_MS && at - prior < REWRITE_MS) return true;
    for (const key of Object.keys(value)) if (now() - value[key].seenAtMs >= SIGHT_MS) delete value[key];
    if (repo) {
      try {
        const result = repo.write(table, `/marketSight/${corpID}`, value);
        if (!(result && result.success === false)) saved.set(corpID, savedOf(value));
      } catch (error) {
        if (log) log.warn(`[sight] corp ${corpID} not saved: ${error.message}`);
      }
    } else {
      saved.set(corpID, savedOf(value));
    }
    return true;
  }

  function seenRegions(corporationID) {
    const value = load(toId(corporationID));
    return Object.keys(value)
      .filter((key) => now() - value[key].seenAtMs < SIGHT_MS)
      .map(Number)
      .sort((a, b) => a - b);
  }

  function isSeen(corporationID, regionID) {
    return seenRegions(corporationID).includes(toId(regionID));
  }

  return Object.freeze({ isSeen, see, seenRegions });
}

// A producer of the corp pass: the region of each active member's station
// and of its base is seen, whatever its career, at most once per everyMs
// (REWRITE_MS by default) per corp: a sighting lasts a day and is written at
// most every 10 minutes, so reading every member each pass bought nothing.
// deps: { sight, listMembers(corpID) -> [{ characterID (or memberID), state, homeStationID }],
// baseOf(corpID, row) -> stationID (optional: the base from the listed row
// itself, no lookup), else baseStationOf(corpID, { memberID }) -> stationID
// (optional), regionOf(stationID) -> regionID, now, everyMs }.
function createSightWork(deps = {}) {
  const { sight, listMembers, regionOf } = deps;
  if (!sight || typeof listMembers !== "function" || typeof regionOf !== "function") {
    throw new TypeError("createSightWork requires sight, listMembers and regionOf");
  }
  const baseOf = typeof deps.baseOf === "function" ? deps.baseOf : null;
  const baseStationOf = typeof deps.baseStationOf === "function" ? deps.baseStationOf : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const everyMs = Number(deps.everyMs) >= 0 ? Number(deps.everyMs) : REWRITE_MS;
  const lastTick = new Map(); // corpID -> when its members were last read
  return Object.freeze({
    tick(corporationID) {
      const corpID = toId(corporationID);
      const last = lastTick.get(corpID);
      if (last !== undefined && now() - last < everyMs) return;
      lastTick.set(corpID, now());
      for (const member of listMembers(corpID) || []) {
        if (member.state !== "active") continue;
        sight.see(corpID, toId(regionOf(member.homeStationID)));
        // The member store's rows are keyed by characterID (no memberID field).
        const memberID = toId(member.memberID || member.characterID);
        if (baseOf) sight.see(corpID, toId(regionOf(baseOf(corpID, member))));
        else if (baseStationOf && memberID) sight.see(corpID, toId(regionOf(baseStationOf(corpID, { memberID }))));
      }
    },
  });
}

module.exports = { SIGHT_MS, createMarketSight, createSightWork };
