"use strict";

// The rules of player corporation combat ops (fleet and roam), kept pure so
// the op service, the live squads and the tests all read one copy:
//
// - hull sizes and rules of engagement (what a fleet may shoot),
// - roam routes over the stargates,
// - the virtual outcome of a fleet op chunk or a roam's stop in a system,
//   rolled once from a seeded stream, so a restart rolls the same result.
//
// Virtual combat reuses the idle ratting tables (playerCorpFieldWork.js): a
// member on an op fights at OP_EFFICIENCY of a player instead of the idle
// MEMBER_EFFICIENCY, because the op picks its targets and flies as a fleet.

const {
  AVERAGE_RAT_BOUNTY,
  MEMBER_EFFICIENCY,
  rates,
  securityBand,
  skillFactors,
} = require("./playerCorpFieldWork");

// Smallest first. A capital is above every subcapital class.
const HULL_SIZES = Object.freeze(["frigate", "destroyer", "cruiser", "battlecruiser", "battleship", "capital"]);
const HULL_SIZE_RANK = Object.freeze(Object.fromEntries(HULL_SIZES.map((size, index) => [size, index])));

// What fleets may shoot. Players are never targets: members do not aggress
// capsuleers, whatever the rules say.
//   npcs:  any hostile NPC (rats and LU pirates)
//   below: hostile NPCs smaller than belowHullSize
//   avoid: nothing; the fleet only travels
const ROE_MODES = Object.freeze(["npcs", "below", "avoid"]);
const DEFAULT_ROE = Object.freeze({ mode: "npcs", belowHullSize: null });

// A member on an op earns this share of what a player earns in the hull.
const OP_EFFICIENCY = 0.8;
// A combat site is riskier than idle ratting in a belt; an LU pirate camp more so.
const SITE_RISK = Object.freeze({ rat_site: 2, hostile_site: 3, hold: 1 });
// Holding a system kills what wanders in: a share of a fleet's site pace.
const HOLD_INCOME_SHARE = 0.3;
// What a site holds in bounties, by security band; a pirate camp holds more.
const SITE_VALUE = Object.freeze({ high: 8_000_000, low: 20_000_000, null: 40_000_000 });
const HOSTILE_SITE_VALUE_FACTOR = 1.5;
// Difficulty (1-10 where a site has one) scales its value around 3.
const SITE_DIFFICULTY_PIVOT = 3;
// Each logi pilot cuts the fleet's loss risk, up to a cap.
const LOGI_RISK_CUT = 0.2;
const MAX_LOGI_RISK_CUT = 0.6;
// Of earned ISK, the share that is loot (as idle ratting).
const LOOT_SHARE = 0.15;

// A roam's stop in a system: the chance of meeting hostile NPCs, what size,
// how many, and how dangerous each size is.
const ENCOUNTER_CHANCE = Object.freeze({ high: 0.35, low: 0.6, null: 0.75 });
const ENCOUNTER_SIZE_WEIGHTS = Object.freeze({
  frigate: 35,
  destroyer: 20,
  cruiser: 25,
  battlecruiser: 12,
  battleship: 8,
});
const SIZE_BOUNTY_FACTOR = Object.freeze({ frigate: 0.5, destroyer: 0.8, cruiser: 1.5, battlecruiser: 3, battleship: 6, capital: 20 });
const SIZE_DANGER = Object.freeze({ frigate: 0.5, destroyer: 0.7, cruiser: 1, battlecruiser: 1.4, battleship: 2, capital: 5 });
const ENCOUNTER_LOSS_CHANCE = Object.freeze({ high: 0.01, low: 0.03, null: 0.05 });
const MAX_ENCOUNTER_COUNT = 4;

