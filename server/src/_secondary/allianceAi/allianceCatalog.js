"use strict";

// The two POC alliances, and everything static about them.
//
// This is the whole tuning surface. Nothing below reads config, because a POC
// that has to be configured before it demonstrates anything demonstrates
// nothing -- the numbers here are the ones the fight is balanced around, and
// changing them is an edit to this file rather than a JSON hunt.
//
// Systems were chosen off real world data rather than picked from memory:
// adjacent, lowsec, and belt-rich enough to hold three mining fleets apart
// from each other. `node tools/allianceAi/pick-systems.js` reproduces the
// search.

// Otosela and Uemon are one jump apart in The Forge, sec 0.24 and 0.20, with
// 12 and 13 asteroid belts respectively.
const OTOSELA_SYSTEM_ID = 30000196;
const UEMON_SYSTEM_ID = 30000197;

// Fleet roles. A role says what a fleet is for; it decides which hulls it
// gets, where it goes, and what it does when shot at.
const ROLE = Object.freeze({
  MINING: "mining",
  DEFENCE: "defence",
  RAID: "raid",
});

const ROLES = Object.freeze([ROLE.MINING, ROLE.DEFENCE, ROLE.RAID]);

// How many of each role an alliance keeps standing. The brain spawns up to
// these numbers and replenishes a destroyed fleet after its cooldown.
const FLEET_CAPS = Object.freeze({
  [ROLE.MINING]: 3,
  [ROLE.DEFENCE]: 1,
  [ROLE.RAID]: 1,
});

// Replacement cooldowns, per role, from the moment a fleet is lost.
const REPLACEMENT_COOLDOWN_MS = Object.freeze({
  [ROLE.MINING]: 60_000,
  [ROLE.DEFENCE]: 90_000,
  [ROLE.RAID]: 120_000,
});

// Ten hulls a side. A raid flies to the enemy fortizar and the defence wing
// stands up to meet it there, so these two numbers are one fight rather than a
// hunter and its prey, and equal numbers are what make it read as a fleet
// engagement to somebody watching from the grid.
//
// Defence still beats raid, and is meant to beat it without erasing it -- a
// rout shows less about fleet-vs-fleet combat than a fight does. The balance
// lever moved into the hulls when the counts were equalised:
//
//   raid     10 battleships  ~700-720k declared strength each  =>  ~7.1M
//   defence  10 battleships   950k declared strength each      =>  ~9.5M
//
// Strength is a proxy for combat power, not a measure of it, so treat the ratio
// as a starting point and tune it against an observed fight. The two alliances
// are matched to each other on purpose: both defence hulls are exactly 950k,
// both raid hulls within 5%, so neither side can grind the other down on
// statistics alone.
//
// Twenty battleships on one grid is also the largest thing this POC asks the
// space tick to carry. docs/FLEET-SCALE.md is the research on where that stops
// being free.
const RAID_FLEET_SIZE = 10;
const DEFENCE_FLEET_SIZE = 10;
const MINING_FLEET_MINERS = 3;
const MINING_FLEET_HAULERS = 1;

// Living Universe's own lowsec mining wing. Real mining hulls that really run
// lasers on real asteroids.
const MINING_PROFILE_QUERY = "npc_mining_ops_lowsec";

const ALLIANCES = Object.freeze([
  Object.freeze({
    key: "kaalakiota_compact",
    allianceName: "Otosela Compact",
    allianceTicker: "OTSC",
    corporationName: "Otosela Compact Holdings",
    corporationTicker: "OTSH",
    homeSystemID: OTOSELA_SYSTEM_ID,
    homeSystemName: "Otosela",
    fortizarName: "Otosela Compact - Anvil",
    // Caldari hulls, so the two sides read apart at a glance on grid.
    raidProfileID: "alliance_war_raid_rokh",
    defenceProfileID: "alliance_war_defence_raven",
    // The FC fleet test duel: a max-tank commander on the raid hull, so the
    // whole fleet is one ship type. Line ships fly the raid fit with the
    // afterburner swapped for a 500MN microwarpdrive -- forming up on a moving
    // commander and holding station on it is the whole doctrine, and a
    // battleship on an afterburner cannot do either.
    fcProfileID: "alliance_war_fc_rokh",
    fcLineProfileID: "alliance_war_fc_line_rokh",
    miningProfileQuery: MINING_PROFILE_QUERY,
  }),
  Object.freeze({
    key: "uemon_directorate",
    allianceName: "Uemon Directorate",
    allianceTicker: "UEMD",
    corporationName: "Uemon Directorate Industries",
    corporationTicker: "UEMI",
    homeSystemID: UEMON_SYSTEM_ID,
    homeSystemName: "Uemon",
    fortizarName: "Uemon Directorate - Bastion",
    // Gallente hulls, matched to the Caldari ones on declared strength.
    raidProfileID: "alliance_war_raid_hyperion",
    defenceProfileID: "alliance_war_defence_megathron",
    fcProfileID: "alliance_war_fc_hyperion",
    fcLineProfileID: "alliance_war_fc_line_hyperion",
    miningProfileQuery: MINING_PROFILE_QUERY,
  }),
]);

