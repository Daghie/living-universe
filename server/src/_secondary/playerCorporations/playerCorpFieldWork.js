"use strict";

// Ratting and exploration for idle player corporation members: per-hour
// income and loss-risk tables keyed by hull class, the member's skills and
// the home system's security band. A window rolls its outcome once, from a
// random stream seeded by the window key, so a restart rolls the same one.
//
// The tables start from what an attentive player earns an hour in that hull
// and band, then scale it by MEMBER_EFFICIENCY: a member works every window,
// unattended, so it earns well below a player. Skills move income and risk
// within the band. Bounties and loot both create ISK, as in EVE.

// A member earns this share of what a player earns in the same hull.
// Idle mining's yield uses the same share.
const MEMBER_EFFICIENCY = 0.6;

// What a player earns an hour in highsec, by hull class.
const PLAYER_ISK_PER_HOUR = Object.freeze({
  ratting: Object.freeze({
    frigate: 3_000_000,
    destroyer: 5_000_000,
    cruiser: 10_000_000,
    battlecruiser: 18_000_000,
    battleship: 30_000_000,
  }),
  exploration: Object.freeze({
    frigate: 6_000_000,
    destroyer: 6_000_000,
    covert_ops: 9_000_000,
  }),
});

// Income multiplier by the home system's security band.
const SECURITY_INCOME = Object.freeze({ high: 1, low: 1.8, null: 2.6 });

// Chance an hour of losing the hull, by band, then by hull class.
const RISK_PER_HOUR = Object.freeze({
  ratting: Object.freeze({ high: 0.004, low: 0.03, null: 0.05 }),
  exploration: Object.freeze({ high: 0.002, low: 0.025, null: 0.045 }),
});
const HULL_RISK = Object.freeze({
  ratting: Object.freeze({ frigate: 1.3, destroyer: 1.15, cruiser: 1, battlecruiser: 0.9, battleship: 0.8 }),
  exploration: Object.freeze({ frigate: 1, destroyer: 1.2, covert_ops: 0.35 }),
});

// Mining can lose the ship too (operation centers, step 5). Chance an hour of
// losing it, by the mined system's shown security band, then by hull class.
const MINING_RISK_PER_HOUR = Object.freeze({ high: 0.002, low: 0.02, null: 0.04 });
const MINING_HULL_RISK = Object.freeze({ mining_frigate: 1.3, barge: 1.0, exhumer: 0.8, industrial_command: 0.6 });

// Of a ratting window's gross, the share that is loot (the rest is bounties).
// Loot rides in the hold, so a loss loses it; bounties paid before the loss
// are kept.
const RATTING_LOOT_SHARE = 0.15;
// A rat is worth about this much in bounty, for the kill count.
const AVERAGE_RAT_BOUNTY = Object.freeze({ high: 25_000, low: 45_000, null: 80_000 });
// Undock, warp out and back, and dock: time a window does not work.
const TRIP_MS = 3 * 60 * 1000;
// Exploration pays in lumps: most windows find little, one in ten a good can.
const EXPLORATION_JACKPOT_CHANCE = 0.1;
const EXPLORATION_JACKPOT = 4;

// Ship group names by hull class; a hull outside these does no field work.
const HULL_CLASS_BY_GROUP = Object.freeze({
  Frigate: "frigate",
  "Assault Frigate": "frigate",
  Interceptor: "frigate",
  "Electronic Attack Ship": "frigate",
  "Expedition Frigate": "frigate",
  "Logistics Frigate": "frigate",
  "Stealth Bomber": "frigate",
  "Covert Ops": "covert_ops",
  Destroyer: "destroyer",
  Interdictor: "destroyer",
  "Tactical Destroyer": "destroyer",
  "Command Destroyer": "destroyer",
  Cruiser: "cruiser",
  "Heavy Assault Cruiser": "cruiser",
  Logistics: "cruiser",
  "Combat Recon Ship": "cruiser",
  "Force Recon Ship": "cruiser",
  "Heavy Interdiction Cruiser": "cruiser",
  "Strategic Cruiser": "cruiser",
  "Combat Battlecruiser": "battlecruiser",
  "Attack Battlecruiser": "battlecruiser",
  "Command Ship": "battlecruiser",
  Battleship: "battleship",
  Marauder: "battleship",
  "Black Ops": "battleship",
});

const CLASS_LABELS = Object.freeze({
  frigate: "frigate",
  destroyer: "destroyer",
  cruiser: "cruiser",
  battlecruiser: "battlecruiser",
  battleship: "battleship",
  covert_ops: "covert ops",
});

function hullClassForGroup(groupName) {
  return HULL_CLASS_BY_GROUP[String(groupName || "")] || null;
}