// ---- squad against site (issue 516) ----
// A squad of six starter Merlins (about 1,250 skill points, no tank) sent to a
// Guristas Hidden Hideaway killed nothing on grid: each hull shot, took damage
// and was warped out by the pilot brain. Off grid the same squad was credited
// 96 kills. Both sides now compare the squad with the site, in one unit: the
// hull weights of SIZE_DANGER above, read as "NPC hulls of that size".
//
// A site's strength is its strongest wave, from the dungeon template's
// encounters (siteRatingFromTemplate: spawn entries, else notes); a sentry
// gun weighs as a destroyer. The Guristas Hidden Hideaway the combat
// anomalies pack loads (client dungeon 3433) opens with a sentry, 6 frigates
// and 2 cruisers: 5.7, and holds 23 hulls over its 5 waves.
const SITE_HULL_WEIGHT = Object.freeze({ ...SIZE_DANGER, sentry: 0.7 });
// A site with a difficulty and no wave list: 4 x difficulty - 2, fitted to
// the combat anomalies pack (176 templates rated from spawn entries, median
// strongest wave by difficulty: 1 -> 2, 2 -> 5, 3 -> 7.9, 4 -> 12.3,
// 5 -> 20.4), never below 1.
const SITE_STRENGTH_BASE = -2;
const SITE_STRENGTH_PER_DIFFICULTY = 4;
// Such a site's hull count, for the off-grid kills: the pack's median of
// hulls per point of strength (3.6; quartiles 2.6 and 5).
const FALLBACK_HULLS_PER_STRENGTH = 3.6;
// The squad must bring more than this share of the site's strength to be sent
// at all: at exactly this share the off-grid pace is nothing, so a squad
// sent there would only stall.
// The issue's squad, six Merlins, rates 6 x 0.5 x 1.2 = 3.6 at the top of a
// one-rung ladder (2.4 untrained) against the Hideaway's 5.7: 0.63 (0.42),
// and must fail with margin. Six trained Caracals (7.2, 1.26) and six trained
// destroyers (5.04, 0.88) pass. Below it a squad also earns nothing off grid,
// as it earns nothing on grid.
const MIN_STRENGTH_RATIO = 0.8;
// At or above this share a squad fights at the full off-grid pace; between
// the two the pace rises in a straight line.
const FULL_STRENGTH_RATIO = 1.5;

