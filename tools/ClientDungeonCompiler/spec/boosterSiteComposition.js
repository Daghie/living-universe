"use strict";

// Documented facts for the booster (drug) production sites.
//
// The client record carries the exact layout, containers, sentry batteries and
// NPC anchors, and marks which anchors are deferred. What it does not carry is
// where a site spawns, what releases a deferred anchor, or which booster line
// a site belongs to; those are here.
//
// Sources (fetched 2026-09-04):
//   EVE University: Combat site (Chemical Labs section) - "The Production
//     Facility and digital sites spawns in null security space only, while all
//     other sites spawn in low security space", and "Even though the probe
//     scan window categorizes these as 'gas sites', they are actually combat
//     sites... you will need to hack containers using a Data Analyzer module".
//   Ataraxia Pharmacies Guide to Booster Production v1.2 - the eight booster
//     lines with their low-sec and null-sec regions and hot-spot
//     constellations, the per-site spawn counts, the reinforcement wave
//     ("triggered upon destruction of all initial hostiles"), and the loot
//     tiers per site type.
//   EVE Nomad: Explorer's Annex: Drug Production Facilities - the Production
//     Facility container mix and the sentry batteries.

const VERSION = 1;

const SOURCES = Object.freeze([
  { title: "EVE University: Combat site (Chemical Labs)", url: "https://wiki.eveuniversity.org/Combat_site" },
  { title: "Ataraxia Pharmacies Guide to Booster Production v1.2", url: "https://eve-files.com/media/corp/jowen/atap_booster_production_v1.2.pdf" },
  { title: "EVE Nomad: Explorer's Annex: Drug Production Facilities", url: "https://evenomad.com/drug-production-facilities/" },
]);

const ASSUMPTIONS = Object.freeze([
  "Chemical Labs, Gas Processing Sites and Distribution Bases spawn in low-security empire space; Production Facilities and the Digital complexes spawn in null-security space only.",
  "Each site belongs to one of the eight booster lines, which the site name states, and the client factionID agrees with the pirate faction that runs the line.",
  "A room's deferred anchors are the documented reinforcement wave, released when that room's initial hostiles are destroyed; the client marks the anchors but not the trigger.",
  "The Digital sites are five rooms behind acceleration gates, so each room's anchors arrive when the room is entered. The client carries the rooms and gates exactly; the room trigger is reconstructed.",
  "The probe scanner shows these as gas signatures (the Digital sites as combat), but they are combat and hacking sites and hold no harvestable gas; the pack keeps them in the combat_hacking family.",
  "Loot tiers follow the site type: synth from the labs and gas processing sites, standard and improved from the Distribution Bases, and standard through strong from the Production Facilities and Digital complexes. The exact drop tables are an engine contract.",
  "The pack asserts no region list. The sources give one, but the wiki disclaims it as incomplete and contradicts itself on which faction runs the Chemical Lab in which region, so the engine places a site by band and the region's own pirate faction.",
]);

// Site tier -> the security bands it spawns in, and its loot tier.
const TIERS = Object.freeze({
  chemical_lab: Object.freeze({
    label: "Chemical Lab",
    securityBands: Object.freeze(["lowsec"]),
    boosterTiers: Object.freeze(["synth"]),
    family: "booster_lab",
  }),
  gas_processing_site: Object.freeze({
    label: "Gas Processing Site",
    securityBands: Object.freeze(["lowsec"]),
    boosterTiers: Object.freeze(["synth"]),
    family: "booster_lab",
  }),
  distribution_base: Object.freeze({
    label: "Distribution Base",
    securityBands: Object.freeze(["lowsec"]),
    boosterTiers: Object.freeze(["synth", "standard", "improved"]),
    family: "booster_lab",
  }),
  production_facility: Object.freeze({
    label: "Production Facility",
    securityBands: Object.freeze(["nullsec"]),
    boosterTiers: Object.freeze(["synth", "standard", "improved", "strong"]),
    family: "booster_facility",
  }),
  digital_complex: Object.freeze({
    label: "Digital Complex",
    securityBands: Object.freeze(["nullsec"]),
    boosterTiers: Object.freeze(["standard", "improved", "strong"]),
    family: "booster_facility",
  }),
});

