"use strict";

// The recording hooks of the member history (build plan step 14). Each is a
// one-line call at the place the work happens; each reads the active store
// (lib/stats/memberStats), does nothing without one, and never throws: a
// failure is logged and the real work goes on.

const { getActiveMemberStats } = require("./memberStats");
const { log } = require("../log");

function guarded(label, fn) {
  return (...args) => {
    const stats = getActiveMemberStats();
    if (!stats) return;
    try {
      fn(stats, ...args);
    } catch (error) {
      log.warn(`[memberStats] ${label} not recorded: ${error.message}`);
    }
  };
}

// The window's own activity to the work it counts as; other activities
// (exploration, building) add to the day only: their sites and jobs are
// recorded where they happen.
const WINDOW_WORK = Object.freeze({ mining: "mining", buyback: "buyback", ratting: "combat" });

function oreUnits(ore) {
  const out = {};
  for (const entry of Array.isArray(ore) ? ore : []) {
    const typeID = Math.trunc(Number(entry && entry.typeID) || 0);
    const quantity = Number(entry && entry.quantity) || 0;
    if (typeID > 0 && quantity > 0) out[typeID] = (out[typeID] || 0) + quantity;
  }
  return out;
}

// A settled background window (treasury.recordWindow's request), with the ore
// it mined when known (the simulation's pending window of the same key).
const recordWindow = guarded("window", (stats, window, { ore = null, place = null } = {}) => {
  const gross = Number(window.gross) || 0;
  const day = { earned: gross, windows: 1 };
  const units = oreUnits(ore);
  if (Object.keys(units).length) day.oreUnits = units;
  const kills = Math.trunc(Number(window.kills) || 0);
  if (kills > 0 || window.activity === "ratting") day.combat = { kills, bounties: gross };
  const work = WINDOW_WORK[window.activity];
  if (work) stats.addWork(window.corporationID, window.characterID, { work, day, isk: gross, place });
  else stats.addWork(window.corporationID, window.characterID, { work: "window", day, isk: gross, place, quiet: true });
});

const SCIENCE_FIELDS = Object.freeze({ "research-me": "research", "research-te": "research", copy: "copies", invention: "inventions" });

// A delivered corp industry job: { kind, typeID, runs, units } and the wage paid.
const recordJob = guarded("job", (stats, corporationID, characterID, { science, kind, typeID, units, wage = 0 }) => {
  if (science) {
    const field = SCIENCE_FIELDS[kind] || "research";
    stats.addWork(corporationID, characterID, { work: "science", day: { science: { [field]: 1 }, jobs: { wage } }, isk: wage });
    return;
  }
  const runs = typeID ? { [typeID]: Math.max(1, Math.trunc(Number(units) || 1)) } : {};
  stats.addWork(corporationID, characterID, { work: "job", day: { jobs: { runs, wage } }, isk: wage });
});

// A delivered courier contract.
const recordHaul = guarded("haul", (stats, corporationID, characterID, { m3 = 0, reward = 0, place = null }) => {
  stats.addWork(corporationID, characterID, { work: "haul", day: { hauls: { trips: 1, m3: Number(m3) || 0 } }, isk: Number(reward) || 0, place });
});

// A PI pickup brought home: { goods: [{ typeID, quantity }], tax (ISK paid), place }.
const recordPi = guarded("pi", (stats, corporationID, characterID, { goods = [], tax = 0, place = null }) => {
  const runs = {};
  let units = 0;
  for (const line of Array.isArray(goods) ? goods : []) {
    const typeID = Math.trunc(Number(line && line.typeID) || 0);
    const quantity = Math.trunc(Number(line && line.quantity) || 0);
    if (typeID > 0 && quantity > 0) {
      runs[typeID] = (runs[typeID] || 0) + quantity;
      units += quantity;
    }
  }
  stats.addWork(corporationID, characterID, { work: "pi", day: { pi: { pickups: 1, units, tax: Number(tax) || 0, runs } }, place });
});

// An explorer's hacked site: { items } looted, in a system.
const recordSite = guarded("site", (stats, corporationID, characterID, { items = 0, place = null }) => {
  stats.addWork(corporationID, characterID, { work: "explore", day: { explore: { sites: 1, lootItems: Number(items) || 0 } }, place });
});

// joined, left, career, step, ship_taken, ship_lost, srp, training_started, training_done.
const recordEvent = guarded("event", (stats, corporationID, characterID, kind, text, isk) => {
  stats.addEvent(corporationID, characterID, { kind, text, isk });
});

module.exports = { oreUnits, recordEvent, recordHaul, recordJob, recordPi, recordSite, recordWindow };
