"use strict";

// Occupations and the names that define their ladders (spec: "Ladders from
// saved skill plans and fits", agreed 2026-11-09).
//
// The CEO defines every ladder in game, with no ladder written in code:
//   skill plan  "[Auto Corp] All <N>"            every member, step N
//   skill plan  "[Auto Corp] <Occupation> <N>"   that occupation, step N
//   fit         "[Auto Corp] <Occupation> <N>"   the ship and modules of step N
// N counts from 1. Text after the number is a label for the CEO and is ignored
// ("[Auto Corp] Miner 3 Covetor"). Case and extra spaces are ignored. The fit's
// own ship is the step's hull, so a corp flies whichever race its fits are.
//
// What stays in code is this list: which occupations exist, what work each
// one does, and which main occupation picks up each sub occupation.

const AUTO_CORP_PREFIX = "[Auto Corp]";
const ALL_WORD = "All";

// Main occupations, by the career key members are stored with. role,
// fleetRole: the doctrine role a step's fit is authored for (luFleetCore's
// doctrine authoring); logistics and explorer are not doctrine roles, so the
// nearest ones stand in, as before. variants: a step may have several fits
// (ice and gas mining, 2026-11-12): a step with one fit is one rung as
// always ("miner_2"); a step with several gives one rung per fit
// ("miner_2_f123"), and the member owns a ship of each, as a Hauler pilot does.
const OCCUPATIONS = Object.freeze({
  miner: Object.freeze({ word: "Miner", title: "Miner", role: "miner", variants: true }),
  combat: Object.freeze({ word: "Combat", title: "Combat Pilot", role: "combat" }),
  logistics: Object.freeze({ word: "Fleet Logistics", title: "Logistics Pilot", role: "escort", fleetRole: "logi" }),
  explorer: Object.freeze({ word: "Explorer", title: "Explorer", role: "salvager" }),
  industrialist: Object.freeze({ word: "Industrial", title: "Industrialist", role: "hauler" }),
});

// Sub occupations, picked up by a main occupation's pilots (decided
// 2026-11-09: each industrial pilot is given one sub; every Fleet Logistics
// pilot also climbs Salvager). secondShip: the sub flies its own ship beside
// the pilot's main one (every pilot of the main climbs it). pickOne: each
// pilot of the main is given one of these subs, the one fewest of the corp's
// pilots have, trains its plans after the main's at each step, and does its
// work first (2026-11-09 20:26Z: then any of the main's work when
// none of its own is waiting). variants: a step may have several fits, and
// each fit is a rung of its own. ownShips: the sub's pilots fly that sub's
// ships instead of the main occupation's ship (phase 3 reads this).
// logisticsRole (item 87 A2, coord final decision 87-B): Mining Logistics and
// Combat Logistics are second-ship subs - every pilot of the career climbs the
// sub ladder beside its own hull - and the Centers role chip + minimum decide
// how many of them work logistics duty at a center (lib/centers/placement).
const SUB_OCCUPATIONS = Object.freeze({
  salvage: Object.freeze({ word: "Salvager", of: "logistics", title: "Salvager", role: "salvager", secondShip: true }),
  miningCommand: Object.freeze({ word: "Mining Logistics", of: "miner", title: "Mining Logistics", role: "miner", secondShip: true, logisticsRole: "miningLogistics" }),
  combatCommand: Object.freeze({ word: "Combat Supply Hauler", of: "combat", title: "Combat Supply Hauler", role: "combat", secondShip: true, logisticsRole: "combatLogistics" }),
  // Pt2 E: Fleet Op Tackle and Scout are secondary combat careers. Every Combat pilot climbs these ladders beside its
  // own hull (secondShip); fleetRole is the op role the sub's ship flies (playerCorpOps eligibility).
  tackle: Object.freeze({ word: "Tackle", of: "combat", title: "Tackle", role: "combat", secondShip: true, fleetRole: "tackle" }),
  scout: Object.freeze({ word: "Scout", of: "combat", title: "Scout", role: "combat", secondShip: true, fleetRole: "scout" }),
  hauler: Object.freeze({ word: "Hauler", of: "industrialist", title: "Hauler", role: "hauler", pickOne: true, variants: true, ownShips: true }),
  trader: Object.freeze({ word: "Trader", of: "industrialist", title: "Trader", role: "hauler", pickOne: true }),
  scientist: Object.freeze({ word: "Scientist", of: "industrialist", title: "Scientist", role: "hauler", pickOne: true }),
});