// The eight booster lines, by the corporation prefix in the site name.
const BOOSTER_LINES = Object.freeze([
  { key: "blue_pill", namePart: "H-PA Crew Blue Pill", factionKey: "guristas", digital: "Digital Plexus" },
  { key: "crash", namePart: "H-PA Crew Crash", factionKey: "guristas", digital: "Digital Convolution" },
  { key: "drop", namePart: "Core Runner Drop", factionKey: "serpentis", digital: "Digital Tessellation" },
  { key: "exile", namePart: "Core Runner Exile", factionKey: "serpentis", digital: "Digital Compound" },
  { key: "frentix", namePart: "PDW-09FX Frentix", factionKey: "sanshas", digital: "Digital Circuitry" },
  { key: "mindflood", namePart: "CHAIN Mindflood", factionKey: "blood", digital: "Digital Complex" },
  { key: "sooth_sayer", namePart: "Elohim Sooth Sayer", factionKey: "angels", digital: "Digital Network" },
  { key: "x_instinct", namePart: "Elohim X-Instinct", factionKey: "angels", digital: "Digital Matrix" },
]);

const SPAWN_QUERY_BY_FACTION = Object.freeze({
  angels: "angels_deadspace_pve",
  blood: "blood_deadspace_pve",
  guristas: "guristas_deadspace_pve",
  sanshas: "sanshas_deadspace_pve",
  serpentis: "serpentis_deadspace_pve",
});

const SOURCE_REF_KEYS = Object.freeze(["eveUniCombatSiteChemicalLabs", "ataraxiaBoosterProduction"]);

const HULL_CLASSES = Object.freeze(["frigate", "destroyer", "cruiser", "battlecruiser", "battleship"]);

// The Ataraxia production guide publishes count ranges by site and (for the
// Digital complexes) by room.  Keep those ranges as hull-sized groups instead
// of the old weighted guess; reconstructWave materializes one deterministic
// member of each published range while retaining the client anchors/triggers.
const RESEARCHED_WAVE_PROFILES = Object.freeze({
  chemical_lab: Object.freeze({
    initial: Object.freeze([
      Object.freeze({ hullClass: "battlecruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
    ]),
    reinforcement: Object.freeze([
      Object.freeze({ hullClass: "battlecruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([3, 4]) }),
    ]),
  }),
  gas_processing_site: Object.freeze({
    initial: Object.freeze([
      Object.freeze({ hullClass: "battlecruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
    ]),
    reinforcement: Object.freeze([
      Object.freeze({ hullClass: "battlecruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
    ]),
  }),
  distribution_base: Object.freeze({
    initial: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([3, 4]) }),
    ]),
    reinforcement: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([3, 4]) }),
    ]),
  }),
  production_facility: Object.freeze({
    initial: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([3, 4]) }),
    ]),
    reinforcement: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([3, 4]) }),
    ]),
  }),
  digital_complex: Object.freeze({
    stage1_entrance: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([2, 3]) }),
      Object.freeze({ hullClass: "battlecruiser", count: Object.freeze([7, 8]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([10, 12]) }),
      Object.freeze({ hullClass: "destroyer", count: Object.freeze([6, 7]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([8, 9]) }),
    ]),
    stage2a_educational: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "battlecruiser", count: Object.freeze([4, 5]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([5, 7]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([2, 3]) }),
    ]),
    stage2b_production: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([5, 6]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([2, 3]) }),
    ]),
    stage2b_reinforcement: Object.freeze([
      Object.freeze({ hullClass: "frigate", count: Object.freeze([4, 5]) }),
    ]),
    stage3_research: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([2, 3]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([2, 3]) }),
      Object.freeze({ hullClass: "destroyer", count: Object.freeze([2, 3]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([2, 3]) }),
    ]),
    stage3_reinforcement: Object.freeze([
      Object.freeze({ hullClass: "battleship", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "cruiser", count: Object.freeze([3, 4]) }),
      Object.freeze({ hullClass: "frigate", count: Object.freeze([6, 7]) }),
    ]),
  }),
});

// Retained as a compatibility export for callers that inspect the old profile
// shape. New builds use RESEARCHED_WAVE_PROFILES exclusively.
const WAVE_PROFILES = RESEARCHED_WAVE_PROFILES;

const CHANCE_GROUP_MIN_NPC_GROUPING_ID = null;
const CHANCE_GROUP_SPAWN_CHANCE = null;