// LU-Monitor's fleet-battle class picker. Battleships are the war's own
// doctrine -- raid and defence hulls per role, and the FC fleet's authored
// pair. Every other class is one line hull and one tank-only FC hull per
// alliance, authored in allianceWarDoctrineCatalog.js for the staged fights
// and never flown by the brain.
const SHIP_CLASS = Object.freeze({
  FRIGATE: "frigate",
  CRUISER: "cruiser",
  BATTLECRUISER: "battlecruiser",
  BATTLESHIP: "battleship",
  DREADNOUGHT: "dreadnought",
});

const SHIP_CLASSES = Object.freeze([
  SHIP_CLASS.FRIGATE,
  SHIP_CLASS.CRUISER,
  SHIP_CLASS.BATTLECRUISER,
  SHIP_CLASS.BATTLESHIP,
  SHIP_CLASS.DREADNOUGHT,
]);

const CLASS_PROFILES = Object.freeze({
  kaalakiota_compact: Object.freeze({
    [SHIP_CLASS.FRIGATE]: Object.freeze({ line: "alliance_war_line_merlin", fc: "alliance_war_fc_merlin" }),
    [SHIP_CLASS.CRUISER]: Object.freeze({ line: "alliance_war_line_moa", fc: "alliance_war_fc_moa" }),
    [SHIP_CLASS.BATTLECRUISER]: Object.freeze({ line: "alliance_war_line_ferox", fc: "alliance_war_fc_ferox" }),
    [SHIP_CLASS.DREADNOUGHT]: Object.freeze({ line: "alliance_war_line_phoenix", fc: "alliance_war_fc_phoenix" }),
  }),
  uemon_directorate: Object.freeze({
    [SHIP_CLASS.FRIGATE]: Object.freeze({ line: "alliance_war_line_incursus", fc: "alliance_war_fc_incursus" }),
    [SHIP_CLASS.CRUISER]: Object.freeze({ line: "alliance_war_line_thorax", fc: "alliance_war_fc_thorax" }),
    [SHIP_CLASS.BATTLECRUISER]: Object.freeze({ line: "alliance_war_line_brutix", fc: "alliance_war_fc_brutix" }),
    [SHIP_CLASS.DREADNOUGHT]: Object.freeze({ line: "alliance_war_line_moros", fc: "alliance_war_fc_moros" }),
  }),
});

function normalizeShipClass(shipClass) {
  const normalized = String(shipClass || "").toLowerCase();
  return SHIP_CLASSES.includes(normalized) ? normalized : SHIP_CLASS.BATTLESHIP;
}

// Fortizar. `structureState` knows this type by name, but the ID is what the
// record carries and what the client renders.
const FORTIZAR_TYPE_ID = 35833;

// Where the home fortizar sits, relative to the system centre. Far enough out
// that it is not inside the star, close enough that a fleet warping home is a
// short trip.
const FORTIZAR_OFFSET_METERS = Object.freeze({
  x: 180_000_000_000,
  y: 0,
  z: 180_000_000_000,
});

// The brain's pulse. Slow on purpose: every decision it makes is measured in
// tens of seconds, and it runs whether or not anyone is watching.
const BRAIN_TICK_MS = 5_000;

// How long a raid fleet spends crossing the one jump between the two home
// systems. This is the virtual-transit number; see allianceTravel.js for why
// the trip is a timer rather than a route, and what replaces it.
const TRANSIT_MS = 45_000;

// How long a raid fleet stays on the enemy fortizar before going home, if it
// has not been killed and has run out of things to shoot.
const RAID_DURATION_MS = 240_000;

