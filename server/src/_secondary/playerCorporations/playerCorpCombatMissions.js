"use strict";

// LU Corp combat missions v1 (owner orders 46-49, 23 Nov 2026): a combat pilot's daily work can be a virtual
// mission of an agent in range instead of plain ratting. This file is the pure part: the ship cap, the pilot's
// earned standing, the agent finder and the window roll. The roll returns the SAME outcome shape as
// playerCorpFieldWork.rollWindow (+ mission, lp, missionsDone), so the simulation's tax line, loss handling,
// ammo burn and roster read it unchanged. Design: internal-docs/reviewers/corp/DESIGN-b34-corp-combat-missions-v1-20261123.md.
//
// NEW numbers (reversible, flagged for review): STANDING_STEPS, MISSION_MINUTES, LEVEL_RISK, the 0.7-1.3 pay
// variance (taken from the ratting roll). The ship cap is the owner's (order 47); T2 = one step up (our reading).

const { rollWindow } = require("./playerCorpFieldWork");

// Highest mission level a hull class may take (order 47: Frigate L1, Destroyer L1-2, Cruiser L2-3, BC L3, BS L4).
// The table's lower bounds are not used: a pilot with no standing starts at L1 whatever it flies.
const SHIP_MAX_LEVEL = Object.freeze({ frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 3, battleship: 4 });
// Completed missions needed for L1..L4 (earned standing, order 47/Q1=A). L5 is not reachable in v1.
const STANDING_STEPS = Object.freeze([0, 5, 15, 40]);
// Item 87 (Q5, owner 7 Dec): the agent range IS the member's Center Radius (the Centers page SetCenter radius
// field, 0-5). The old 0-10 CEO "Agent range" retires to a display alias: it is kept in settings so an old row and
// the window still read, but the effective limit is the center's radius. A member with no center record (a corp
// with no HQ center yet) falls back to the alias, and the alias default is 5 (it was 3 before item 87).
const AGENT_RANGE_MAX = 5;
const DEFAULT_AGENT_RANGE_JUMPS = 5;
const DEFAULTS = Object.freeze({ enabled: true, rangeJumps: DEFAULT_AGENT_RANGE_JUMPS, ownerMaxLevel: 4 });
// How long one mission takes the pilot, in minutes, by level: a window earns its worked share of the mission.
const MISSION_MINUTES = Object.freeze({ 1: 20, 2: 30, 3: 45, 4: 60, 5: 90 });
// Loss risk by level, as a multiple of the ratting hour's risk for the band and hull.
// Coord decision 23 Nov (R20): 0.6 (L1 safest) up to 1.0 (L4 = the ratting risk), so the expected net never drops below ratting.
const LEVEL_RISK = Object.freeze({ 1: 0.6, 2: 0.7, 3: 0.85, 4: 1.0, 5: 1.0 });
// Of a window's gross, the share that is loot (as ratting).
const LOOT_SHARE = 0.15;

function levelOfStanding(done) {
  const count = Number(done) || 0;
  let level = 1;
  for (let index = 1; index < STANDING_STEPS.length; index += 1) if (count >= STANDING_STEPS[index]) level = index + 1;
  return level;
}

// The level a pilot may take now: the lowest of the ship cap (T2 one step up), the owner's maximum (it can only
// lower) and the pilot's standing. 0 = no mission (a hull that cannot fight, or the owner switched it off for them).
function maxLevelFor({ hullClass, t2 = false, done = 0, ownerMax = DEFAULTS.ownerMaxLevel } = {}) {
  const cap = SHIP_MAX_LEVEL[hullClass];
  if (!cap) return 0;
  const owner = Math.trunc(Number(ownerMax));
  if (!(owner >= 1)) return 0;
  return Math.min(cap + (t2 ? 1 : 0), owner, levelOfStanding(done));
}

// Item 87 Q5: the jumps a member may look for an agent, from its Center Radius. A known center radius (0-5, whole
// jumps) wins; otherwise the retired alias (0-10 >DEFAULT 5) is the fallback. Never null: a range of 0 means "this
// system only", which chooseAgent already reads.
function wholeRange(value, max) {
  const numeric = typeof value === "number" ? value
    : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isInteger(numeric) && numeric >= 0 && numeric <= max ? numeric : null;
}