function normalizeKey(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function unit(hash) {
  return (hash >>> 0) / 4294967296;
}

function pickWeighted(weights, hash) {
  const entries = Object.entries(weights || {}).filter(([hull, weight]) => HULL_CLASSES.includes(hull) && Number(weight) > 0);
  const total = entries.reduce((sum, [, weight]) => sum + Number(weight), 0);
  if (entries.length <= 0 || total <= 0) {
    return "cruiser";
  }
  let roll = unit(hash) * total;
  for (const [hull, weight] of entries) {
    roll -= Number(weight);
    if (roll < 0) {
      return hull;
    }
  }
  return entries[entries.length - 1][0];
}

function isChanceGroup() {
  return false;
}

function resolveTier(siteTier) {
  const tier = TIERS[normalizeKey(siteTier)];
  if (!tier) {
    throw new Error(`Unknown booster site tier: ${siteTier}`);
  }
  return tier;
}

function resolveSpawnQuery(factionKey) {
  return SPAWN_QUERY_BY_FACTION[normalizeKey(factionKey)] || "npc_hostiles";
}

function buildTemplateExtras(target) {
  const tier = resolveTier(target.siteTier);
  return {
    securityBands: [...tier.securityBands],
    securityBandSourceRefs: [...SOURCE_REF_KEYS],
    boosterLine: String(target.boosterLine || ""),
    boosterTiers: [...tier.boosterTiers],
  };
}

function resolveContainerProfile(typeName, siteTier) {
  const tier = resolveTier(siteTier);
  const name = normalizeKey(typeName);
  const highValue = /(science lab|research lab|prototype|backup array|novelty box|think tank|restricted)/.test(name);
  return {
    role: highValue ? "booster_research_container" : "booster_supply_container",
    lootProfile: "booster_site_loot",
    lootTags: highValue
      ? ["booster_bpc", "reaction_formula", "skillbook"]
      : ["booster_bpc", "booster_commodity", "reaction_formula"],
    boosterTiers: [...tier.boosterTiers],
  };
}

function buildObjectiveMarkers(siteTier) {
  const tier = resolveTier(siteTier);
  return [
    { role: "objective", label: `Hack the ${tier.label} containers`, key: "hack_booster_containers", icon: null, analyzer: "data" },
    { role: "task", label: "Defeat the site's defenders", key: "defeat_booster_defenders", icon: null, analyzer: null },
  ];
}

function buildLootProfiles(siteTier) {
  const tier = resolveTier(siteTier);
  return [
    {
      key: "booster_site_loot",
      label: `${tier.label} loot`,
      tags: ["booster_bpc", "booster_commodity", "reaction_formula"],
      notes: [`Booster blueprint copies and reaction formulas of the ${tier.boosterTiers.join(", ")} tier(s).`],
    },
  ];
}

function reconstructWave({ siteTier, groups, hashText, waveIndex, wave }) {
  const tierKey = normalizeKey(siteTier);
  const profile = WAVE_PROFILES[tierKey];
  if (!profile) {
    throw new Error(`No wave profile for booster site tier: ${siteTier}`);
  }
  const groupCount = Math.max(1, groups.length);
  const seedText = groups.map((group) => `${group.objectID}:${group.entityID}:${group.npcGroupingID}`).join("|");
  const waveKind = waveIndex === 1 ? "initial" : "reinforcement";
  let groupsProfile = profile[waveKind];
  if (tierKey === "digital_complex") {
    const stage = wave && wave.stageRole;
    const fallbackStage = {
      // The guide lists no separate reinforcement table for these two rooms;
      // preserve the documented room envelope until a direct run log exists.
      stage1_reinforcement: "stage1_entrance",
      stage2a_reinforcement: "stage2a_educational",
    }[stage];
    groupsProfile = profile[stage || "stage1_entrance"] || profile[fallbackStage] || profile.stage1_entrance;
  }
  if (!Array.isArray(groupsProfile) || groupsProfile.length <= 0) {
    throw new Error(`No researched wave profile for booster site tier ${siteTier} (${waveKind})`);
  }
  const ships = [];
  groupsProfile.forEach((entry, entryIndex) => {
    const [minimum, maximum] = entry.count;
    const count = minimum + (unit(hashText(`count:${tierKey}:${waveIndex}:${entryIndex}:${seedText}`)) * (maximum - minimum + 1) | 0);
    for (let index = 0; index < count; index += 1) {
      ships.push({ hullClass: entry.hullClass, commander: false });
    }
  });
  return groups.map((group, groupIndex) => ({
    group,
    ships: ships.filter((_, index) => index % groupCount === groupIndex),
  }));
}

module.exports = {
  ASSUMPTIONS,
  BOOSTER_LINES,
  CHANCE_GROUP_MIN_NPC_GROUPING_ID,
  CHANCE_GROUP_SPAWN_CHANCE,
  HULL_CLASSES,
  SOURCES,
  SOURCE_REF_KEYS,
  SPAWN_QUERY_BY_FACTION,
  TIERS,
  VERSION,
  RESEARCHED_WAVE_PROFILES,
  WAVE_PROFILES,
  buildLootProfiles,
  buildObjectiveMarkers,
  buildTemplateExtras,
  isChanceGroup,
  reconstructWave,
  resolveContainerProfile,
  resolveSpawnQuery,
  resolveTier,
};