const MAX_ROUTE_SYSTEMS = 15;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function roundIsk(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

// ---- hull sizes ----

const CAPITAL_WORDS = /\b(dreadnought|carrier|titan|supercarrier|force auxiliary|capital)\b/i;

// A hull size from an item group name, NPC groups included ("Asteroid Blood
// Raider Battleship", "Destroyer"). Battlecruiser is read before cruiser.
function hullSizeOfGroupName(groupName) {
  const name = String(groupName || "");
  if (!name) return null;
  if (CAPITAL_WORDS.test(name)) return "capital";
  if (/battleship|marauder|black ops/i.test(name)) return "battleship";
  if (/battlecruiser|command ship/i.test(name)) return "battlecruiser";
  if (/cruiser|logistics$|recon/i.test(name)) return "cruiser";
  if (/destroyer|interdictor/i.test(name)) return "destroyer";
  if (/frigate|interceptor|covert ops|stealth bomber/i.test(name)) return "frigate";
  return null;
}

function hullSizeLabel(size) {
  return size === "battlecruiser" ? "battlecruiser" : String(size || "unknown");
}

// ---- rules of engagement ----

function normalizeRoe(input, fallback = DEFAULT_ROE) {
  const base = { ...(fallback || DEFAULT_ROE) };
  if (!input || typeof input !== "object") return base;
  const mode = input.mode === undefined ? base.mode : String(input.mode || "").toLowerCase();
  if (!ROE_MODES.includes(mode)) return null;
  const size = input.belowHullSize === undefined ? base.belowHullSize : String(input.belowHullSize || "").toLowerCase();
  if (mode === "below") {
    if (!Object.hasOwn(HULL_SIZE_RANK, size) || HULL_SIZE_RANK[size] === 0) return null;
    return { mode, belowHullSize: size };
  }
  return { mode, belowHullSize: null };
}

function describeRoe(roe) {
  if (!roe || roe.mode === "npcs") return "engage hostile NPCs";
  if (roe.mode === "avoid") return "avoid every fight";
  return `engage hostile NPCs smaller than a ${hullSizeLabel(roe.belowHullSize)}`;
}

// target: { player?, hostile, hullSize }. { allowed, reason }.
function roeAllows(roe, target = {}) {
  const rules = roe || DEFAULT_ROE;
  if (target.player) return { allowed: false, reason: "a capsuleer" };
  if (!target.hostile) return { allowed: false, reason: "not hostile" };
  if (rules.mode === "avoid") return { allowed: false, reason: "the rules say avoid" };
  if (rules.mode === "below") {
    const rank = Object.hasOwn(HULL_SIZE_RANK, target.hullSize) ? HULL_SIZE_RANK[target.hullSize] : null;
    if (rank === null) return { allowed: false, reason: "size unknown" };
    if (rank >= HULL_SIZE_RANK[rules.belowHullSize]) {
      return { allowed: false, reason: `a ${hullSizeLabel(target.hullSize)} is too big` };
    }
  }
  return { allowed: true, reason: null };
}

// ---- routes ----

// The route through the waypoints, each leg the shortest gate path:
// [w0, ..., w1, ..., wn] with no system repeated back to back. Null when a
// leg has no path or the route is too long.
function planRoute({ waypoints, shortestPath, maxSystems = MAX_ROUTE_SYSTEMS }) {
  const points = (Array.isArray(waypoints) ? waypoints : []).map((id) => toPositiveInt(id, 0)).filter(Boolean);
  if (points.length === 0) return null;
  const route = [points[0]];
  for (let index = 1; index < points.length; index += 1) {
    const from = route[route.length - 1];
    if (points[index] === from) continue;
    const leg = shortestPath(from, points[index]) || [];
    if (leg.length < 2 || toPositiveInt(leg[0], 0) !== from) return null;
    for (const systemID of leg.slice(1)) route.push(toPositiveInt(systemID, 0));
    if (route.length > maxSystems) return null;
  }
  return route;
}

// A roam of `length` systems out from start: each step takes the lowest-ID
// neighbour not yet on the route, so the same start gives the same roam.
function autoRoute({ start, length, neighbours }) {
  const route = [toPositiveInt(start, 0)];
  const wanted = clamp(Math.trunc(Number(length) || 0), 1, MAX_ROUTE_SYSTEMS);
  while (route.length < wanted) {
    const here = route[route.length - 1];
    const next = (neighbours(here) || [])
      .map((id) => toPositiveInt(id, 0))
      .filter((id) => id && !route.includes(id))
      .sort((left, right) => left - right)[0];
    if (!next) break;
    route.push(next);
  }
  return route;
}

// ---- virtual combat ----

// What one attendee brings: its hourly pace and loss risk at the site's band.
// attendee: { fleetRole, hullSize (frigate..battleship), progress }.
function attendeeRates(attendee, band) {
  const hullClass = attendee.hullClass || attendee.hullSize;
  const found = rates({ activity: "ratting", hullClass, band, progress: attendee.progress, riskMultiplier: 1 });
  if (!found) return { iskPerHour: 0, riskPerHour: 0 };
  return {
    iskPerHour: found.iskPerHour / MEMBER_EFFICIENCY * OP_EFFICIENCY,
    riskPerHour: found.riskPerHour,
  };
}

function logiFactor(attendees) {
  const logi = attendees.filter((attendee) => attendee.fleetRole === "logi").length;
  return 1 - Math.min(MAX_LOGI_RISK_CUT, LOGI_RISK_CUT * logi);
}

// one difficulty factor for a site's value and its danger.
// clamp(difficulty / 3, 0.5, 3); 1 where the site has no difficulty.
function siteDifficultyScale(difficulty) {
  return toPositiveInt(difficulty, 0) > 0 ? clamp(difficulty / SITE_DIFFICULTY_PIVOT, 0.5, 3) : 1;
}

// The bounties a site holds when a fleet op is drafted on it.
function siteValue({ kind, security, difficulty }) {
  if (kind === "hold") return null;
  const band = securityBand(security);
  const scale = siteDifficultyScale(difficulty);
  return roundIsk(SITE_VALUE[band] * scale * (kind === "hostile_site" ? HOSTILE_SITE_VALUE_FACTOR : 1));
}

function damageDealers(attendees) {
  return attendees.filter((attendee) => attendee.fleetRole === "dps" || attendee.fleetRole === "tackle");
}

// ---- squad against site ----

// One encounter note ("6 x Frigate Pithi", "1-2 x Cruiser ...", "1 x Sentry
// ...") as { count, size }, the top of a range; null for a note it cannot
// read (a structure, a capital: they do not count).
function readWaveNote(note) {
  const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*x\s+(.*)$/i.exec(String(note || ""));
  if (!match) return null;
  const count = Number(match[2] || match[1]) || 0;
  const rest = match[3].toLowerCase();
  let size = null;
  if (/battlecruiser/.test(rest)) size = "battlecruiser";
  else if (/battleship/.test(rest)) size = "battleship";
  else if (/destroyer/.test(rest)) size = "destroyer";
  else if (/cruiser/.test(rest)) size = "cruiser";
  else if (/frigate/.test(rest)) size = "frigate";
  else if (/sentry/.test(rest)) size = "sentry";
  return count > 0 && size ? { count, size } : null;
}

// One spawn entry of an encounter (the hulls the runtime materializes) as
// { count, size }, or null for one that does not fight: no hull class, not
// an NPC. A sentry gun is a "sentry_gun" role with no hull class.
function readSpawnEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.entityKind && String(entry.entityKind).toLowerCase() !== "npc") return null;
  const role = String(entry.role || "").toLowerCase();
  const hullClass = String(entry.hullClass || "").toLowerCase();
  const size = /sentry/.test(role) || hullClass === "sentry" ? "sentry"
    : (Object.hasOwn(SITE_HULL_WEIGHT, hullClass) ? hullClass : null);
  if (!size) return null;
  return { count: toPositiveInt(entry.amount, 1), size };
}