// How long a raid wing sits at its own fortizar between runs. Without a pause
// a surviving raid turns straight around, which reads as one endless raid
// rather than a war with a rhythm to it.
const RAID_STAGING_MS = 60_000;

// A defence fleet launches when an enemy raid reaches the home fortizar, or
// when an alliance ship is attacked at home, and stands down this long after
// the last shot at it.
const DEFENCE_STAND_DOWN_MS = 90_000;

// An alliance will not launch a second defence fleet for the same attack
// inside this window. Without it, one raid triggers a defence launch on every
// tick that the raid is still shooting.
const DEFENCE_TRIGGER_COOLDOWN_MS = 30_000;

// Ore is credited to the alliance when a mining fleet docks at its fortizar.
// A fleet hauls home once it has this much in the hold, or when its mining
// window expires, whichever comes first.
const MINING_HAUL_THRESHOLD_M3 = 8_000;
const MINING_CYCLE_MS = 180_000;

function getAllianceByKey(key) {
  const normalized = String(key || "");
  return ALLIANCES.find((entry) => entry.key === normalized) || null;
}

function getAllianceByHomeSystemID(systemID) {
  const normalized = Number(systemID) || 0;
  return ALLIANCES.find((entry) => entry.homeSystemID === normalized) || null;
}

// The POC is two alliances at war with each other, so "the enemy" is simply
// the other one. A third alliance would make this a relations table.
function getEnemyOf(key) {
  const normalized = String(key || "");
  return ALLIANCES.find((entry) => entry.key !== normalized) || null;
}

function getHomeSystemIDs() {
  return ALLIANCES.map((entry) => entry.homeSystemID);
}

function getCombatProfileID(alliance, role) {
  if (!alliance) return null;
  if (role === ROLE.DEFENCE) return alliance.defenceProfileID;
  if (role === ROLE.RAID) return alliance.raidProfileID;
  return null;
}

// The staged skirmish's hull for a role at a class. Battleships keep the
// war's own raid/defence split; every other class flies one line hull on
// both sides.
function getSkirmishProfileID(alliance, role, shipClass) {
  if (!alliance) return null;
  const normalized = normalizeShipClass(shipClass);
  if (normalized === SHIP_CLASS.BATTLESHIP) return getCombatProfileID(alliance, role);
  const entry = CLASS_PROFILES[alliance.key] && CLASS_PROFILES[alliance.key][normalized];
  return entry ? entry.line : null;
}

// The FC duel's commander and line hulls at a class.
function getFcProfileIDs(alliance, shipClass) {
  if (!alliance) return null;
  const normalized = normalizeShipClass(shipClass);
  if (normalized === SHIP_CLASS.BATTLESHIP) {
    return { fc: alliance.fcProfileID, line: alliance.fcLineProfileID };
  }
  const entry = CLASS_PROFILES[alliance.key] && CLASS_PROFILES[alliance.key][normalized];
  return entry ? { fc: entry.fc, line: entry.line } : null;
}

function getFleetSize(role) {
  if (role === ROLE.DEFENCE) return DEFENCE_FLEET_SIZE;
  if (role === ROLE.RAID) return RAID_FLEET_SIZE;
  return MINING_FLEET_MINERS + MINING_FLEET_HAULERS;
}

module.exports = {
  ALLIANCES,
  ROLE,
  ROLES,
  FLEET_CAPS,
  REPLACEMENT_COOLDOWN_MS,
  RAID_FLEET_SIZE,
  DEFENCE_FLEET_SIZE,
  MINING_FLEET_MINERS,
  MINING_FLEET_HAULERS,
  MINING_PROFILE_QUERY,
  FORTIZAR_TYPE_ID,
  FORTIZAR_OFFSET_METERS,
  BRAIN_TICK_MS,
  TRANSIT_MS,
  RAID_DURATION_MS,
  RAID_STAGING_MS,
  DEFENCE_STAND_DOWN_MS,
  DEFENCE_TRIGGER_COOLDOWN_MS,
  MINING_HAUL_THRESHOLD_M3,
  MINING_CYCLE_MS,
  getAllianceByKey,
  getAllianceByHomeSystemID,
  getEnemyOf,
  getHomeSystemIDs,
  getCombatProfileID,
  getFleetSize,
  SHIP_CLASS,
  SHIP_CLASSES,
  normalizeShipClass,
  getSkirmishProfileID,
  getFcProfileIDs,
};
