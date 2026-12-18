"use strict";

// Military and industrial development indices in claimed nullsec systems.
//
// The rules are deliberately simple:
//   - a player's NPC bounty kill adds military points;
//   - a player's mined volume (m3) adds industrial points;
//   - once a day, at 11:00 UTC, both indices lose a fixed amount.
// Two settings scale the gains and the daily loss for a solo server.
//
// The client's scale (devIndexUtil.py, build 3724492) is 100,000 points an hour
// for 96 hours per level, six bands, so 0 to 57.6M points across levels 0-5.
// CCP's Dominion notes say an idle index loses about one level every four
// days; the daily loss of 24 hours x 100,000 points matches that. CCP never
// published gain amounts, so the two gain numbers below are our own choice.

const path = require("path");
const log = require("../../utils/logger");
const config = require(path.join(__dirname, "../../config"));
const { getWallclockNowMs } = require("../../space/runtime/runtimeClock");
const { createDurableSchedulerBinding } = require("../_shared/durableSchedulerBinding");
const { DEV_INDEX_LEVEL_WIDTH } = require("./sovConstants");

const DAY_MS = 24 * 60 * 60 * 1000;

const INDEX_RULES = Object.freeze({
  militaryPointsPerNpcKill: 40000,
  industrialPointsPerCubicMeter: 20,
  dailyDecayPoints: 100000 * 24,
  dailyDecayHourUtc: 11,
  maxPoints: DEV_INDEX_LEVEL_WIDTH * 6,
  saveIntervalMs: 60 * 1000,
});

const DURABLE_DECAY_JOB_TYPE = "sovereignty.index-decay";
const JOB_ID = "sovereignty:index-decay";
const JOB_IDS = [`${JOB_ID}:0`, `${JOB_ID}:1`];
const binding = createDurableSchedulerBinding({ requires: ["schedule", "cancel"] });

// solarSystemID -> { military, industrial } points not yet saved.
const pendingGains = new Map();
let saveTimer = null;
let nextJobIndex = 0;
let closing = false;

function sovState() {
  return require("./sovState");
}

function readMultiplier(key) {
  const value = Number(config[key]);
  return Number.isFinite(value) && value >= 0 ? value : 1;
}

function getGainMultiplier() {
  return readMultiplier("sovereigntyIndexGainMultiplier");
}

function getDecayMultiplier() {
  return readMultiplier("sovereigntyIndexDecayMultiplier");
}

function getDailyDecayPoints() {
  return Math.round(INDEX_RULES.dailyDecayPoints * getDecayMultiplier());
}

// The most recent 11:00 UTC at or before nowMs.
function getLatestDecayBoundaryMs(nowMs) {
  const date = new Date(nowMs);
  const boundary = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    INDEX_RULES.dailyDecayHourUtc,
  );
  return boundary <= nowMs ? boundary : boundary - DAY_MS;
}

function getNextDecayBoundaryMs(nowMs) {
  return getLatestDecayBoundaryMs(nowMs) + DAY_MS;
}

function isClaimedSystem(system) {
  return Boolean(system && Number(system.allianceID) > 0 && Number(system.infrastructureHubID) > 0);
}

function clampPoints(points) {
  return Math.max(0, Math.min(INDEX_RULES.maxPoints, Math.floor(points)));
}

function isIncreasing(gainedSinceDecay) {
  const decay = getDailyDecayPoints();
  return decay > 0 ? gainedSinceDecay > decay : gainedSinceDecay > 0;
}

function addGain(solarSystemID, kind, points) {
  const systemID = Number(solarSystemID) || 0;
  if (systemID <= 0 || !(points > 0)) return false;
  let system;
  try {
    system = sovState().getSystemState(systemID);
  } catch (error) {
    return false;
  }
  if (!isClaimedSystem(system)) return false;
  const entry = pendingGains.get(systemID) || { military: 0, industrial: 0 };
  entry[kind] += points;
  pendingGains.set(systemID, entry);
  scheduleSave();
  return true;
}

// A player's NPC bounty kill in a system.
function recordNpcKill(solarSystemID, count = 1) {
  const kills = Math.max(0, Number(count) || 0);
  return addGain(
    solarSystemID,
    "military",
    kills * INDEX_RULES.militaryPointsPerNpcKill * getGainMultiplier(),
  );
}

// A player's mined volume (ore, ice or gas) in a system.
function recordMinedVolume(solarSystemID, cubicMeters) {
  const volume = Math.max(0, Number(cubicMeters) || 0);
  return addGain(
    solarSystemID,
    "industrial",
    volume * INDEX_RULES.industrialPointsPerCubicMeter * getGainMultiplier(),
  );
}

function scheduleSave() {
  if (saveTimer || closing) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      savePendingGains();
    } catch (error) {
      log.warn(`[SovIndex] saving index gains failed: ${error.message}`);
    }
  }, INDEX_RULES.saveIntervalMs);
  if (typeof saveTimer.unref === "function") saveTimer.unref();
}

