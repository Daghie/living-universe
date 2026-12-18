"use strict";

// b26 P3 mission board: what empire faction stations are short of right now. The shortage-delivery
// sweep fills it every 5 minutes from economyPort.listShortages (a key after 3 short sweeps in a row;
// review must-fix 3). Memory only: a restart empties it for three sweeps. Reserved quantities are
// rebuilt from the persisted mission rows on every sweep.
//
// Bounded: at most MAX_ROWS rows (oldest seen out), rows unseen for ROW_TTL_MS drop on read.
// Every call is O(1) or O(rows of one station).

const MAX_ROWS = 256;
const ROW_TTL_MS = 6 * 60 * 60 * 1000;

const keyOf = (factionID, stationID, typeID) => `${Number(factionID)}:${Number(stationID)}:${Number(typeID)}`;

function createShortageBoard({ maxRows = MAX_ROWS, rowTtlMs = ROW_TTL_MS } = {}) {
  const rows = new Map(); // key -> row; Map order = insertion order, refreshed on note
  const byStation = new Map(); // stationID -> Set(key)
  const reserved = new Map(); // key -> units promised by open LU missions
  const counters = { noted: 0, cleared: 0, evicted: 0 };

  function drop(key) {
    const row = rows.get(key);
    if (!row) return;
    rows.delete(key);
    const set = byStation.get(row.stationID);
    if (set) {
      set.delete(key);
      if (!set.size) byStation.delete(row.stationID);
    }
  }

  // Called by the station-trading stage for each reviewed empire target.
  function note(target, needed, priceISK, nowMs) {
    const key = keyOf(target.factionID, target.stationID, target.typeID);
    if (!(needed > 0) || !(priceISK > 0)) {
      if (rows.has(key)) counters.cleared += 1;
      drop(key);
      return;
    }
    drop(key);
    rows.set(key, {
      key,
      factionID: Number(target.factionID),
      corporationID: Number(target.corporationID),
      stationID: Number(target.stationID),
      typeID: Number(target.typeID),
      needed: Math.floor(needed),
      priceISK: Number(priceISK),
      seenAtMs: nowMs,
    });
    let set = byStation.get(Number(target.stationID));
    if (!set) byStation.set(Number(target.stationID), set = new Set());
    set.add(key);
    counters.noted += 1;
    while (rows.size > maxRows) {
      drop(rows.keys().next().value);
      counters.evicted += 1;
    }
  }

  function reservedFor(target) {
    return reserved.get(keyOf(target.factionID, target.stationID, target.typeID)) || 0;
  }

  function addReserved(key, units) {
    const next = (reserved.get(key) || 0) + units;
    if (next > 0) reserved.set(key, next);
    else reserved.delete(key);
  }

  function resetReserved(entries = []) {
    reserved.clear();
    for (const { key, units } of entries) addReserved(key, units);
  }

  // Live rows for one station and faction, with what is still free to promise.
  function rowsFor(stationID, factionID, nowMs) {
    const set = byStation.get(Number(stationID));
    if (!set) return [];
    const out = [];
    for (const key of [...set]) {
      const row = rows.get(key);
      if (!row || nowMs - row.seenAtMs > rowTtlMs) {
        drop(key);
        continue;
      }
      if (row.factionID !== Number(factionID)) continue;
      const free = row.needed - (reserved.get(key) || 0);
      if (free > 0) out.push({ ...row, free });
    }
    return out;
  }

  function hasStation(stationID) {
    return byStation.has(Number(stationID));
  }

  function stats() {
    let reservedUnits = 0;
    for (const units of reserved.values()) reservedUnits += units;
    return { boardRows: rows.size, boardStations: byStation.size, reservedKeys: reserved.size, reservedUnits, ...counters };
  }

  function rowFor(key) {
    return rows.get(key) || null;
  }

  return { note, reservedFor, addReserved, resetReserved, rowsFor, rowFor, hasStation, stats, keyOf };
}

module.exports = { MAX_ROWS, ROW_TTL_MS, createShortageBoard, keyOf };
