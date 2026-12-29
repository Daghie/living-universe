"use strict";

// Which special-grade loot an NPC may drop. Retail ties pirate faction,
// deadspace and officer items to the NPC classes that drop them, and to that
// NPC's own pirate faction (Dread Guristas and Pith items only from Guristas).
// The rule is applied at roll time from the dropping NPC, so no loot table,
// explicit entry or fallback can hand such an item to anyone else.
//
// NPC classes, from the SDE name and group of the hull type (the group classes
// are npcClassification.npcGroupClass):
//   ungraded   rogue drones, Sleepers, Triglavians, Drifters, abyssal NPCs: their
//              loot is their own and this rule leaves it alone
//   officer    "Asteroid <Pirate> Officer[ Frigate| Cruiser]"
//   overseer   "Deadspace Overseer ..." (DED and complex bosses)
//   deadspace  "Deadspace <Pirate> <Hull>"
//   faction    any other NPC named "Dread Guristas", "Domination", "True Sansha",
//              "Dark Blood" or "Shadow Serpentis" (belt faction spawns), and every
//              pirate capital spawn ("Asteroid <Pirate> Dreadnought", "... Titan",
//              "... Supercarrier"), the plain-named "Blood Dreadnought" too: rare,
//              high-bounty spawns whose tables list their own faction's capital
//              modules, which no normal-grade pool replaces
//   normal     everyone else, including the commander rats without a faction
//              prefix (Ace, Deuce, Psycho, ...), mission NPCs and empire NPCs
//
// The NPC's pirate faction is npcClassification.resolveNpcPirate's: its factionID,
// else two overseers' hull types, else an officer's group, else the pirate name
// root in its name (design decisions). An NPC with no pirate drops no faction,
// deadspace or officer items, whatever its class.
//
// What each class may drop besides normal-grade items:
//   faction    faction items of its pirate faction
//   deadspace  deadspace and faction items of its pirate faction
//   overseer   deadspace and faction items of its pirate faction, Overseer's
//              Personal Effects
//   officer    faction items of its pirate faction
//   normal     nothing special
// Officer items drop from no loot table, whatever the NPC: each officer's own named
// modules come from its own roll (npcOfficerModules.js), and officer-grade items
// that name no officer NPC drop from none.
// Navy items (Caldari Navy, Republic Fleet, ...) come from LP stores and drop
// from no NPC. Blueprints have their own source rules (npcBlueprintLootSources)
// and tags and insignia theirs (npcTagLootSources), so neither is graded here.

const path = require("path");