// The PI track (planetary industry, plan 2026-11-12): a word in plan and fit
// names ("[Auto Corp] PI 2") but not an occupation. It has no ladder of its
// own: its plans are trained last at each step, after All, the occupation,
// its sub and its branches, by every career, and a member whose skills meet
// "[Auto Corp] PI 1" is a PI pilot (corpLadders.isPiPilot). Its fit is the PI
// ship, a second ship beside the pilot's own (secondShip), as for every career.
const PI_TRACK = Object.freeze({ key: "pi", word: "PI", title: "Planetary Industry", secondShip: true, track: true });

// Careers that no longer exist, and the career their members move to.
const MERGED_CAREERS = Object.freeze({ hauler: "industrialist" });

const CAREER_TITLES = Object.freeze(Object.fromEntries(
  Object.entries(OCCUPATIONS).map(([key, entry]) => [key, entry.title]),
));

// The Magic 14 (https://wiki.eveuniversity.org/The_Magic_14): every member who
// flies a ship trains them. The CEO puts them in the All plans.
const MAGIC_14 = Object.freeze([
  "CPU Management",
  "Power Grid Management",
  "Capacitor Management",
  "Capacitor Systems Operation",
  "Mechanics",
  "Hull Upgrades",
  "Shield Management",
  "Shield Operation",
  "Long Range Targeting",
  "Signature Analysis",
  "Navigation",
  "Evasive Maneuvering",
  "Warp Drive Operation",
  "Spaceship Command",
]);

// Words a sub was called before it was renamed; parseStepName still accepts them.
const LEGACY_WORDS = Object.freeze({ "Combat Logistics": "combatCommand" });

function wordKey(text) {
  return String(text || "").trim().replace(/\s+/g, " ").toLowerCase();
}

// word (lower case) -> { key, sub }
const BY_WORD = new Map([
  [wordKey(ALL_WORD), { key: "all", sub: false }],
  ...Object.entries(OCCUPATIONS).map(([key, entry]) => [wordKey(entry.word), { key, sub: false }]),
  ...Object.entries(SUB_OCCUPATIONS).map(([key, entry]) => [wordKey(entry.word), { key, sub: true }]),
  [wordKey(PI_TRACK.word), { key: PI_TRACK.key, sub: false, track: true }],
  // Old words still read: saved "[Auto Corp] Combat Logistics N" plans and fits (renamed 15 Dec 2026).
  ...Object.entries(LEGACY_WORDS).map(([old, key]) => [wordKey(old), { key, sub: true }]),
]);

const NAME_PATTERN = /^\[auto corp\]\s+(.+?)\s+(\d+)(?:\s+(.*))?$/i;

// A plan or fit name read as a ladder step: { key, sub, word, step, label }
// for a known occupation ("all" for the All plans), { unknown: true, word,
// step, label } for an "[Auto Corp] <word> <N>" name with a word no
// occupation has, or null for any other name.
function parseStepName(name) {
  const text = String(name || "").trim().replace(/\s+/g, " ");
  const match = NAME_PATTERN.exec(text);
  if (!match) return null;
  const word = match[1].trim();
  const step = Number(match[2]);
  if (!Number.isSafeInteger(step) || step < 1) return null;
  const label = match[3] ? match[3].trim() : "";
  const found = BY_WORD.get(wordKey(word));
  if (!found) return { unknown: true, word, step, label };
  return { key: found.key, sub: found.sub, ...(found.track ? { track: true } : {}), word, step, label };
}

function isAutoCorpName(name) {
  return wordKey(name).startsWith(AUTO_CORP_PREFIX.toLowerCase());
}

