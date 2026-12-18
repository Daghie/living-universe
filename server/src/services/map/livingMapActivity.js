"use strict";

// Living Universe traffic for the in-game Map "Statistics" modes (#391).
//
//   jumps / kills  A ring of 24 hourly slots. A bump is one Map increment into the current hour's
//                  slot. A new hour replaces the slot that held the hour 24 h back (O(1); nothing
//                  scans entries to expire them). startPersistence() saves the dirty slots every
//                  5 minutes and at shutdown and reloads the last 24 h at boot (a crash loses at most 5 minutes).
//                  Worst case memory: 24 slots x 2 Maps x one entry per system with traffic.
//   pilots         sol/sta for GetClusterGameStatisticsForClient, built from the pilot directory
//                  and the live player sessions in one pass, memoised 60 s.
//
// Client contract (installed client, mapSvc.GetInfoOnPilotsBySolarSystemIDs): key = solarSystemID -
// 30000000, sol = every pilot in the system, sta = the docked ones only, statDivisor 1.
//
// Time is wall-clock: GetHistory windows are wall-clock, and the LU sim clock can be warped.

const HOUR_MS = 3_600_000;
const SLOTS = 24;
const MEMO_MS = 60_000;
const SYSTEM_KEY_OFFSET = 30_000_000;

let clock = () => Date.now();
let deps = null;
let slots = new Array(SLOTS).fill(null);
let readMemo = new Map();
let statsMemo = null;
// Persistence: slot indexes changed since the last flush. Off until startPersistence() runs.
const dirty = new Set();
let persistence = null; // { store, timer, unregisterShutdown }

function hourOf(nowMs) { return Math.floor(nowMs / HOUR_MS); }

function currentSlot(nowMs) {
  const hour = hourOf(nowMs);
  const index = hour % SLOTS;
  let slot = slots[index];
  if (!slot || slot.hour !== hour) {
    if (slot && slot.hour > hour) return null; // a late write for an hour already gone
    slot = slots[index] = { hour, jumps: new Map(), kills: new Map() };
  }
  return slot;
}

function bump(kind, systemID, weight, nowMs) {
  const id = Number(systemID);
  if (!(id > 0)) return;
  const slot = currentSlot(nowMs === undefined ? clock() : nowMs);
  if (!slot) return;
  slot[kind].set(id, (slot[kind].get(id) || 0) + weight);
  dirty.add(slot.hour % SLOTS); // persisted by the next flush, never per bump
}

function recordJump(systemID, weight = 1, nowMs) { bump("jumps", systemID, weight > 0 ? weight : 1, nowMs); }
function recordKill(systemID, nowMs) { bump("kills", systemID, 1, nowMs); }

function listCounts(kind, hours, nowMs) {
  const at = nowMs === undefined ? clock() : nowMs;
  const windowHours = Math.max(1, Math.min(SLOTS, Number(hours) | 0 || 1));
  const memoKey = `${kind}:${windowHours}`;
  const memo = readMemo.get(memoKey);
  if (memo && at >= memo.atMs && at - memo.atMs < MEMO_MS) return memo.counts;
  const nowHour = hourOf(at);
  const counts = new Map();
  for (const slot of slots) {
    if (!slot || slot.hour > nowHour || slot.hour <= nowHour - windowHours) continue;
    for (const [systemID, count] of slot[kind]) counts.set(systemID, (counts.get(systemID) || 0) + count);
  }
  readMemo.set(memoKey, { atMs: at, counts });
  return counts;
}

function listJumpCounts(hours, nowMs) { return listCounts("jumps", hours, nowMs); }
function listKillCounts(hours, nowMs) { return listCounts("kills", hours, nowMs); }

// ---- Persistence ------------------------------------------------------------------------
// The ring survives a restart: otherwise the 24 h views are empty after every boot. Rows live in the
// map service's own table at /livingActivity/<slotIndex> = { hour, jumps: [[systemID, n]], kills: [...] }.
// A bump only marks its slot dirty; a timer and the shutdown hook write the dirty slots (normally the
// one current hour), so recording stays one Map increment with no store call.
const TABLE = "mapTelemetry";
const ROOT = "/livingActivity";
const FLUSH_EVERY_MS = 5 * 60_000;