function securityBand(security) {
  const value = Number(security);
  if (!Number.isFinite(value)) return "high";
  // Rounded to one place, as the client shows it: 0.45 reads as 0.5.
  const shown = Math.round(value * 10) / 10;
  if (shown >= 0.5) return "high";
  if (shown > 0) return "low";
  return "null";
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// progress: 0..1, how much of its next rung the member has trained (1 at the
// top of its ladder). Income runs 0.8x to 1.2x with it, and risk 1.3x to 0.7x.
function skillFactors(progress) {
  const value = clamp(Number(progress) || 0, 0, 1);
  return { income: 0.8 + 0.4 * value, risk: 1.3 - 0.6 * value };
}

// The expected rates for one member, before the window's roll.
function rates({ activity, hullClass, band, progress, riskMultiplier = 1 }) {
  const base = PLAYER_ISK_PER_HOUR[activity] && PLAYER_ISK_PER_HOUR[activity][hullClass];
  if (!base) return null;
  const factors = skillFactors(progress);
  const securityBandName = SECURITY_INCOME[band] ? band : "high";
  const iskPerHour = base * MEMBER_EFFICIENCY * SECURITY_INCOME[securityBandName] * factors.income;
  const riskPerHour = clamp(
    RISK_PER_HOUR[activity][securityBandName] * (HULL_RISK[activity][hullClass] || 1) * factors.risk *
      Math.max(0, Number(riskMultiplier) || 0),
    0,
    1,
  );
  return { iskPerHour, riskPerHour, band: securityBandName };
}

// One window's outcome. request: { activity: ratting|exploration, hullClass,
// security, progress, windowMs, random, riskMultiplier }. Returns null when
// the hull class does not do this work.
function rollWindow(request = {}) {
  const activity = request.activity === "exploration" ? "exploration" : "ratting";
  const band = securityBand(request.security);
  const expected = rates({
    activity,
    hullClass: request.hullClass,
    band,
    progress: request.progress,
    riskMultiplier: request.riskMultiplier ?? 1,
  });
  if (!expected) return null;
  const random = typeof request.random === "function" ? request.random : Math.random;
  const workedMs = Math.max(0, (Number(request.windowMs) || 0) - TRIP_MS);
  const hours = workedMs / 3_600_000;
  const lossChance = 1 - Math.pow(1 - expected.riskPerHour, hours);
  // The rolls are drawn in a fixed order so a window rolls the same each time.
  const lossRoll = random();
  const whenRoll = random();
  const varianceRoll = random();
  const jackpotRoll = random();
  const lost = hours > 0 && lossRoll < lossChance;
  // A loss lands somewhere in the window; what was earned before it counts.
  const workedShare = lost ? whenRoll : 1;
  let variance;
  if (activity === "exploration") {
    // Mean 1: 10% at 4x, otherwise 0.3x to 1.1x (mean 0.7).
    variance = jackpotRoll < EXPLORATION_JACKPOT_CHANCE ? EXPLORATION_JACKPOT : 0.3 + 0.8 * varianceRoll;
  } else {
    variance = 0.7 + 0.6 * varianceRoll;
  }
  const earned = expected.iskPerHour * hours * workedShare * variance;
  let bounty = 0;
  let loot = 0;
  if (activity === "ratting") {
    bounty = earned * (1 - RATTING_LOOT_SHARE);
    loot = lost ? 0 : earned * RATTING_LOOT_SHARE;
  } else {
    loot = lost ? 0 : earned;
  }
  bounty = roundIsk(bounty);
  loot = roundIsk(loot);
  return {
    activity,
    hullClass: request.hullClass,
    band: expected.band,
    hours: Math.round(hours * 1000) / 1000,
    iskPerHour: Math.round(expected.iskPerHour),
    riskPerHour: expected.riskPerHour,
    lossChance,
    lost,
    workedShare: Math.round(workedShare * 1000) / 1000,
    bounty,
    loot,
    gross: roundIsk(bounty + loot),
    rats: activity === "ratting" ? Math.round(bounty / AVERAGE_RAT_BOUNTY[expected.band]) : 0,
  };
}

// One mining window's loss roll. request: { security (the mined system's),
// hullClass (mining_frigate, barge, exhumer, industrial_command; any other
// counts as 1.0), windowMs, random, riskMultiplier (the dev knob, default 1) }. Pure. Returns { lost, whenShare }:
// whenShare is how far into the worked time the loss lands. The caller passes
// its own random stream, so the ore rolls of the window do not change.
function miningLoss(request = {}) {
  const band = securityBand(request.security);
  const hullFactor = MINING_HULL_RISK[request.hullClass] ?? 1;
  const riskPerHour = clamp(MINING_RISK_PER_HOUR[band] * hullFactor * Math.max(0, Number(request.riskMultiplier ?? 1) || 0), 0, 1);
  const random = typeof request.random === "function" ? request.random : Math.random;
  const workedMs = Math.max(0, (Number(request.windowMs) || 0) - TRIP_MS);
  const hours = workedMs / 3_600_000;
  const lossChance = 1 - Math.pow(1 - riskPerHour, hours);
  // Drawn in a fixed order so a window rolls the same each time.
  const lossRoll = random();
  const whenRoll = random();
  const lost = hours > 0 && lossRoll < lossChance;
  return { lost, whenShare: lost ? Math.round(whenRoll * 1000) / 1000 : 1 };
}

module.exports = {
  AVERAGE_RAT_BOUNTY,
  CLASS_LABELS,
  HULL_CLASS_BY_GROUP,
  MEMBER_EFFICIENCY,
  MINING_HULL_RISK,
  MINING_RISK_PER_HOUR,
  PLAYER_ISK_PER_HOUR,
  RISK_PER_HOUR,
  SECURITY_INCOME,
  TRIP_MS,
  hullClassForGroup,
  miningLoss,
  rates,
  rollWindow,
  securityBand,
  skillFactors,
};
