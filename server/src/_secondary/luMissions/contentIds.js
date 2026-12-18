"use strict";

// Mission builder v1 (#565): the ID plan for generated LU missions.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.4.
//
// The stock mission runtime saves only a mission's content ID and template ID on the pilot's record and
// looks the mission up again by content ID on every read (the registered mission wins for text and
// objective). So one content ID is one fixed mission for ever, and it maps 1:1 to its site template:
//   - an ID is never reused for a different mission (a changed mission gets a new ID; the old one stays
//     registered as retired so missions already offered or accepted keep working);
//   - the pirate faction order below is part of every combat ID and never changes.
//
// LU range accepted by missionAuthority: 910,000,000-910,999,999. Already used: 910000001-3 (sample),
// 910100001-2 (supply, freight courier shells), 910200000-910299999 (combat block 1),
// 910300000-910310000 (mining), 910400001-910405399 (combatGlobal block 2, +510 missions, 2 Dec 2026),
// 910500001-910503535 (combatGlobal block 3, +300 missions, 5 Dec 2026).

const LU_MIN = 910000000;
const LU_MAX = 910999999;

// Fixed order (index is part of the ID). Rogue drones were appended as index 5 in b31 (step 5): the five pirates keep every ID.
const PIRATE_FACTION_KEYS = Object.freeze(["guristas", "angels", "blood", "sanshas", "serpentis", "rogue_drones"]);
const PIRATE_FACTION_IDS = Object.freeze({ guristas: 500010, angels: 500011, blood: 500012, sanshas: 500019,
  serpentis: 500020, rogue_drones: 500025 });

const SMALL_BLOCK_MAX = 99;
const SUPPLY_CATEGORY_BASE = 910110000; // + 1..99
const STATION_COURIER_BASE = 910120000; // + 1..99
const COURIER_JOB_BASE = 910130000; // + 1..999 (courier jobs: the distance jobs take one ID per jump count)
const COURIER_JOB_BLOCK_MAX = 999;
const COMBAT_BASE = 910200000; // + design*100 + faction*10 + level
const COMBAT_MAX_DESIGNS = 100;
const MINING_BASE = 910300000; // + template*10 + level
const MINING_MAX_TEMPLATES = 1000;
const MAX_LEVEL = 5;

// Block 2 (+510 missions, owner 2 Dec 2026): global enemy groups. The block is empty today, so no old
// ID moves; a group index is part of the ID like the pirate faction index is in block 1.
//   ID = 910,400,000 + design*100 + group*10 + level   (design 0-65 = 22 base designs x 3 jobs; 0-53 before 12 Dec 2026)
// The group order is fixed: an index is never reassigned (an ID keeps its meaning for ever).
const COMBAT_GLOBAL_GROUP_KEYS = Object.freeze(["mordu", "mercs", "deserters", "eom", "clones", "incursion",
  "trig", "sleepers", "drifters"]);
const COMBAT_GLOBAL_BASE = 910400000;
const COMBAT_GLOBAL_MAX_DESIGNS = 66; // 54 before the 12 Dec 2026 variety batch (22 bases x 3 jobs); IDs stay inside 9,999 per block

// Block 3 (+300 missions, owner 5 Dec 2026, Q-DES = A): the four non-Amarra deserter groups, in their
// own 100-design space with the same arithmetic. The Amarr group stays in block 2 as "deserters" (its
// 75 IDs keep their meaning); these four keys are the block-3 order, and an index is never reassigned.
//   ID = 910,500,000 + design*100 + group*10 + level   (design 0-53, group 0-3)
const COMBAT_GLOBAL2_GROUP_KEYS = Object.freeze(["caldari_deserters", "minmatar_deserters",
  "gallente_deserters", "renegades"]);
const COMBAT_GLOBAL2_BASE = 910500000;
// Every global group key in ID order: block 2 first, then block 3.
const COMBAT_GLOBAL_ALL_GROUP_KEYS = Object.freeze([...COMBAT_GLOBAL_GROUP_KEYS, ...COMBAT_GLOBAL2_GROUP_KEYS]);

const TEMPLATE_PREFIX = "lu-missions:gen:";

function intIn(value, min, max, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new RangeError(`luMissions contentIds: ${what} ${value} outside ${min}-${max}`);
  }
  return number;
}

function factionIndex(factionKey) {
  const index = PIRATE_FACTION_KEYS.indexOf(String(factionKey));
  if (index < 0) throw new RangeError(`luMissions contentIds: unknown pirate faction ${factionKey}`);
  return index;
}