const {
  getTypeAttributeValue,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const {
  NPC_GROUP_CLASS,
  factionSpawnPirate,
  firstMatch,
  getItemType,
  isPirateCapitalGroup,
  npcGroupClass,
} = require("./npcClassification");
const { officerOfModule } = require("./npcOfficerModules");

// The group classes (ungraded, officer, overseer, deadspace), plus the two the
// group does not give.
const NPC_CLASS = Object.freeze({
  ...NPC_GROUP_CLASS,
  NORMAL: "normal",
  FACTION: "faction",
});

const ITEM_GRADE = Object.freeze({
  NORMAL: "normal",
  EXEMPT: "exempt",
  FACTION: "faction",
  DEADSPACE: "deadspace",
  OFFICER: "officer",
  OVERSEER_EFFECTS: "overseerEffects",
  NAVY: "navy",
  OTHER: "other",
});

// Faction items by name prefix. The plain-pirate prefixes name the lower faction
// charges ("Guristas Iron Charge S", "Arch Angel ...", "Blood Radio M").
const FACTION_ITEM_NAME_PATTERNS = [
  [/^dread guristas\b/, "guristas"],
  [/^guristas\b/, "guristas"],
  [/^domination\b/, "angel"],
  [/^arch angel\b/, "angel"],
  [/^dark blood\b/, "blood"],
  [/^blood\b/, "blood"],
  [/^true sansha/, "sansha"],
  [/^sansha/, "sansha"],
  [/^shadow serpentis\b/, "serpentis"],
  [/^shadow \S/, "serpentis"],
];

// Deadspace families: Pith (Guristas), Gist (Angel), Corp (Blood Raiders),
// Cent (Sansha), Core (Serpentis), with the size tier in the stem
// ("Pithi", "Corpum", "Corelum") and a grade ("C-Type" ... "X-Type").
// "'Corporate' Light Electron Blaster I" is a storyline item, not Corpus.
const DEADSPACE_ITEM_NAME_PATTERN = /^(pith|gist|corp|cent|core)[a-z]*\s+[abcx]-type\b/;
const PIRATE_BY_DEADSPACE_STEM = Object.freeze({
  pith: "guristas",
  gist: "angel",
  corp: "blood",
  cent: "sansha",
  core: "serpentis",
});

const NAVY_ITEM_NAME_PATTERN = /\b(?:imperial|caldari|federation|ammatar|khanid) navy\b|\brepublic fleet\b|^navy\b/;

const UNGRADED_ITEM_GROUP_NAMES = new Set([
  "criminal tags",
  "empire insignia drops",
  "security tags",
]);

const OVERSEER_EFFECTS_GROUP_NAME = "overseer personal effects";

const META_GROUP = Object.freeze({ TECH_ONE: 1, OFFICER: 5, DEADSPACE: 6 });

const npcGradeCache = new Map();
const itemGradeCache = new Map();

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function lower(value) {
  return String(value || "").trim().toLowerCase();
}

function computeNpcLootGrade(typeID, pirate) {
  const npcType = getItemType(typeID);
  if (!npcType) {
    return null;
  }
  const groupClass = npcGroupClass(npcType.groupName);
  if (groupClass === NPC_GROUP_CLASS.UNGRADED) {
    return { npcClass: NPC_CLASS.UNGRADED, pirate: null };
  }
  if (groupClass) {
    return { npcClass: groupClass, pirate };
  }
  if (factionSpawnPirate(npcType.name) || isPirateCapitalGroup(npcType.groupName)) {
    return { npcClass: NPC_CLASS.FACTION, pirate };
  }
  return { npcClass: NPC_CLASS.NORMAL, pirate };
}

// The dropping NPC's loot grade, { npcClass, pirate }, from the type of the hull it
// flies and its pirate faction (npcClassification.resolveNpcPirate). Read once per
// roll, into the NPC's drop identity (npcDropIdentity.js). null for no hull (a
// table rolled outside a kill, e.g. a report): nothing is graded then.
function npcLootGradeOf(hullTypeID, pirate = null) {
  const typeID = toPositiveInt(hullTypeID, 0);
  if (typeID <= 0) {
    return null;
  }
  const cacheKey = `${typeID}:${pirate || ""}`;
  if (!npcGradeCache.has(cacheKey)) {
    const grade = computeNpcLootGrade(typeID, pirate);
    npcGradeCache.set(cacheKey, grade ? Object.freeze(grade) : null);
  }
  return npcGradeCache.get(cacheKey);
}

// Special-grade items: anything above plain Tech I. Rule selectors leave them out
// unless they ask for a special grade, and the grade rule below sorts them.
const SPECIAL_GRADE_NAME_PATTERNS = [
  /\bdread guristas\b/i,
  /\bdomination\b/i,
  /\bdark blood\b/i,
  /\btrue sansha/i,
  /\bshadow serpentis\b/i,
  /\bofficer\b/i,
  /\boverseer\b/i,
  /\bdeadspace\b/i,
  /\bcommander\b/i,
  /\bblueprint\b/i,
  /\bmutaplasmid\b/i,
  /\babyssal\b/i,
  /\barch angel\b/i,
  /\bguardian\b/i,
  /\bimperial navy\b/i,
  /\bcaldari navy\b/i,
  /\bfederation navy\b/i,
  /\brepublic fleet\b/i,
  /\bnavy\b/i,
  /\bguristas\b/i,
  /\bserpentis\b/i,
  /\bblood\b/i,
  /\bsansha/i,
  /\bfleet\b/i,
  /\bshadow\b/i,
  /\bpolarized\b/i,
  /\bconcord\b/i,
  /\bthukker\b/i,
  /\bsisters\b/i,
  /\bmordu/i,
  /\bammatar\b/i,
  /\bkhanid\b/i,
  /\baugmented\b/i,
  /\bintegrated\b/i,
  /\bmodified\b/i,
  /\b[abcx]-type\b/i,
  /\bcivilian\b/i,
  /\bsyndicate\b/i,
  /\bsmuggler/i,
  /\bcosmos\b/i,
  /\bfestival\b/i,
  /\bevent\b/i,
];

const specialGradeByTypeID = new Map();

function isSpecialGradeItem(itemType) {
  const typeID = toPositiveInt(itemType && itemType.typeID, 0);
  if (typeID > 0 && specialGradeByTypeID.has(typeID)) {
    return specialGradeByTypeID.get(typeID);
  }
  const result = computeIsSpecialGradeItem(itemType);
  if (typeID > 0) {
    specialGradeByTypeID.set(typeID, result);
  }
  return result;
}

function computeIsSpecialGradeItem(itemType) {
  const text = `${itemType && itemType.name || ""} ${itemType && itemType.groupName || ""}`;
  if (SPECIAL_GRADE_NAME_PATTERNS.some((pattern) => pattern.test(text))) {
    return true;
  }
  // Names miss some grades, e.g. storyline modules ("Small 'Settler' Shield Booster"); the
  // type's meta group names them all (2 Tech II, 3 storyline, 4 faction, 5 officer, 6 deadspace).
  return Number(getTypeAttributeValue(toPositiveInt(itemType && itemType.typeID, 0), "metaGroupID")) > 1;
}

function computeItemLootGrade(itemType) {
  const name = lower(itemType && itemType.name);
  const groupName = lower(itemType && itemType.groupName);
  const typeID = toPositiveInt(itemType && itemType.typeID, 0);
  if (
    UNGRADED_ITEM_GROUP_NAMES.has(groupName) ||
    toPositiveInt(itemType && itemType.categoryID, 0) === 9 ||
    groupName.includes("blueprint") ||
    name.includes("blueprint")
  ) {
    return { grade: ITEM_GRADE.EXEMPT, pirate: null };
  }
  if (!isSpecialGradeItem(itemType)) {
    return { grade: ITEM_GRADE.NORMAL, pirate: null };
  }
  const metaGroupID = Math.trunc(Number(getTypeAttributeValue(typeID, "metaGroupID")) || 0);
  // The frigate and cruiser officers' own modules ("Asine's Modified 5MN
  // Microwarpdrive") carry no meta group: the officer's name makes them officer items.
  if (metaGroupID === META_GROUP.OFFICER || officerOfModule(itemType)) {
    return { grade: ITEM_GRADE.OFFICER, pirate: null };
  }
  const deadspaceMatch = DEADSPACE_ITEM_NAME_PATTERN.exec(name);
  if (deadspaceMatch) {
    return { grade: ITEM_GRADE.DEADSPACE, pirate: PIRATE_BY_DEADSPACE_STEM[deadspaceMatch[1]] };
  }
  if (metaGroupID === META_GROUP.DEADSPACE) {
    return { grade: ITEM_GRADE.DEADSPACE, pirate: null };
  }
  if (NAVY_ITEM_NAME_PATTERN.test(name)) {
    return { grade: ITEM_GRADE.NAVY, pirate: null };
  }
  const factionPirate = firstMatch(name, FACTION_ITEM_NAME_PATTERNS);
  if (factionPirate) {
    return { grade: ITEM_GRADE.FACTION, pirate: factionPirate };
  }
  if (groupName === OVERSEER_EFFECTS_GROUP_NAME) {
    return { grade: ITEM_GRADE.OVERSEER_EFFECTS, pirate: null };
  }
  return { grade: ITEM_GRADE.OTHER, pirate: null };
}

function classifyItemLootGrade(itemType) {
  const typeID = toPositiveInt(itemType && itemType.typeID, 0);
  if (typeID > 0 && itemGradeCache.has(typeID)) {
    return itemGradeCache.get(typeID);
  }
  const grade = Object.freeze(computeItemLootGrade(itemType));
  if (typeID > 0) {
    itemGradeCache.set(typeID, grade);
  }
  return grade;
}

const GRADES_BY_NPC_CLASS = Object.freeze({
  [NPC_CLASS.NORMAL]: new Set(),
  [NPC_CLASS.FACTION]: new Set([ITEM_GRADE.FACTION]),
  [NPC_CLASS.DEADSPACE]: new Set([ITEM_GRADE.DEADSPACE, ITEM_GRADE.FACTION]),
  [NPC_CLASS.OVERSEER]: new Set([ITEM_GRADE.DEADSPACE, ITEM_GRADE.FACTION, ITEM_GRADE.OVERSEER_EFFECTS]),
  [NPC_CLASS.OFFICER]: new Set([ITEM_GRADE.FACTION]),
});

// Grades that are bound to a pirate faction: the NPC must be of that faction.
const PIRATE_BOUND_GRADES = new Set([ITEM_GRADE.FACTION, ITEM_GRADE.DEADSPACE]);

function npcMayDropItem(npcGrade, itemType) {
  if (!npcGrade) {
    return true;
  }
  const itemGrade = classifyItemLootGrade(itemType);
  if (itemGrade.grade === ITEM_GRADE.OFFICER) {
    return false;
  }
  if (npcGrade.npcClass === NPC_CLASS.UNGRADED) {
    return true;
  }
  if (itemGrade.grade === ITEM_GRADE.NORMAL || itemGrade.grade === ITEM_GRADE.EXEMPT) {
    return true;
  }
  const allowedGrades = GRADES_BY_NPC_CLASS[npcGrade.npcClass];
  if (!allowedGrades || !allowedGrades.has(itemGrade.grade)) {
    return false;
  }
  if (PIRATE_BOUND_GRADES.has(itemGrade.grade)) {
    return Boolean(itemGrade.pirate) && itemGrade.pirate === npcGrade.pirate;
  }
  return true;
}

function clearItemGradeCaches() {
  specialGradeByTypeID.clear();
  itemGradeCache.clear();
}

// Rolls with no NPC take the "everything" key. Ungraded NPCs have their own:
// everything but officer items.
function npcLootGradeKey(npcGrade) {
  if (!npcGrade) {
    return "";
  }
  if (npcGrade.npcClass === NPC_CLASS.UNGRADED) {
    return NPC_CLASS.UNGRADED;
  }
  return `${npcGrade.npcClass}:${npcGrade.pirate || ""}`;
}

module.exports = {
  NPC_CLASS,
  clearItemGradeCaches,
  isSpecialGradeItem,
  npcMayDropItem,
  npcLootGradeKey,
  npcLootGradeOf,
};