// Rates the template's waves with one reader: { strength, hulls } or null.
function rateWaves(waves, readWave) {
  let strength = 0;
  let hulls = 0;
  for (const wave of waves) {
    let waveStrength = 0;
    for (const read of readWave(wave)) {
      waveStrength += read.count * SITE_HULL_WEIGHT[read.size];
      hulls += read.count;
    }
    strength = Math.max(strength, waveStrength);
  }
  return strength > 0 ? { strength: Math.round(strength * 10) / 10, hulls } : null;
}

// What a dungeon template says of its fight: { strength (its strongest
// wave), hulls (every hull in every wave), source }, or null.
// The content packs the server loads list each wave's hulls as spawn entries
// (encounters[].spawnEntries[]: hullClass, role, amount), one entry per hull,
// and their notes are generic text; older templates list them only in notes
// ("6 x Frigate Pithi ..."). Spawn entries first, notes second.
function siteRatingFromTemplate(template) {
  const hints = template && template.populationHints;
  // The waves the runtime spawns (resolveEncounterPlans): the encounter list,
  // else the single encounter; one marked unsupported never spawns.
  const listed = hints && Array.isArray(hints.encounters) ? hints.encounters.filter(Boolean) : [];
  const single = hints && hints.encounter && typeof hints.encounter === "object" ? [hints.encounter] : [];
  const waves = (listed.length > 0 ? listed : single).filter((wave) => wave.supported !== false);
  const fromEntries = rateWaves(waves, (wave) => (Array.isArray(wave.spawnEntries) ? wave.spawnEntries : [])
    .map(readSpawnEntry).filter(Boolean));
  if (fromEntries) return { ...fromEntries, source: "spawnEntries" };
  const fromNotes = rateWaves(waves, (wave) => (Array.isArray(wave.notes) ? wave.notes : [])
    .map(readWaveNote).filter(Boolean));
  return fromNotes ? { ...fromNotes, source: "notes" } : null;
}

// A target's strength: its template's rating, else from its difficulty;
// null when it has neither (not rated) or is a hold.
function siteStrength(target = {}) {
  if (!target || target.kind === "hold") return null;
  const rated = Number(target.strength);
  if (Number.isFinite(rated) && rated > 0) return rated;
  const difficulty = toPositiveInt(target.difficulty, 0);
  return difficulty > 0 ? Math.max(1, SITE_STRENGTH_BASE + SITE_STRENGTH_PER_DIFFICULTY * difficulty) : null;
}

// A squad's strength: each damage dealer's hull weight times its skill (the
// pace factor idle ratting uses, 0.8 to 1.2), raised by its logi the way logi
// cuts the loss risk (20% each, at most 60%).
// attendees: [{ fleetRole, hullClass|hullSize, progress }].
function squadStrength(attendees = []) {
  const list = Array.isArray(attendees) ? attendees : [];
  let strength = 0;
  for (const attendee of damageDealers(list)) {
    const size = attendee.hullClass || attendee.hullSize;
    const weight = Object.hasOwn(SIZE_DANGER, size) ? SIZE_DANGER[size] : 0;
    strength += weight * skillFactors(attendee.progress).income;
  }
  return Math.round(strength * (2 - logiFactor(list)) * 100) / 100;
}

// The squad against the target: { rated, squad, site, ratio, enough }.
// An unrated target (a hold, a site with no difficulty or notes) is always
// enough, as before.
function strengthCheck({ attendees, target } = {}) {
  const site = siteStrength(target);
  const squad = squadStrength(attendees);
  if (site === null) return { rated: false, squad, site: null, ratio: null, enough: true };
  // compared unrounded: a rounded 0.80 would pass a squad under the bar.
  // Strictly over it, as the off-grid pace is nothing at the bar itself.
  const exact = squad / site;
  return { rated: true, squad, site, ratio: Math.round(exact * 100) / 100, enough: exact > MIN_STRENGTH_RATIO };
}