function combatContentID({ design, factionKey, level }) {
  return COMBAT_BASE + intIn(design, 0, COMBAT_MAX_DESIGNS - 1, "design") * 100 + factionIndex(factionKey) * 10 +
    intIn(level, 1, MAX_LEVEL, "level");
}

// A group key names its block (base) and its index inside that block: an index is part of the ID.
function combatGlobalGroupPlace(groupKey) {
  const key = String(groupKey);
  const block2 = COMBAT_GLOBAL_GROUP_KEYS.indexOf(key);
  if (block2 >= 0) return { base: COMBAT_GLOBAL_BASE, index: block2 };
  const block3 = COMBAT_GLOBAL2_GROUP_KEYS.indexOf(key);
  if (block3 >= 0) return { base: COMBAT_GLOBAL2_BASE, index: block3 };
  throw new RangeError(`luMissions contentIds: unknown global group ${groupKey}`);
}

function combatGlobalContentID({ design, groupKey, level }) {
  const place = combatGlobalGroupPlace(groupKey);
  return place.base + intIn(design, 0, COMBAT_GLOBAL_MAX_DESIGNS - 1, "design") * 100 +
    place.index * 10 + intIn(level, 1, MAX_LEVEL, "level");
}

function miningContentID({ template, level }) {
  return MINING_BASE + intIn(template, 0, MINING_MAX_TEMPLATES - 1, "template") * 10 + intIn(level, 1, MAX_LEVEL, "level");
}

function supplyCategoryContentID(index) {
  return SUPPLY_CATEGORY_BASE + intIn(index, 1, SMALL_BLOCK_MAX, "supply category");
}

function stationCourierContentID(index) {
  return STATION_COURIER_BASE + intIn(index, 1, SMALL_BLOCK_MAX, "station courier theme");
}

function courierJobContentID(index) {
  return COURIER_JOB_BASE + intIn(index, 1, COURIER_JOB_BLOCK_MAX, "courier job");
}

/** What a generated content ID is, or null for any other ID (sample, existing shells, stock). */
function parseContentID(contentID) {
  const id = Number(contentID);
  if (!Number.isInteger(id) || id < LU_MIN || id > LU_MAX) return null;
  if (id > COMBAT_BASE && id < COMBAT_BASE + COMBAT_MAX_DESIGNS * 100) {
    const rest = id - COMBAT_BASE;
    const level = rest % 10;
    const faction = Math.floor(rest / 10) % 10;
    if (level < 1 || level > MAX_LEVEL || faction >= PIRATE_FACTION_KEYS.length) return null;
    return { kind: "combat", design: Math.floor(rest / 100), factionKey: PIRATE_FACTION_KEYS[faction], level };
  }
  if (id > COMBAT_GLOBAL_BASE && id < COMBAT_GLOBAL_BASE + COMBAT_GLOBAL_MAX_DESIGNS * 100) {
    const rest = id - COMBAT_GLOBAL_BASE;
    const level = rest % 10;
    const group = Math.floor(rest / 10) % 10;
    if (level < 1 || level > MAX_LEVEL || group >= COMBAT_GLOBAL_GROUP_KEYS.length) return null;
    return { kind: "combatGlobal", design: Math.floor(rest / 100), groupKey: COMBAT_GLOBAL_GROUP_KEYS[group], level };
  }
  if (id > COMBAT_GLOBAL2_BASE && id < COMBAT_GLOBAL2_BASE + COMBAT_GLOBAL_MAX_DESIGNS * 100) {
    const rest = id - COMBAT_GLOBAL2_BASE;
    const level = rest % 10;
    const group = Math.floor(rest / 10) % 10;
    if (level < 1 || level > MAX_LEVEL || group >= COMBAT_GLOBAL2_GROUP_KEYS.length) return null;
    return { kind: "combatGlobal", design: Math.floor(rest / 100), groupKey: COMBAT_GLOBAL2_GROUP_KEYS[group], level };
  }
  if (id > MINING_BASE && id < MINING_BASE + MINING_MAX_TEMPLATES * 10) {
    const rest = id - MINING_BASE;
    const level = rest % 10;
    if (level < 1 || level > MAX_LEVEL) return null;
    return { kind: "mining", template: Math.floor(rest / 10), level };
  }
  if (id > SUPPLY_CATEGORY_BASE && id <= SUPPLY_CATEGORY_BASE + SMALL_BLOCK_MAX) {
    return { kind: "supplyCategory", index: id - SUPPLY_CATEGORY_BASE };
  }
  if (id > STATION_COURIER_BASE && id <= STATION_COURIER_BASE + SMALL_BLOCK_MAX) {
    return { kind: "stationCourier", index: id - STATION_COURIER_BASE };
  }
  if (id > COURIER_JOB_BASE && id <= COURIER_JOB_BASE + COURIER_JOB_BLOCK_MAX) {
    return { kind: "courierJob", index: id - COURIER_JOB_BASE };
  }
  return null;
}

