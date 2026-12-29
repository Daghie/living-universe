"use strict";

// What an NPC is, for its loot, read from the SDE type of its hull and from its
// profile: the hull type, the hull class its group names, the class its group
// gives (officer, overseer, deadspace, ungraded), its pirate faction and whether
// its name marks a faction spawn. One reading, shared by the loot grade rule
// (npcLootGrade.js), dog tags (npcTagLootSources.js), officer modules
// (npcOfficerModules.js) and the roller (npcLoot.js).
//
// A pirate faction is named by its key everywhere: guristas, angel, blood,
// sansha or serpentis.

const path = require("path");

const {
  TABLE,
  readStaticRows,
} = require(path.join(__dirname, "../../services/_shared/referenceData"));

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function lower(value) {
  return String(value || "").trim().toLowerCase();
}

// The value of the first [pattern, value] pair whose pattern matches text.
function firstMatch(text, patterns) {
  for (const [pattern, value] of patterns) {
    if (pattern.test(text)) {
      return value;
    }
  }
  return null;
}

// --- SDE item types ---------------------------------------------------------------

let cachedItemTypesByID = null;

function getItemTypesByID() {
  if (!(cachedItemTypesByID instanceof Map)) {
    cachedItemTypesByID = new Map(readStaticRows(TABLE.ITEM_TYPES)
      .filter((entry) => entry && toPositiveInt(entry.typeID, 0) > 0)
      .map((entry) => [toPositiveInt(entry.typeID, 0), entry]));
  }
  return cachedItemTypesByID;
}

function getItemType(typeID) {
  return getItemTypesByID().get(toPositiveInt(typeID, 0)) || null;
}

function listItemTypes() {
  return getItemTypesByID().values();
}

// --- Group names ----------------------------------------------------------------
//
// Every NPC ship group carries its hull word ("Asteroid Guristas Frigate",
// "Deadspace Serpentis BattleCruiser", "Mission Amarr Empire Carrier",
// "♦ Dreadnought"). The belt officers are the exception: "Asteroid <Pirate>
// Officer" holds the battleship-size officers, "... Officer Frigate" and
// "... Officer Cruiser" the smaller ones.

const OFFICER_GROUP_PATTERN = /^asteroid (.+) officer(?: (frigate|cruiser))?$/;
const COMMANDER_GROUP_PATTERN = /^asteroid .+ commander (?:frigate|destroyer|cruiser|battlecruiser|battleship)$/;
const BELT_GROUP_PATTERN = /^asteroid /;
const OVERSEER_GROUP_PATTERN = /^deadspace overseer/;
const DEADSPACE_GROUP_PATTERN = /^deadspace /;
const UNGRADED_GROUP_PATTERN = /\b(?:rogue drones?|sleepers?|triglavian|drifters?|abyssal)\b/;

// Checked in order: "battlecruiser" before "cruiser", capital words before all.
// A few groups name the hull in the plural ("Mission Generic Frigates").
const HULL_CLASS_PATTERNS = [
  [/\b(?:dreadnought|carrier|super ?carrier|titan|force auxiliary|capital)s?\b/, "capital"],
  [/\bbattle ?cruisers?\b/, "battlecruiser"],
  [/\bbattleships?\b/, "battleship"],
  [/\bcruisers?\b/, "cruiser"],
  [/\bdestroyers?\b/, "destroyer"],
  [/\bfrigates?\b/, "frigate"],
];

const SUBCAPITAL_HULL_CLASSES = new Set(["frigate", "destroyer", "cruiser", "battlecruiser", "battleship"]);

// frigate | destroyer | cruiser | battlecruiser | battleship | capital, or null
// for a group that names no ship size.
function hullClassFromGroupName(groupName) {
  const text = lower(groupName);
  if (!text) {
    return null;
  }
  const officer = OFFICER_GROUP_PATTERN.exec(text);
  if (officer) {
    return officer[2] || "battleship";
  }
  return firstMatch(text, HULL_CLASS_PATTERNS);
}

// --- Hull class and size band ---------------------------------------------------------
//
// Read from the hull word in the SDE group of the hull. Pass the hull's own typeID
// (the profile's shipTypeID), not the presentation type: a few NPCs show as a
// different type than the hull they fly.

const UNCLASSIFIED_HULL = Object.freeze({ hullClass: null, sizeBand: null });

const SIZE_BAND_BY_HULL_CLASS = Object.freeze({
  frigate: "small",
  destroyer: "small",
  cruiser: "medium",
  battlecruiser: "medium",
  battleship: "large",
  capital: "capital",
});

