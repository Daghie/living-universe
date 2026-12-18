"use strict";

// +510 global combat missions (owner GO 2 Dec 2026): the fixed ID plan, without a catalog.
//
// The content registration and its fallback shells must resolve the whole plan even when
// generated/combat-global.json is missing or broken, so the plan cannot live in the builder that
// reads reference data. It is pure constants here; tools/lu-mission-builder/buildCombatGlobal.js
// builds the catalog from the same plan and asserts its base/job indices against combatDesigns.js.
//
// ID: base + design*100 + group*10 + level, design = baseIndex*3 + jobIndex (base 0-12,
// jobs clear/destroy/recover in combatDesigns.JOBS order). Block 2 (base 910400000) holds the nine
// original groups; block 3 (base 910500000) holds the four non-Amarra deserter groups. A group gets
// five base designs, so 5 x 3 jobs = 15 missions per level it runs. Levels per group follow plan 11
// section 3: Mordu/Mercs/Deserters/EoM L1-5, Clones L1-3, Incursion L2-5, Trig/Sleepers L3-5,
// Drifters L5 (block 2: 4 x 75 + 45 + 60 + 45 + 45 + 15 = 510), and every block-3 group L1-5
// (4 x 75 = 300). 510 + 300 = 810.
//
// An ID is never reused: changing a group's base set or levels needs a new block, never a remap.

const { COMBAT_GLOBAL_ALL_GROUP_KEYS, combatGlobalContentID, combatGlobalTemplateID } = require("./contentIds");

const LEVELS = Object.freeze([1, 2, 3, 4, 5]);
const JOBS = Object.freeze(["clear", "destroy", "recover"]);

// The base design indices of combatDesigns.DESIGNS, five per group, chosen for the group's fiction.
// Their keys are asserted by the builder, not stored here (this file must not read tools/).
// Variety batch (12 Dec 2026): each group also runs the later bases that fit its story (8 = mining colony, 13 beacon race,
// 14 siege battery, 15 blood pit, 16 black market, 18 derelict lab, 19 ransom hulk, 20 stolen armory, 21 cult sanctum;
// 17 drone hive is pirate-block only). Appended after the original five, so every earlier ID and chain keeps its meaning.
// The host pirate of a group must run the base (combatDesigns `factions`); the builder fails otherwise.
const GROUP_BASE_INDEXES = Object.freeze({
  mordu: Object.freeze([3, 5, 4, 0, 7, 8, 13, 14, 16, 19, 20]), // hiddenShipyard, commandRelay, convoyAmbush, listeningPost, gateCamp
  mercs: Object.freeze([4, 2, 1, 7, 10, 8, 13, 14, 15, 16, 18, 19, 20]), // convoyAmbush, smugglerWaystation, supplyCacheRaid, gateCamp, wreckYard
  deserters: Object.freeze([5, 1, 0, 9, 11, 8, 20]), // commandRelay, supplyCacheRaid, listeningPost, slaverCompound, fuelDepot
  eom: Object.freeze([9, 6, 5, 12, 0, 14, 15, 18, 21]), // slaverCompound, boosterLab, commandRelay, asteroidHideout, listeningPost
  clones: Object.freeze([6, 3, 2, 1, 10, 13, 16, 18, 19]), // boosterLab, hiddenShipyard, smugglerWaystation, supplyCacheRaid, wreckYard
  incursion: Object.freeze([5, 7, 0, 1, 9, 13, 14, 15, 18, 21]), // commandRelay, gateCamp, listeningPost, supplyCacheRaid, slaverCompound
  trig: Object.freeze([12, 3, 6, 5, 10, 13, 14, 18]), // asteroidHideout, hiddenShipyard, boosterLab, commandRelay, wreckYard
  sleepers: Object.freeze([12, 10, 3, 7, 0, 18]), // asteroidHideout, wreckYard, hiddenShipyard, gateCamp, listeningPost
  drifters: Object.freeze([12, 10, 5, 3, 7]), // asteroidHideout, wreckYard, commandRelay, hiddenShipyard, gateCamp
  // Block 3 (5 Dec 2026): the four non-Amarra deserter groups run the same five bases as the Amarr
  // group in block 2, so their sites copy the same proven block-1 designs.
  caldari_deserters: Object.freeze([5, 1, 0, 9, 11, 8, 20]), // commandRelay, supplyCacheRaid, listeningPost, slaverCompound, fuelDepot
  minmatar_deserters: Object.freeze([5, 1, 0, 9, 11, 8, 20]),
  gallente_deserters: Object.freeze([5, 1, 0, 9, 11, 8, 20]),
  renegades: Object.freeze([5, 1, 0, 9, 11, 13, 16, 19, 20]),
});

const GROUP_LEVELS = Object.freeze({
  mordu: Object.freeze([1, 2, 3, 4, 5]),
  mercs: Object.freeze([1, 2, 3, 4, 5]),
  deserters: Object.freeze([1, 2, 3, 4, 5]),
  eom: Object.freeze([1, 2, 3, 4, 5]),
  clones: Object.freeze([1, 2, 3]),
  incursion: Object.freeze([2, 3, 4, 5]),
  trig: Object.freeze([3, 4, 5]),
  sleepers: Object.freeze([3, 4, 5]),
  drifters: Object.freeze([5]),
  caldari_deserters: Object.freeze([1, 2, 3, 4, 5]),
  minmatar_deserters: Object.freeze([1, 2, 3, 4, 5]),
  gallente_deserters: Object.freeze([1, 2, 3, 4, 5]),
  renegades: Object.freeze([1, 2, 3, 4, 5]),
});

// Every mission of the plan, in group/level/base/job order:
// { design, groupKey, level, baseIndex, job, contentID, templateID }.
function plannedMissions() {
  const rows = [];
  for (const groupKey of COMBAT_GLOBAL_ALL_GROUP_KEYS) {
    for (const level of GROUP_LEVELS[groupKey]) {
      for (const baseIndex of GROUP_BASE_INDEXES[groupKey]) {
        JOBS.forEach((job, jobIndex) => {
          const design = baseIndex * JOBS.length + jobIndex;
          const ids = { design, groupKey, level };
          rows.push({ design, groupKey, level, baseIndex, job, contentID: combatGlobalContentID(ids),
            templateID: combatGlobalTemplateID(ids) });
        });
      }
    }
  }
  return rows;
}

// Content IDs of the plan; the fallback shells and the count pin both use this list.
function plannedContentIDs() {
  return plannedMissions().map((row) => row.contentID);
}

// The planned row a (design, group, level) template names, or null.
function plannedMission({ design, groupKey, level }) {
  const baseIndex = Math.floor(Number(design) / JOBS.length);
  const job = JOBS[Number(design) % JOBS.length];
  if (!job || !(GROUP_BASE_INDEXES[groupKey] || []).includes(baseIndex) ||
      !(GROUP_LEVELS[groupKey] || []).includes(Number(level))) return null;
  return { design: Number(design), groupKey, level: Number(level), baseIndex, job };
}

module.exports = { LEVELS, JOBS, GROUP_BASE_INDEXES, GROUP_LEVELS, plannedMissions, plannedContentIDs, plannedMission };