function defaultStore() {
  const repo = require("../../gameStore/tableRepository").createTableRepository("service:map", { strict: true });
  return {
    load() {
      const result = repo.read(TABLE, ROOT);
      return result && result.success ? result.data : null;
    },
    saveSlot(index, row) {
      const result = repo.write(TABLE, `${ROOT}/${index}`, row);
      return !(result && result.success === false);
    },
  };
}

function loadPersisted(nowMs) {
  const raw = persistence.store.load();
  if (!raw || typeof raw !== "object") return 0;
  const nowHour = hourOf(nowMs === undefined ? clock() : nowMs);
  let loaded = 0;
  for (const row of Object.values(raw)) {
    const hour = Number(row && row.hour);
    // Only an hour still inside the 24 h window; the ring index is the hour itself, so it cannot move.
    if (!Number.isInteger(hour) || hour > nowHour || hour <= nowHour - SLOTS) continue;
    const index = hour % SLOTS;
    let slot = slots[index];
    if (slot && slot.hour !== hour) {
      if (slot.hour > hour) continue; // a newer hour already holds the slot
      slot = null;
    }
    if (!slot) slot = slots[index] = { hour, jumps: new Map(), kills: new Map() };
    for (const kind of ["jumps", "kills"]) {
      if (!Array.isArray(row[kind])) continue;
      for (const entry of row[kind]) {
        const systemID = Number(entry && entry[0]);
        const count = Number(entry && entry[1]);
        if (systemID > 0 && count > 0) slot[kind].set(systemID, (slot[kind].get(systemID) || 0) + count);
      }
    }
    loaded += 1;
  }
  readMemo = new Map();
  return loaded;
}

function flush() {
  if (!persistence || dirty.size === 0) return 0;
  let written = 0;
  for (const index of [...dirty]) {
    const slot = slots[index];
    if (!slot) { dirty.delete(index); continue; }
    try {
      const row = { hour: slot.hour, jumps: [...slot.jumps], kills: [...slot.kills] };
      if (persistence.store.saveSlot(index, row) === false) continue; // stays dirty; the next flush retries
      dirty.delete(index);
      written += 1;
    } catch (_error) {
      // A failed write must never reach the sim tick; the slot stays dirty for the next flush.
    }
  }
  return written;
}

// Boot, before the world ticks. Loads the saved ring, then flushes every `flushEveryMs` and at shutdown.
// Safe to call twice. `options.store` is for tests; `options.registerShutdown(fn)` defaults to the gameStore hook.
function startPersistence(options = {}) {
  if (persistence) return { loaded: 0, alreadyStarted: true };
  persistence = { store: options.store || defaultStore(), timer: null, unregisterShutdown: null };
  let loaded = 0;
  try {
    loaded = loadPersisted(options.nowMs);
  } catch (_error) {
    // A table that cannot be read starts the ring empty, as before.
  }
  const every = Number(options.flushEveryMs) > 0 ? Number(options.flushEveryMs) : FLUSH_EVERY_MS;
  persistence.timer = setInterval(flush, every);
  if (typeof persistence.timer.unref === "function") persistence.timer.unref();
  const register = options.registerShutdown || ((fn) => require("../../gameStore").registerShutdownHook("map-living-activity", fn));
  try {
    persistence.unregisterShutdown = register(flush) || null;
  } catch (_error) {
    // No shutdown hook: the timer alone bounds the loss to one interval.
  }
  return { loaded };
}

function stopPersistence() {
  if (!persistence) return;
  flush();
  if (persistence.timer) clearInterval(persistence.timer);
  if (typeof persistence.unregisterShutdown === "function") persistence.unregisterShutdown();
  persistence = null;
}

// The pilot directory is a Living Universe module, so a stock service does not name it (the
// synthetic-pilot seam test walks services/ for that). The directory registers its own count here
// when it loads, the way it registers with the pilot authority.
let registeredPilotCounter = () => new Map();
function registerPilotCounter(counter) {
  if (typeof counter === "function") registeredPilotCounter = counter;
}

