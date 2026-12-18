"use strict";

// What each manufacturing station used (operation centers step 11a), the model
// for a hub's stock on site as ammoUse.targetsByStation is for a base's ammo.
// Each installed job records its materials under the station of its batch;
// the last seven days of them are that station's target per type
// (lib/jobs/plannerDeliveries keeps that much in the hub's Industry division).
//
// Stored per corp at /industryUse/<corpID>/<key>: { atMs, stationID, lines:
// [{ typeID, quantity }] }, one per installed job (the key is the job), so a
// job seen again after a restart is not counted twice.

const WINDOW_MS = 7 * 24 * 3600 * 1000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function encodeKey(key) {
  return encodeURIComponent(String(key)).replace(/\./g, "%2E");
}

function createIndustryUse(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const memory = new Map();

  function warn(message) {
    if (log) log.warn(`[industryUse] ${message}`);
  }

  function readEvents(corpID) {
    if (!repo) return { ...(memory.get(corpID) || {}) };
    try {
      const result = repo.read(table, `/industryUse/${corpID}`);
      return result && result.success && result.data && typeof result.data === "object" ? { ...result.data } : {};
    } catch (error) {
      warn(`use unreadable corp=${corpID}: ${error.message}`);
      return {};
    }
  }

  // One saved event, or null.
  function readEvent(corpID, key) {
    if (!repo) return (memory.get(corpID) || {})[encodeKey(key)] || null;
    try {
      const result = repo.read(table, `/industryUse/${corpID}/${encodeKey(key)}`);
      // An empty answer (a repo may list a missing path as {}) is no event.
      const data = result && result.success ? result.data : null;
      return data && typeof data === "object" && Number(data.atMs) > 0 ? data : null;
    } catch (error) {
      warn(`use unreadable corp=${corpID}: ${error.message}`);
      return null;
    }
  }

  function write(corpID, key, event) {
    if (!repo) {
      const events = { ...(memory.get(corpID) || {}) };
      if (event) events[encodeKey(key)] = event;
      else delete events[encodeKey(key)];
      memory.set(corpID, events);
      return true;
    }
    try {
      const path = `/industryUse/${corpID}/${encodeKey(key)}`;
      const result = event ? repo.write(table, path, event) : repo.remove(table, path);
      return !(result && result.success === false);
    } catch (error) {
      warn(`use not saved corp=${corpID}: ${error.message}`);
      return false;
    }
  }

  // An installed job's materials: { key, stationID, items: { [typeID]: quantity } }.
  // Recorded once per key; a job with no station or no materials records nothing.
  function record(corporationID, entry = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const stationID = toPositiveInt(entry.stationID, 0);
    const key = String(entry.key || "");
    if (!corpID || !stationID || !key) return false;
    const lines = Object.entries(entry.items || {})
      .map(([typeID, quantity]) => ({ typeID: toPositiveInt(typeID, 0), quantity: toPositiveInt(quantity, 0) }))
      .filter((line) => line.typeID && line.quantity)
      .sort((a, b) => a.typeID - b.typeID);
    if (!lines.length) return false;
    if (readEvent(corpID, key)) return false;
    return write(corpID, key, { atMs: now(), stationID, lines });
  }

  // { [stationID]: [{ typeID, quantity }] }: the last seven days of use per
  // station, by type. Older events are dropped.
  function targetsByStation(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const cutoff = now() - WINDOW_MS;
    const byStation = new Map();
    for (const [encoded, event] of Object.entries(readEvents(corpID))) {
      if (!event || !(Number(event.atMs) >= cutoff)) {
        if (event) write(corpID, decodeURIComponent(encoded), null);
        continue;
      }
      const stationID = toPositiveInt(event.stationID, 0);
      if (!stationID) continue;
      const byType = byStation.get(stationID) || new Map();
      for (const line of event.lines || []) byType.set(line.typeID, (byType.get(line.typeID) || 0) + toPositiveInt(line.quantity, 0));
      byStation.set(stationID, byType);
    }
    const result = {};
    for (const [stationID, byType] of byStation) {
      result[stationID] = [...byType].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
    }
    return result;
  }

  return Object.freeze({ record, targetsByStation });
}

module.exports = { INDUSTRY_USE_WINDOW_MS: WINDOW_MS, createIndustryUse };
