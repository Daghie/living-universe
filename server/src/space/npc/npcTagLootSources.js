"use strict";

// Dog-tag sources for NPC wrecks: Criminal Tags (group 370), Empire Insignia
// Drops (409) and Security Tags (1206). Rules live in code rather than in the
// installed loot tables so they reach existing installations with a code update.
// Tag types are looked up by name in the SDE item types at run time.
//
// Retail publishes no tag drop table. What is
// proven: each pirate tag tier carries a rank in its description (Copper and
// Bronze are a private's, Crystal and Diamond a captain's), and pirate tags are a
// rare drop, mostly from elite pirates. The hull-to-rank map, which pirates drop a
// rank tag and how often are design decisions (Dog Tags in
// doc/PARITY_NPC_RAT_LOOT_TABLE_PLAN.md).

// Every rule reads the dropping NPC's drop identity (npcDropIdentity.js).

const {
  NPC_GROUP_CLASS,
  elitePirate,
  factionSpawnPirate,
  listItemTypes,
} = require("./npcClassification");

// Criminal Tags, Empire Insignia Drops, Security Tags.
const TAG_GROUP_IDS = new Set([370, 409, 1206]);

// The five pirate factions that have tags, by pirate. A faction spawn drops the
// faction-prefixed family, every other pirate class the base family.
const PIRATE_TAG_FAMILY = Object.freeze({
  angel: Object.freeze({ base: "Angel", faction: "Domination" }),
  blood: Object.freeze({ base: "Blood", faction: "Dark Blood" }),
  guristas: Object.freeze({ base: "Guristas", faction: "Dread Guristas" }),
  sansha: Object.freeze({ base: "Sansha", faction: "True Sansha" }),
  serpentis: Object.freeze({ base: "Serpentis", faction: "Shadow Serpentis" }),
});

const TIERS_BY_RANK = Object.freeze({
  private: ["Copper", "Bronze"],
  corporal: ["Silver", "Electrum"],
  sergeant: ["Brass", "Gold"],
  lieutenant: ["Palladium", "Platinum"],
  captain: ["Crystal", "Diamond"],
});

const RANK_BY_HULL_CLASS = Object.freeze({
  frigate: "private",
  destroyer: "corporal",
  cruiser: "sergeant",
  battlecruiser: "lieutenant",
  battleship: "captain",
  // The rank rule stops at battleship; capitals outrank it, so they drop the top rank.
  capital: "captain",
});

// The chance that a pirate's wreck holds its rank tag, by pirate class (a design
// decision). A pirate of no class here drops no rank tag.
const PIRATE_TAG_CHANCE = Object.freeze({
  elite: 0.1,
  faction: 0.5,
  overseer: 1,
});

let cachedTagTypeIDByName = null;

function getTagTypeIDByName() {
  if (!(cachedTagTypeIDByName instanceof Map)) {
    cachedTagTypeIDByName = new Map(Array.from(listItemTypes())
      .filter((entry) => entry && entry.published !== false &&
        TAG_GROUP_IDS.has(Number(entry.groupID)))
      .map((entry) => [String(entry.name), Number(entry.typeID)]));
  }
  return cachedTagTypeIDByName;
}

function typeIDsNamed(names) {
  const byName = getTagTypeIDByName();
  return names.map((name) => byName.get(name)).filter((typeID) => typeID > 0);
}

// The pirate faction is the one loot grades use (npcClassification.resolveNpcPirate):
// the NPC's factionID, else two overseers' hull types, else an officer's group,
// else the pirate name root in the NPC's name, as many profiles carry no factionID
// (deadspace overseers, mission pirates).
function getPirateRankSource(identity) {
  const { pirate } = identity;
  const family = PIRATE_TAG_FAMILY[pirate];
  if (!family) return null;
  const pirateClass = pirateTagClass(identity);
  if (!pirateClass) return null;
  const rank = RANK_BY_HULL_CLASS[identity.hullClass];
  if (!rank) return null;
  const familyName = pirateClass === "faction" ? family.faction : family.base;
  const typeIDs = typeIDsNamed(TIERS_BY_RANK[rank].map((tier) => `${familyName} ${tier} Tag`));
  if (typeIDs.length === 0) return null;
  return {
    sourceID: `pirate-tag-${familyName.toLowerCase().replace(/ /g, "-")}-${rank}`,
    typeIDs,
    chance: PIRATE_TAG_CHANCE[pirateClass],
  };
}