// The share of the full off-grid pace a squad fights at: 0 below
// MIN_STRENGTH_RATIO, 1 from FULL_STRENGTH_RATIO; 1 when not rated.
function strengthPaceFactor(ratio) {
  if (ratio === null || ratio === undefined || !Number.isFinite(Number(ratio))) return 1;
  return clamp((Number(ratio) - MIN_STRENGTH_RATIO) / (FULL_STRENGTH_RATIO - MIN_STRENGTH_RATIO), 0, 1);
}

// The author's explicit/fallback hull count, shared with the target owner.
// This is a rating, not evidence of progress on an existing dungeon instance.
function siteHullCount(target = {}) {
  const strength = siteStrength(target);
  return toPositiveInt(target.hulls, 0) ||
    (strength !== null ? Math.max(1, Math.round(strength * FALLBACK_HULLS_PER_STRENGTH)) : 0);
}

// One chunk of a fleet op fought off grid. request: { kind, security,
// remainingValue (null for hold), attendees: [{ characterID, fleetRole,
// hullClass, progress }], hours, random, riskMultiplier, strength?,
// siteHulls?, siteValue? }. Losses are rolled per attendee in characterID
// order; the bounty is the fleet's pace, capped by what the site has left.
// The pace is scaled by the squad against the site (strengthCheck): a squad
// that could not take the site on grid earns nothing off grid either. With the site's hull count and full value
// known, kills are that share of its hulls, so a clear kills about what the
// site holds.
function rollFleetChunk(request = {}) {
  const band = securityBand(request.security);
  const random = typeof request.random === "function" ? request.random : Math.random;
  const hours = Math.max(0, Number(request.hours) || 0);
  const attendees = [...(request.attendees || [])].sort((left, right) => left.characterID - right.characterID);
  const kind = request.kind || "rat_site";
  const strength = strengthCheck({
    attendees,
    target: { kind, difficulty: request.difficulty, strength: request.strength },
  });
  // a site's difficulty scales its danger as it scales its
  // value; a hold has none.
  const danger = kind === "hold" ? 1 : siteDifficultyScale(request.difficulty);
  const riskBase = (SITE_RISK[kind] || 1) * danger * logiFactor(attendees) * Math.max(0, Number(request.riskMultiplier ?? 1) || 0);
  // the squad is at or under the bar: it earns nothing here, ever, and does
  // not fight, so it loses nothing either (the op sends it home).
  const stalled = strength.rated && !strength.enough;
  const losses = [];
  for (const attendee of stalled ? [] : attendees) {
    const { riskPerHour } = attendeeRates(attendee, band);
    const chance = 1 - Math.pow(1 - clamp(riskPerHour * riskBase, 0, 1), hours);
    if (random() < chance) losses.push(attendee.characterID);
  }
  const lostIDs = new Set(losses);
  let pace = 0;
  for (const attendee of damageDealers(attendees)) {
    // A hull lost in the chunk fought half of it.
    pace += attendeeRates(attendee, band).iskPerHour * (lostIDs.has(attendee.characterID) ? 0.5 : 1);
  }
  const variance = 0.8 + 0.4 * random();
  const paceFactor = strengthPaceFactor(strength.rated ? strength.squad / strength.site : null);
  let earned = pace * hours * variance * (kind === "hold" ? HOLD_INCOME_SHARE : 1) * paceFactor;
  const remaining = request.remainingValue === null || request.remainingValue === undefined
    ? null
    : Math.max(0, Number(request.remainingValue) || 0);
  if (remaining !== null) earned = Math.min(earned, remaining);
  earned = roundIsk(earned);
  const bounty = roundIsk(earned * (1 - LOOT_SHARE));
  const loot = roundIsk(earned - bounty);
  // The site's hulls, or for a site rated only by difficulty an estimate
  // from its strength, so its kills are capped too.
  const siteHulls = siteHullCount({ kind, difficulty: request.difficulty, strength: request.strength, hulls: request.siteHulls });
  const siteValueIsk = Math.max(0, Number(request.siteValue) || 0);
  let kills = 0;
  if (earned > 0 && siteHulls > 0 && siteValueIsk > 0 && remaining !== null) {
    // The hulls of the site's value fought down so far, rounded on the
    // running total, so the chunks of a clear add up to the site's hulls.
    const hullsDown = (left) => Math.round(siteHulls * clamp(1 - left / siteValueIsk, 0, 1));
    kills = Math.max(0, hullsDown(remaining - earned) - hullsDown(remaining));
  } else if (earned > 0) {
    kills = Math.max(1, Math.round(bounty / AVERAGE_RAT_BOUNTY[band]));
  }
  // Only the canonical dungeon target owner supplies this remaining count.
  // Actual on-grid kills/bounties never pass through this virtual-only cap.
  const leftHulls = request.remainingSiteHulls;
  if (Number.isSafeInteger(leftHulls) && leftHulls >= 0 && leftHulls <= siteHulls && remaining !== null) {
    kills = Math.min(kills, leftHulls);
    if (earned > 0 && remaining - earned <= 0.5) kills = leftHulls;
  }
  return {
    band,
    bounty,
    loot,
    earned,
    kills,
    strength,
    stalled,
    losses,
    remainingValue: remaining === null ? null : roundIsk(remaining - earned),
    cleared: remaining !== null && remaining - earned <= 0.5,
  };
}