function agentRangeFor({ centerRadius, aliasRangeJumps } = {}) {
  const radius = wholeRange(centerRadius, AGENT_RANGE_MAX);
  if (radius !== null) return radius;
  const alias = wholeRange(aliasRangeJumps, 10);
  return alias !== null ? alias : DEFAULT_AGENT_RANGE_JUMPS;
}

function hashOf(text) {
  let hash = 2166136261;
  for (const char of String(text)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return hash;
}

// The agent for a window: combat (encounter) agents with a pirate faction, inside the range in jumps, level up to
// the pilot's, the best level first, then the nearest; equal agents are spread by the window key.
// agents: an iterable of the shared agent index entries; jumpsBySystem: Map systemID -> jumps from the pilot's base.
function chooseAgent({ agents, jumpsBySystem, rangeJumps = DEFAULTS.rangeJumps, level, key = "" } = {}) {
  const wanted = Math.trunc(Number(level));
  if (!(wanted >= 1) || !jumpsBySystem) return null;
  const found = [];
  for (const agent of agents || []) {
    if (!agent || agent.kind !== "encounter" || !agent.pirateKey) continue;
    const agentLevel = Number(agent.level) || 0;
    if (agentLevel < 1 || agentLevel > wanted) continue;
    if (!jumpsBySystem.has(agent.solarSystemID)) continue;
    const jumps = Number(jumpsBySystem.get(agent.solarSystemID));
    if (!(jumps >= 0) || jumps > Number(rangeJumps)) continue;
    found.push({ agent, jumps, level: agentLevel });
  }
  if (!found.length) return null;
  found.sort((a, b) => b.level - a.level || a.jumps - b.jumps || a.agent.agentID - b.agent.agentID);
  const best = found.filter((entry) => entry.level === found[0].level && entry.jumps === found[0].jumps);
  const chosen = best[hashOf(key) % best.length];
  return { agent: chosen.agent, jumps: chosen.jumps };
}

// One window of mission work. request: { level, pay: { [level]: { isk, baseLP } }, hullClass, security, progress,
// windowMs, random, riskMultiplier, lpFactor, agent }. Null when the hull class does not fight or no pay is known.
function rollMission(request = {}) {
  const level = Math.trunc(Number(request.level));
  const pay = request.pay && request.pay[level];
  if (!(level >= 1) || !pay) return null;
  const outcome = rollWindow({
    activity: "ratting",
    hullClass: request.hullClass,
    security: request.security,
    progress: request.progress,
    windowMs: request.windowMs,
    random: request.random,
    // The risk of the level on top of the ratting risk (and the dev knob).
    riskMultiplier: (request.riskMultiplier ?? 1) * (LEVEL_RISK[level] || 1),
  });
  if (!outcome) return null;
  // The ratting roll's variance (0.7-1.3) is read back from its own numbers, so the random stream is not drawn twice.
  const base = outcome.iskPerHour * outcome.hours * outcome.workedShare;
  const variance = base > 0 ? outcome.gross / base : 1;
  const fraction = outcome.hours * outcome.workedShare / (MISSION_MINUTES[level] / 60);
  // Coord decision 23 Nov (owner order 46: missions are the pilots' daily ISK source, so they must not cut income): the
  // window earns the mission reward share PLUS the rat bounties and loot the same ship would earn ratting for the same
  // minutes (the ratting roll above, level risk included). No extra multiplier.
  const total = Number(pay.isk) * fraction * variance;
  const rewardLoot = outcome.lost ? 0 : Math.round(total * LOOT_SHARE);
  const bounty = outcome.bounty + Math.round(total * (1 - LOOT_SHARE));
  const loot = outcome.loot + rewardLoot;
  return {
    ...outcome,
    bounty,
    loot,
    gross: bounty + loot,
    rats: outcome.rats,
    lp: Math.max(0, Math.round(Number(pay.baseLP || 0) * (Number(request.lpFactor) > 0 ? Number(request.lpFactor) : 1) * fraction)),
    missionsDone: Math.round(fraction * 1000) / 1000,
    mission: { level, agentID: request.agent ? Number(request.agent.agentID) || 0 : 0 },
  };
}

module.exports = {
  AGENT_RANGE_MAX, DEFAULT_AGENT_RANGE_JUMPS, DEFAULTS, LEVEL_RISK, LOOT_SHARE, MISSION_MINUTES, SHIP_MAX_LEVEL,
  STANDING_STEPS, agentRangeFor, chooseAgent, levelOfStanding, maxLevelFor, rollMission,
};