// The pirate classes that drop rank tags:
//   overseer  a "Deadspace Overseer ..." NPC, whatever its name
//   faction   a faction spawn of the NPC's own pirate
//             (npcClassification.factionSpawnPirate: "Dread Guristas", "Dread
//             Pithi", "Gistii Domination", ...); rogue drones have no pirate
//   elite     an elite hull of the NPC's own pirate (npcClassification.elitePirate:
//             "Dire Guristas", "Arch Gistii", "Centii Loyal", "Guardian", ...)
// Every other pirate (ordinary belt, deadspace and mission rats, haulers, plain
// capitals) has no class and drops no rank tag.
function pirateTagClass({ groupClass, name, pirate }) {
  if (groupClass === NPC_GROUP_CLASS.OVERSEER) return "overseer";
  if (factionSpawnPirate(name) === pirate) return "faction";
  if (elitePirate(name) === pirate) return "elite";
  return null;
}

// The belt officers always drop the tag that carries their name (EVE University,
// "Ratting"); the same name join covers mission bosses with their own tag
// (Kalorr Makur, Imai Kenon, Uleen Bloodsworn ...), whatever their faction.
function getNamedTagSource({ name }) {
  const typeIDs = name ? typeIDsNamed([`${name}'s Tag`]) : [];
  return typeIDs.length > 0 ? { sourceID: "named-tag", typeIDs } : null;
}

// Clone Soldiers always drop exactly one Security Tag, and every faction's version
// of a class drops the same tag (CCP, "Want to trade tags for security status").
const CLONE_SOLDIER_PATTERN = /\bClone Soldier (Trainer|Recruiter|Transporter|Negotiator)$/;

function getSecurityTagSource({ name }) {
  const match = name.match(CLONE_SOLDIER_PATTERN);
  const typeIDs = match ? typeIDsNamed([`Clone Soldier ${match[1]} Tag`]) : [];
  return typeIDs.length > 0 ? { sourceID: `security-tag-${match[1].toLowerCase()}`, typeIDs } : null;
}

// Empire insignia join the NPC's name to the insignia's name (a design
// decision), so the insignia is always the NPC's own navy's:
//   "Caldari Navy Squad Leader"     -> "Caldari Navy Squad Leader Insignia"
//   "Imperial Navy Captain"         -> "Imperial Navy Captain Insignia I"
//   "Caldari Navy Captain 2nd Rank" -> "Caldari Navy Captain Insignia II"
//   "Zerim Kurzon"                  -> "Zerim Kurzon's Insignia"
//   "DED Special Ops Piranha", "DED Soldier 1st Class" -> "CONCORD Piranha / Soldier Emblem"
const RANK_NUMERALS = Object.freeze({ "1st": "I", "2nd": "II", "3rd": "III" });

function insigniaNamesFor(name) {
  const ranked = name.match(/^(.+) (1st|2nd|3rd) Rank$/);
  if (ranked) return [`${ranked[1]} Insignia ${RANK_NUMERALS[ranked[2]]}`];
  const names = [`${name} Insignia`, `${name} Insignia I`, `${name}'s Insignia`];
  const concord = name.match(/^DED (?:Army |Special Ops )?(.+?)(?: (?:1st|2nd|3rd) Class)?$/);
  if (concord) names.push(`CONCORD ${concord[1]} Emblem`);
  return names;
}

function getInsigniaSource({ name }) {
  if (!name) return null;
  for (const insigniaName of insigniaNamesFor(name)) {
    const typeIDs = typeIDsNamed([insigniaName]);
    if (typeIDs.length > 0) return { sourceID: "empire-insignia", typeIDs };
  }
  return null;
}

// identity -> [{ sourceID, typeIDs }]: each record drops exactly one of its typeIDs,
// picked uniformly. An NPC drops at most one tag: the first rule that matches,
// then only if its chance, rolled with the roll's own identity.random, comes up.
function getNpcTagLootSources(identity) {
  for (const rule of [getSecurityTagSource, getNamedTagSource, getInsigniaSource, getPirateRankSource]) {
    const record = rule(identity);
    if (!record) continue;
    const { chance = 1, ...drop } = record;
    if (chance < 1 && !(identity.random() < chance)) return [];
    return [drop];
  }
  return [];
}

module.exports = { getNpcTagLootSources };