function weightedPick(weights, roll) {
  const entries = Object.entries(weights);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let cursor = roll * total;
  for (const [key, weight] of entries) {
    cursor -= weight;
    if (cursor < 0) return key;
  }
  return entries[entries.length - 1][0];
}

// A roam's stop in one system, off grid. request: { security, roe,
// attendees, random, riskMultiplier }. The rolls are drawn in a fixed order
// whatever the rules say, so changing the rules never changes what was met.
function rollRoamStop(request = {}) {
  const band = securityBand(request.security);
  const random = typeof request.random === "function" ? request.random : Math.random;
  const attendees = [...(request.attendees || [])].sort((left, right) => left.characterID - right.characterID);
  const foundRoll = random();
  const sizeRoll = random();
  const countRoll = random();
  const varianceRoll = random();
  if (foundRoll >= ENCOUNTER_CHANCE[band]) {
    return { band, met: null, engaged: false, reason: "nothing hostile", bounty: 0, loot: 0, kills: 0, losses: [] };
  }
  const hullSize = weightedPick(ENCOUNTER_SIZE_WEIGHTS, sizeRoll);
  const count = 1 + Math.floor(countRoll * MAX_ENCOUNTER_COUNT);
  const met = { hullSize, count };
  const allowed = roeAllows(request.roe, { hostile: true, hullSize });
  if (!allowed.allowed || damageDealers(attendees).length === 0) {
    return {
      band,
      met,
      engaged: false,
      reason: allowed.allowed ? "no guns in the fleet" : allowed.reason,
      bounty: 0,
      loot: 0,
      kills: 0,
      losses: [],
    };
  }
  const danger = SIZE_DANGER[hullSize] * count / Math.max(1, Math.sqrt(attendees.length));
  const chance = clamp(ENCOUNTER_LOSS_CHANCE[band] * danger * logiFactor(attendees) *
    Math.max(0, Number(request.riskMultiplier ?? 1) || 0), 0, 1);
  const losses = [];
  for (const attendee of attendees) {
    if (random() < chance) losses.push(attendee.characterID);
  }
  const earned = roundIsk(AVERAGE_RAT_BOUNTY[band] * SIZE_BOUNTY_FACTOR[hullSize] * count * (0.8 + 0.4 * varianceRoll));
  const bounty = roundIsk(earned * (1 - LOOT_SHARE));
  return { band, met, engaged: true, reason: null, bounty, loot: roundIsk(earned - bounty), kills: count, losses };
}

module.exports = {
  DEFAULT_ROE,
  ENCOUNTER_CHANCE,
  HULL_SIZES,
  HULL_SIZE_RANK,
  LOOT_SHARE,
  FULL_STRENGTH_RATIO,
  MAX_ROUTE_SYSTEMS,
  MIN_STRENGTH_RATIO,
  OP_EFFICIENCY,
  ROE_MODES,
  attendeeRates,
  autoRoute,
  describeRoe,
  hullSizeOfGroupName,
  normalizeRoe,
  planRoute,
  roeAllows,
  rollFleetChunk,
  rollRoamStop,
  siteDifficultyScale,
  siteHullCount,
  siteRatingFromTemplate,
  siteStrength,
  siteValue,
  squadStrength,
  strengthCheck,
  strengthPaceFactor,
};