// Writes the collected gains, one save per system. Fractions of a point stay
// collected for the next save.
function savePendingGains(nowMs = getWallclockNowMs()) {
  const state = sovState();
  let saved = 0;
  for (const [systemID, entry] of [...pendingGains.entries()]) {
    const military = Math.floor(entry.military);
    const industrial = Math.floor(entry.industrial);
    const system = state.getSystemState(systemID);
    if (!isClaimedSystem(system)) {
      pendingGains.delete(systemID);
      continue;
    }
    if (military <= 0 && industrial <= 0) continue;
    const current = system.devIndices || {};
    const militaryGained = Math.max(0, Number(current.militaryGainedSinceDecay) || 0) + military;
    const industrialGained = Math.max(0, Number(current.industrialGainedSinceDecay) || 0) + industrial;
    const next = state.upsertSystemState(systemID, {
      devIndices: {
        ...current,
        militaryPoints: clampPoints((Number(current.militaryPoints) || 0) + military),
        industrialPoints: clampPoints((Number(current.industrialPoints) || 0) + industrial),
        militaryGainedSinceDecay: militaryGained,
        industrialGainedSinceDecay: industrialGained,
        militaryIncreasing: isIncreasing(militaryGained),
        industrialIncreasing: isIncreasing(industrialGained),
        decayedAtMs: Number(current.decayedAtMs) > 0
          ? Number(current.decayedAtMs)
          : getLatestDecayBoundaryMs(nowMs),
      },
    }, { suppressStructureSync: true });
    if (!next) continue;
    entry.military -= military;
    entry.industrial -= industrial;
    if (entry.military < 1 && entry.industrial < 1) pendingGains.delete(systemID);
    saved += 1;
  }
  return saved;
}

// Applies every 11:00 UTC loss that has passed since each system's last one,
// including days the server was off. A system with points but no recorded
// loss yet (set by a GM command, or from an older save) starts counting from
// the latest 11:00 instead of losing days it never tracked.
function settleDailyDecay(nowMs = getWallclockNowMs()) {
  savePendingGains(nowMs);
  const state = sovState();
  const boundaryMs = getLatestDecayBoundaryMs(nowMs);
  const decayPerDay = getDailyDecayPoints();
  let systems = 0;
  for (const system of state.listAllSovereigntySystemStates()) {
    const current = system && system.devIndices;
    if (!current) continue;
    const decayedAtMs = Number(current.decayedAtMs) || 0;
    const military = Number(current.militaryPoints) || 0;
    const industrial = Number(current.industrialPoints) || 0;
    if (decayedAtMs <= 0) {
      if (military <= 0 && industrial <= 0) continue;
      state.upsertSystemState(system.solarSystemID, {
        devIndices: { ...current, decayedAtMs: boundaryMs },
      }, { suppressStructureSync: true });
      continue;
    }
    const days = Math.floor((boundaryMs - decayedAtMs) / DAY_MS);
    if (days <= 0) continue;
    const loss = days * decayPerDay;
    state.upsertSystemState(system.solarSystemID, {
      devIndices: {
        ...current,
        militaryPoints: clampPoints(military - loss),
        industrialPoints: clampPoints(industrial - loss),
        militaryGainedSinceDecay: 0,
        industrialGainedSinceDecay: 0,
        militaryIncreasing: false,
        industrialIncreasing: false,
        decayedAtMs: decayedAtMs + days * DAY_MS,
      },
    }, { suppressStructureSync: true });
    systems += 1;
  }
  return { systems, boundaryMs };
}

async function schedule() {
  const scheduler = binding.get();
  if (!scheduler || closing) return;
  return scheduler.schedule({
    jobID: JOB_IDS[nextJobIndex],
    type: DURABLE_DECAY_JOB_TYPE,
    dueAtMs: getNextDecayBoundaryMs(getWallclockNowMs()),
    payload: {},
  });
}

function bindDurableScheduler(scheduler) {
  closing = false;
  return binding.bind(scheduler);
}

function unbindDurableScheduler(scheduler) {
  return binding.unbind(scheduler);
}

async function reconcileDurableDecay() {
  const scheduler = binding.get();
  if (scheduler) {
    for (const jobID of JOB_IDS) await scheduler.cancel(jobID);
  }
  nextJobIndex = 0;
  const summary = settleDailyDecay();
  await schedule();
  return summary;
}

async function handleDurableDecay(job = {}) {
  if (closing) return { systems: 0 };
  // Alternate job IDs so the running job is acknowledged, as hub fuel does.
  const currentIndex = JOB_IDS.indexOf(String(job.jobID || ""));
  const summary = settleDailyDecay();
  nextJobIndex = currentIndex >= 0 ? 1 - currentIndex : 1 - nextJobIndex;
  await schedule();
  return summary;
}

async function shutdown() {
  closing = true;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  savePendingGains();
}

module.exports = {
  INDEX_RULES,
  DURABLE_DECAY_JOB_TYPE,
  recordNpcKill,
  recordMinedVolume,
  savePendingGains,
  settleDailyDecay,
  bindDurableScheduler,
  unbindDurableScheduler,
  reconcileDurableDecay,
  handleDurableDecay,
  shutdown,
};