function defaultDeps() {
  const sessionRegistry = require("../chat/sessionRegistry");
  return {
    countPilotsBySystem: () => registeredPilotCounter(),
    getSessions: () => sessionRegistry.getSessions(),
    getStationSystemID: (stationID) => {
      const station = require("../../space/worldData").getStationByID(stationID);
      return station && station.solarSystemID;
    },
  };
}

// Known space only (#504): stock EveJS 261115.2 and retail leave wormhole space (31,000,000 and up) off the star map.
function isMapSystem(systemID) { return systemID >= SYSTEM_KEY_OFFSET && systemID < 31_000_000; }

function buildStatistics() {
  const source = deps || (deps = defaultDeps());
  const sol = new Map();
  const sta = new Map();
  const add = (systemID, docked) => {
    if (!isMapSystem(systemID)) return;
    sol.set(systemID, (sol.get(systemID) || 0) + 1);
    if (docked) sta.set(systemID, (sta.get(systemID) || 0) + 1);
  };
  for (const [systemID, [total, docked]] of source.countPilotsBySystem()) {
    if (!isMapSystem(systemID)) continue;
    sol.set(systemID, (sol.get(systemID) || 0) + total);
    if (docked > 0) sta.set(systemID, (sta.get(systemID) || 0) + docked);
  }
  const counted = new Set(); // one count per character, however many sessions it has (#504)
  for (const session of source.getSessions()) {
    if (!session || !(Number(session.characterID) > 0)) continue;
    if (counted.has(Number(session.characterID))) continue;
    counted.add(Number(session.characterID));
    // Docked in a station or in a player structure (#504: a structure used to count as in space).
    const stationID = Number(session.stationid || session.stationID) || 0;
    const structureID = Number(session.structureid || session.structureID) || 0;
    let systemID = Number(session.solarsystemid2 || session.solarsystemid || session.solarSystemID) || 0;
    if (!systemID && stationID && source.getStationSystemID) systemID = Number(source.getStationSystemID(stationID)) || 0;
    add(systemID, stationID > 0 || structureID > 0);
  }
  const toEntries = (map) => [...map.entries()].sort((a, b) => a[0] - b[0]).map(([id, n]) => [id - SYSTEM_KEY_OFFSET, n]);
  return { sol: toEntries(sol), sta: toEntries(sta) };
}

// { sol: [[key, count]], sta: [[key, docked]] }, memoised 60 s: a repeat call does no walk.
function buildClusterStatistics(nowMs) {
  const at = nowMs === undefined ? clock() : nowMs;
  if (statsMemo && at >= statsMemo.atMs && at - statsMemo.atMs < MEMO_MS) return statsMemo.value;
  statsMemo = { atMs: at, value: buildStatistics() };
  return statsMemo.value;
}

module.exports = {
  recordJump,
  recordKill,
  listJumpCounts,
  listKillCounts,
  buildClusterStatistics,
  registerPilotCounter,
  startPersistence,
  stopPersistence,
  flush,
  _testing: {
    reset() {
      if (persistence && persistence.timer) clearInterval(persistence.timer);
      persistence = null; dirty.clear();
      slots = new Array(SLOTS).fill(null); readMemo = new Map(); statsMemo = null; deps = null; clock = () => Date.now();
    },
    dirtyCount() { return dirty.size; },
    setClock(fn) { clock = fn; },
    // LU off: nothing registered. Returns what was registered so a test can put it back.
    unregisterPilotCounter() { const was = registeredPilotCounter; registeredPilotCounter = () => new Map(); return was; },
    setDeps(next) { deps = next; statsMemo = null; },
    bucketCount() { return slots.filter(Boolean).length; },
    entryCount() { let n = 0; for (const slot of slots) if (slot) n += slot.jumps.size + slot.kills.size; return n; },
    slotAt(hour) { return slots[hour % SLOTS]; },
  },
};