function classifyNpcHullGroupName(groupName) {
  const hullClass = hullClassFromGroupName(groupName);
  return hullClass
    ? Object.freeze({ hullClass, sizeBand: SIZE_BAND_BY_HULL_CLASS[hullClass] })
    : UNCLASSIFIED_HULL;
}

// typeID -> { hullClass, sizeBand }. hullClass is frigate | destroyer | cruiser |
// battlecruiser | battleship | capital; sizeBand is small | medium | large | capital.
// Both are null for a type that is not a ship hull or is unknown.
function classifyNpcHull(typeID) {
  const itemType = getItemType(typeID);
  return { ...classifyNpcHullGroupName(itemType && itemType.groupName) };
}

// The pirate named in an NPC group ("Asteroid Blood Raiders Frigate",
// "Asteroid Blood Raider Dreadnought", "Deadspace Sansha's Nation Cruiser").
// It marks a pirate group. Of the NPCs in such groups, only an officer with no
// factionID takes its faction from it (resolveNpcPirate).
const GROUP_PIRATE_PATTERNS = [
  [/\bangel cartel\b/, "angel"],
  [/\bblood raiders?\b/, "blood"],
  [/\bguristas\b/, "guristas"],
  [/\bsansha's nation\b/, "sansha"],
  [/\bserpentis\b/, "serpentis"],
];

function pirateNamedInGroup(groupName) {
  return firstMatch(lower(groupName), GROUP_PIRATE_PATTERNS);
}

// Every belt officer group, the rogue drones' "Asteroid Rogue Drone Officer"
// included (npcGroupClass reads that one as ungraded first).
function isOfficerGroup(groupName) {
  return OFFICER_GROUP_PATTERN.test(lower(groupName));
}

// The belt commanders: "Asteroid <Pirate> Commander <Hull>", rogue drones and
// Mordu's Legion included.
function isCommanderGroup(groupName) {
  return COMMANDER_GROUP_PATTERN.test(lower(groupName));
}

// The pirate capital spawns' groups: "Asteroid Blood Raider Dreadnought",
// "Asteroid Guristas Titan", "Asteroid Sansha's Nation Supercarrier", ... Not the
// rogue drones' carrier groups, which name no pirate.
function isPirateCapitalGroup(groupName) {
  const text = lower(groupName);
  return BELT_GROUP_PATTERN.test(text) && Boolean(pirateNamedInGroup(text)) &&
    hullClassFromGroupName(text) === "capital";
}

const NPC_GROUP_CLASS = Object.freeze({
  UNGRADED: "ungraded",
  OFFICER: "officer",
  OVERSEER: "overseer",
  DEADSPACE: "deadspace",
});

// The class an NPC group gives, or null for any other group:
//   ungraded   rogue drones, Sleepers, Triglavians, Drifters, abyssal NPCs
//   officer    "Asteroid <Pirate> Officer[ Frigate| Cruiser]"
//   overseer   "Deadspace Overseer ..." (DED and complex bosses)
//   deadspace  "Deadspace <Pirate> <Hull>"
function npcGroupClass(groupName) {
  const text = lower(groupName);
  if (UNGRADED_GROUP_PATTERN.test(text)) {
    return NPC_GROUP_CLASS.UNGRADED;
  }
  if (OFFICER_GROUP_PATTERN.test(text)) {
    return NPC_GROUP_CLASS.OFFICER;
  }
  if (OVERSEER_GROUP_PATTERN.test(text)) {
    return NPC_GROUP_CLASS.OVERSEER;
  }
  if (
    DEADSPACE_GROUP_PATTERN.test(text) &&
    pirateNamedInGroup(text) &&
    SUBCAPITAL_HULL_CLASSES.has(hullClassFromGroupName(text))
  ) {
    return NPC_GROUP_CLASS.DEADSPACE;
  }
  return null;
}

// --- Haulers and transports ----------------------------------------------------------
//
// NPCs whose wreck holds cargo rather than combat loot:
//   hauler     a belt pirate hauler, group "Asteroid <Pirate> Hauler"; not the
//              rogue drones' hauler group, which keeps its drone-material loot
//   transport  a group of civilian or mission haulers ("Convoy", "Mission Faction
//              Haulers", "Mission Faction Transports"), or a pirate, mission or
//              storyline NPC whose name calls it a transport, hauler, freighter
//              or courier ("Guristas Transport Ship", "Amarr Personnel Transport")
// Clone soldiers are neither, wherever their group puts them: they drop their
// security tag and belt loot. Orcas are neither: an Orca is an industrial
// command ship, a mining fleet's booster, though the SDE files the NPC Orcas
// ("Civilian Orca", the incursion Distress Beacon's among them, "Hostile Orca")
// under "Mission Faction Transports". Hulks are neither for the same reason: a
// Hulk is an exhumer, a mining fleet's miner, though the SDE files the NPC Hulks
// ("Civilian Hulk", "Hostile Hulk", "The Incredible Hulk") under "Mission
// Faction Haulers". The ♦ mining-fleet, ORE, faction warfare and
// Homefront haulers are in none of these groups and keep their own loot, and so
// do the Irregular (event) and AIR NPCs named as transports or haulers. The
// evidence and the mineral scale are in doc/PARITY_NPC_RAT_LOOT_TABLE_PLAN.md
// (Haulers and transports).

const HAULER_GROUP_PATTERN = /^asteroid (?!rogue drone).+ hauler$/;
const TRANSPORT_GROUP_PATTERN = /^(?:convoy|mission faction (?:haulers|transports))$/;
const NAMED_TRANSPORT_GROUP_PATTERN = /^(?:deadspace (?!overseer)|mission |storyline )/;
const TRANSPORT_NAME_PATTERN = /\b(?:transport|hauler|freighter|courier)\b/;
const NOT_TRANSPORT_NAME_PATTERN = /\b(?:clone soldier|orca|hulk)\b/;

const TRANSPORT_KIND = Object.freeze({
  HAULER: "hauler",
  TRANSPORT: "transport",
});

// hauler | transport, or null for any other NPC. A clone soldier, Orca or Hulk is
// neither by its own name or its hull's, so a spawn that renames one keeps it out.
function npcTransportKind(groupName, name, hullName = "") {
  const group = lower(groupName);
  const npcName = lower(name);
  if (
    !group ||
    NOT_TRANSPORT_NAME_PATTERN.test(npcName) ||
    NOT_TRANSPORT_NAME_PATTERN.test(lower(hullName))
  ) {
    return null;
  }
  if (HAULER_GROUP_PATTERN.test(group)) {
    return TRANSPORT_KIND.HAULER;
  }
  if (
    TRANSPORT_GROUP_PATTERN.test(group) ||
    (NAMED_TRANSPORT_GROUP_PATTERN.test(group) && TRANSPORT_NAME_PATTERN.test(npcName))
  ) {
    return TRANSPORT_KIND.TRANSPORT;
  }
  return null;
}

// --- Officers ------------------------------------------------------------------------

// Every officer NPC type in the SDE: the pirate officers and the rogue drone units.
function listOfficerTypes() {
  return Array.from(listItemTypes()).filter((entry) => entry && isOfficerGroup(entry.groupName));
}

// --- Pirate faction ---------------------------------------------------------------

const PIRATE_BY_FACTION_ID = Object.freeze({
  500010: "guristas",
  500011: "angel",
  500012: "blood",
  500019: "sansha",
  500020: "serpentis",
});

// Faction spawn names: the faction's prefix before the pirate's name or its
// deadspace name root ("Dread Guristas", "Dread Pithi", "Dark Blood", "Dark
// Corpum", "True Sansha's", "True Centii", "Shadow Serpentis", "Shadow Coreli"),
// and Angel's "Domination" first or after the root ("Gistii Domination"). A
// prefix word alone is not enough ("True Creations ..."). Rogue drones are
// ungraded before this is read, which keeps "Domination Alvus" out.
const FACTION_SPAWN_NAME_PATTERNS = [
  [/^dread (?:guristas|pith[a-z]*)\b/, "guristas"],
  [/^(?:gist[a-z]* )?domination\b/, "angel"],
  [/^dark (?:blood|corp[a-z]*)\b/, "blood"],
  [/^true (?:sansha|cent[a-z]*)/, "sansha"],
  [/^shadow (?:serpentis|core[a-z]*)\b/, "serpentis"],
];

// The pirate whose faction-spawn prefix the name carries, or null.
function factionSpawnPirate(name) {
  return firstMatch(lower(name), FACTION_SPAWN_NAME_PATTERNS);
}

// Elite hulls: the elite variant of each pirate's ordinary rats, in belts,
// deadspace and missions alike (a design decision). The SDE has no
// elite flag; the name gives it. Guristas, Angel and Blood put the elite word
// before the pirate's name or its deadspace root ("Dire Guristas", "Dire Pithi",
// "Arch Angel", "Arch Gistii", "Elder Blood", "Elder Corpii"); Sansha and
// Serpentis put it after the root in deadspace ("Sansha's Loyal", "Centii Loyal",
// "Guardian Agent", "Coreli Guardian", "Corelum Guardian Chief"). "Guardian
// Angels" and "Guardian's Gala" NPCs are event ships, not Serpentis elites.
const ELITE_NAME_PATTERNS = [
  [/^dire (?:guristas|pith[a-z]*)\b/, "guristas"],
  [/^arch (?:angel|gist[a-z]*)\b/, "angel"],
  [/^elder (?:blood|corp[a-z]*)\b/, "blood"],
  [/^(?:sansha's|cent[a-z]*) loyal\b/, "sansha"],
  [/^(?:core[a-z]* )?guardian (?!angels\b)/, "serpentis"],
];

// The pirate whose elite-hull name the NPC carries, or null.
function elitePirate(name) {
  return firstMatch(lower(name), ELITE_NAME_PATTERNS);
}

// Many profiles carry no factionID (deadspace overseers, mission pirates). The
// name fallback reads the faction word or the pirate rat's name root ("Gistii",
// "Corpum", "Pithatis", "Centus", "Corelior"), as the first word or after a
// faction-spawn prefix ("Dark Corpii").
const PIRATE_BY_NAME_WORD = new Map([
  ...["angel", "domination", "gist", "gistii", "gistum", "gistior", "gistatis"]
    .map((word) => [word, "angel"]),
  ...["blood", "corpii", "corpum", "corpus", "corpior", "corpatis"].map((word) => [word, "blood"]),
  ...["guristas", "gurista", "pith", "pithi", "pithum", "pithior", "pithatis"]
    .map((word) => [word, "guristas"]),
  ...["sansha", "sanshas", "centii", "centum", "centus", "centior", "centatis"]
    .map((word) => [word, "sansha"]),
  ...["serpentis", "coreli", "corelum", "corelior", "corelatis"].map((word) => [word, "serpentis"]),
]);
const FACTION_PREFIX_WORDS = new Set(["dark", "dread", "true", "shadow"]);

function nameWords(name) {
  return lower(name).replace(/[’']/g, "").split(/\s+/).filter(Boolean);
}

function pirateFromName(name) {
  const words = nameWords(name);
  const word = FACTION_PREFIX_WORDS.has(words[0]) ? words[1] : words[0];
  return PIRATE_BY_NAME_WORD.get(word) || null;
}

// The NPC's pirate faction, for loot grades and dog tags alike (a design
// decision): its factionID; a factionID that is not a pirate's gives none. An NPC
// with no factionID at all takes it from its officer group, which names it
// ("Asteroid Blood Raiders Officer Frigate"), else from the pirate name root in
// its name. No other group names it. An ungraded hull (rogue drones, ...) has
// none, whatever its name ("Domination Alvus").
//
// Two overseers have no factionID and no pirate root in their name; they take
// their pirate by hull type (a design decision).
const PIRATE_BY_HULL_TYPE_ID = new Map([
  [26832, "blood"], // Captain Blood Raven
  [3891, "angel"], // 5/10 DED Angel Big Boss
]);

function resolveNpcPirate({ hullTypeID = 0, factionID = 0, name = "" } = {}) {
  const hullType = getItemType(hullTypeID);
  const groupClass = hullType ? npcGroupClass(hullType.groupName) : null;
  if (groupClass === NPC_GROUP_CLASS.UNGRADED) {
    return null;
  }
  const pirateFactionID = toPositiveInt(factionID, 0);
  if (pirateFactionID > 0) {
    return PIRATE_BY_FACTION_ID[pirateFactionID] || null;
  }
  const override = PIRATE_BY_HULL_TYPE_ID.get(toPositiveInt(hullTypeID, 0));
  if (override) {
    return override;
  }
  if (groupClass === NPC_GROUP_CLASS.OFFICER) {
    return pirateNamedInGroup(hullType.groupName) || pirateFromName(name);
  }
  return pirateFromName(name);
}

module.exports = {
  NPC_GROUP_CLASS,
  classifyNpcHull,
  elitePirate,
  factionSpawnPirate,
  firstMatch,
  getItemType,
  isCommanderGroup,
  isOfficerGroup,
  isPirateCapitalGroup,
  listItemTypes,
  listOfficerTypes,
  npcGroupClass,
  npcTransportKind,
  resolveNpcPirate,
};