function occupationOf(key) {
  return OCCUPATIONS[key] || SUB_OCCUPATIONS[key] || (key === PI_TRACK.key ? PI_TRACK : null);
}

// The name a step's plan or fit carries: "[Auto Corp] Miner 2".
function stepName(key, step) {
  const word = key === "all" ? ALL_WORD : (occupationOf(key) || {}).word || key;
  return `${AUTO_CORP_PREFIX} ${word} ${step}`;
}

function subsOf(career) {
  return Object.entries(SUB_OCCUPATIONS).filter(([, entry]) => entry.of === career).map(([key]) => key);
}

// The subs a career's pilots are each given one of (pickOne), in list order.
function pickOneSubsOf(career) {
  return Object.entries(SUB_OCCUPATIONS).filter(([, entry]) => entry.of === career && entry.pickOne).map(([key]) => key);
}

// The sub a pilot of a career is given: its current one if still valid,
// else the one fewest pilots have (counts: { subKey: n }), first listed on a
// tie. Null for a career with no pickOne subs.
function pickSubOccupation(career, current, counts = {}) {
  const options = pickOneSubsOf(career);
  if (options.length === 0) return null;
  if (options.includes(current)) return current;
  let best = options[0];
  for (const key of options) {
    if ((counts[key] || 0) < (counts[best] || 0)) best = key;
  }
  return best;
}

function normalizeCareer(value) {
  const role = wordKey(value);
  return MERGED_CAREERS[role] || role;
}

// Main occupations (Miner) and subs (Hauler) alike.
function hasVariants(key) { return Boolean((occupationOf(key) || {}).variants); }

function ownsShips(key) { return Boolean(SUB_OCCUPATIONS[key] && SUB_OCCUPATIONS[key].ownShips); }

// The member's own-ships sub (Hauler for a Hauler pilot), or null.
function ownShipsSubOf(careerRole, subOccupation) {
  const sub = SUB_OCCUPATIONS[subOccupation];
  return sub && sub.ownShips && sub.of === normalizeCareer(careerRole) ? subOccupation : null;
}

// The doctrine role (doctrineAuthoring's FLEET_ROLE_VALUES) a step's fit is authored with, or null.
// An op slot role such as "scout" is not a doctrine role: the shared NPC validator refuses it, so the
// Scout step's fit is authored without one (the op role stays on the sub, see branchOfFleetRole).
const DOCTRINE_FLEET_ROLES = Object.freeze(["brawler", "sniper", "logi", "tackle"]);
function doctrineFleetRoleOf(occupation) {
  const role = occupation && occupation.fleetRole;
  return role && DOCTRINE_FLEET_ROLES.includes(role) ? role : null;
}

// The second-ship sub whose ship flies a fleet role on an op ("tackle" -> "tackle"), or null.
function branchOfFleetRole(fleetRole) {
  const found = Object.entries(SUB_OCCUPATIONS).find(([, sub]) => sub.fleetRole && sub.fleetRole === fleetRole);
  return found ? found[0] : null;
}

// The Centers role a member works under when its sub is a logistics one
// ("miningLogistics" / "combatLogistics"), or null for any other member.
function logisticsRoleOf(careerRole, subOccupation) {
  const sub = SUB_OCCUPATIONS[subOccupation];
  if (!sub || !sub.logisticsRole) return null;
  return sub.of === normalizeCareer(careerRole) ? sub.logisticsRole : null;
}

module.exports = {
  ALL_WORD,
  AUTO_CORP_PREFIX,
  branchOfFleetRole,
  DOCTRINE_FLEET_ROLES,
  doctrineFleetRoleOf,
  CAREER_TITLES,
  MAGIC_14,
  MERGED_CAREERS,
  OCCUPATIONS,
  PI_TRACK,
  SUB_OCCUPATIONS,
  hasVariants,
  isAutoCorpName,
  logisticsRoleOf,
  normalizeCareer,
  occupationOf,
  ownShipsSubOf,
  ownsShips,
  parseStepName,
  pickOneSubsOf,
  pickSubOccupation,
  stepName,
  subsOf,
};