function combatTemplateID({ design, factionKey, level }) {
  combatContentID({ design, factionKey, level }); // validates
  return `${TEMPLATE_PREFIX}combat:${Number(design)}:${factionKey}:${Number(level)}`;
}

function combatGlobalTemplateID({ design, groupKey, level }) {
  combatGlobalContentID({ design, groupKey, level }); // validates
  return `${TEMPLATE_PREFIX}combatg:${Number(design)}:${groupKey}:${Number(level)}`;
}

function miningTemplateID({ template, level }) {
  miningContentID({ template, level }); // validates
  return `${TEMPLATE_PREFIX}mining:${Number(template)}:${Number(level)}`;
}

function isGenTemplateID(templateID) {
  return String(templateID || "").startsWith(TEMPLATE_PREFIX);
}

const DIGITS = /^(0|[1-9]\d*)$/;

/** What a gen: template ID names, or null when it is not a valid generated template ID. */
function parseTemplateID(templateID) {
  if (!isGenTemplateID(templateID)) return null;
  const parts = String(templateID).slice(TEMPLATE_PREFIX.length).split(":");
  try {
    if (parts[0] === "combat" && parts.length === 4 && DIGITS.test(parts[1]) && DIGITS.test(parts[3])) {
      const parsed = { kind: "combat", design: Number(parts[1]), factionKey: parts[2], level: Number(parts[3]) };
      combatContentID(parsed);
      return parsed;
    }
    if (parts[0] === "combatg" && parts.length === 4 && DIGITS.test(parts[1]) && DIGITS.test(parts[3])) {
      const parsed = { kind: "combatGlobal", design: Number(parts[1]), groupKey: parts[2], level: Number(parts[3]) };
      combatGlobalContentID(parsed);
      return parsed;
    }
    if (parts[0] === "mining" && parts.length === 3 && DIGITS.test(parts[1]) && DIGITS.test(parts[2])) {
      const parsed = { kind: "mining", template: Number(parts[1]), level: Number(parts[2]) };
      miningContentID(parsed);
      return parsed;
    }
  } catch (_error) {
    return null;
  }
  return null;
}

/** The site template of a generated mission (1:1), or null when the mission has no site (couriers, supply). */
function templateIDForContent(contentID) {
  const parsed = parseContentID(contentID);
  if (!parsed) return null;
  if (parsed.kind === "combat") return combatTemplateID(parsed);
  if (parsed.kind === "combatGlobal") return combatGlobalTemplateID(parsed);
  if (parsed.kind === "mining") return miningTemplateID(parsed);
  return null;
}

function contentIDForTemplate(templateID) {
  const parsed = parseTemplateID(templateID);
  if (!parsed) return null;
  if (parsed.kind === "combat") return combatContentID(parsed);
  if (parsed.kind === "combatGlobal") return combatGlobalContentID(parsed);
  return miningContentID(parsed);
}

module.exports = {
  LU_MIN,
  LU_MAX,
  PIRATE_FACTION_KEYS,
  PIRATE_FACTION_IDS,
  SMALL_BLOCK_MAX,
  COMBAT_MAX_DESIGNS,
  COMBAT_GLOBAL_GROUP_KEYS,
  COMBAT_GLOBAL_BASE,
  COMBAT_GLOBAL_MAX_DESIGNS,
  COMBAT_GLOBAL2_GROUP_KEYS,
  COMBAT_GLOBAL2_BASE,
  COMBAT_GLOBAL_ALL_GROUP_KEYS,
  MINING_MAX_TEMPLATES,
  MAX_LEVEL,
  TEMPLATE_PREFIX,
  combatContentID,
  combatGlobalContentID,
  combatGlobalTemplateID,
  miningContentID,
  supplyCategoryContentID,
  stationCourierContentID,
  courierJobContentID,
  parseContentID,
  combatTemplateID,
  miningTemplateID,
  isGenTemplateID,
  parseTemplateID,
  templateIDForContent,
  contentIDForTemplate,
};
