"use strict";

// Documented facts for the pirate relic and data cosmic signatures.
//
// Unlike the combat families there is no NPC composition to reconstruct: the
// Odyssey expansion (4 June 2013) removed every NPC spawn from relic and data
// sites, and the client records carry no entity anchors. What this spec holds
// instead is the tier-to-security mapping, which the site's name states and
// the client record does not, and the container role names.
//
// Sources (fetched 2026-09-04):
//   EVE University: Relic and data sites - the naming convention table
//     (Crumbling/Local high-sec, Decayed/Regional low-sec, Ruined/Central
//     null-sec and wormholes) and "the (Faction) in the above site and
//     container names will be the local pirate group for each region".
//   EVE University: List of data and relic sites - the suffix list per tier.
//   EVE Online: Odyssey patch notes - "Salvaging sites have been removed",
//     "Magnetometric signatures are now called Relic Site".
//   EVE Online: Revenant expansion notes (12 November 2024) - "4 new relic
//     sites have been added in rogue drone nullsec".

const VERSION = 1;

const SOURCES = Object.freeze([
  { title: "EVE University: Relic and data sites", url: "https://wiki.eveuniversity.org/Relic_and_data_sites" },
  { title: "EVE University: List of data and relic sites", url: "https://wiki.eveuniversity.org/List_of_data_and_relic_sites" },
  { title: "EVE Online: Odyssey patch notes (salvaging sites removed, NPCs removed from data and relic sites)", url: "https://www.eveonline.com/news/view/patch-notes-for" },
  { title: "EVE Online: Revenant expansion notes (rogue drone relic sites)", url: "https://www.eveonline.com/news/view/revenant-expansion-notes" },
]);

const ASSUMPTIONS = Object.freeze([
  "A site's security band is its name tier: Crumbling and Local are high-sec, Decayed and Regional are low-sec, Ruined and Central are null-sec and wormhole classes 1 to 3 including shattered systems.",
  "These sites hold no NPCs. Odyssey removed every spawn from relic and data sites and the client records carry no entity anchors, so the compiler produces no encounter plan and the site is finished when its containers are resolved.",
  "The faction in a site's name is the region's local pirate group, which the engine's local pirate faction rule already enforces; the pack asserts no region list of its own.",
  "The four Ruined Rogue Drone relic sites belong to the same Ruined tier and reach the eight drone regions through the same local faction rule, plus wormhole classes 1 to 3.",
  "Sites are open space, not gated deadspace, so the whole layout materializes on one grid.",
  "Container roles come from the client type name (Debris, Rubble, Remains, Ruins for relic; Info Shard, Databank and the rest for data); the loot itself is an engine contract.",
]);

// Tier -> the bands the site spawns in. The wormhole band is carried alongside
// the wormhole classes below, because wormhole space is its own band here.
const SECURITY_BANDS_BY_TIER = Object.freeze({
  crumbling: Object.freeze(["highsec"]),
  local: Object.freeze(["highsec"]),
  decayed: Object.freeze(["lowsec"]),
  regional: Object.freeze(["lowsec"]),
  ruined: Object.freeze(["nullsec", "wormhole"]),
  central: Object.freeze(["nullsec", "wormhole"]),
});

// Only the null-sec tier reaches wormhole space, and only its low classes.
const WORMHOLE_CLASSES_BY_TIER = Object.freeze({
  ruined: Object.freeze([1, 2, 3]),
  central: Object.freeze([1, 2, 3]),
});

const SOURCE_REF_KEYS = Object.freeze([
  "eveUniRelicAndDataSites",
  "eveUniListOfDataAndRelicSites",
]);

// Client container type names, by the difficulty word each family uses.
const RELIC_CONTAINER_ROLE_BY_WORD = Object.freeze({
  debris: "relic_debris",
  rubble: "relic_rubble",
  remains: "relic_remains",
  ruins: "relic_ruins",
});

const DATA_CONTAINER_ROLE_BY_WORD = Object.freeze({
  "info shard": "data_info_shard",
  "com tower": "data_com_tower",
  "data cache": "data_cache",
  databank: "data_databank",
  mainframe: "data_mainframe",
  "storage unit": "data_storage_unit",
});

function normalizeKey(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

function resolveSecurityBands(siteTier) {
  const tier = normalizeKey(siteTier);
  const bands = SECURITY_BANDS_BY_TIER[tier];
  if (!bands) {
    throw new Error(`No documented security band for exploration tier "${siteTier}"`);
  }
  return [...bands];
}

function resolveWormholeClasses(siteTier) {
  const tier = normalizeKey(siteTier);
  const classes = WORMHOLE_CLASSES_BY_TIER[tier];
  return classes ? [...classes] : null;
}

function buildTemplateExtras(target, siteKind) {
  const tier = normalizeKey(target && target.siteTier);
  const wormholeClasses = resolveWormholeClasses(tier);
  return {
    securityBands: resolveSecurityBands(tier),
    securityBandSourceRefs: [...SOURCE_REF_KEYS],
    explorationSiteKind: siteKind,
    ...(wormholeClasses
      ? { wormholeClasses, wormholeShatteredAlso: true }
      : {}),
  };
}

function resolveContainerRole(typeName, siteKind) {
  const name = normalizeKey(typeName);
  const table = siteKind === "relic" ? RELIC_CONTAINER_ROLE_BY_WORD : DATA_CONTAINER_ROLE_BY_WORD;
  for (const [word, role] of Object.entries(table)) {
    if (name.includes(word)) {
      return role;
    }
  }
  return siteKind === "relic" ? "relic_container" : "data_container";
}

function buildObjectiveMarkers(siteKind, siteTier) {
  const analyzer = siteKind === "relic" ? "relic" : "data";
  return [
    {
      role: "objective",
      label: siteKind === "relic" ? "Analyze the relic containers" : "Hack the data containers",
      key: siteKind === "relic" ? "analyze_relic_containers" : "hack_data_containers",
      icon: null,
      analyzer,
      siteTier: normalizeKey(siteTier),
    },
    {
      role: "task",
      label: siteKind === "relic" ? "Recover salvage materials" : "Recover datacores and decryptors",
      key: siteKind === "relic" ? "recover_salvage_materials" : "recover_datacores",
      icon: null,
      analyzer,
    },
  ];
}

// The shared compiler asks a composition spec for these; these sites have no
// NPCs, so nothing is ever reconstructed.
const CHANCE_GROUP_MIN_NPC_GROUPING_ID = null;
const CHANCE_GROUP_SPAWN_CHANCE = null;

function isChanceGroup() {
  return false;
}

function reconstructWave() {
  return [];
}

module.exports = {
  ASSUMPTIONS,
  CHANCE_GROUP_MIN_NPC_GROUPING_ID,
  CHANCE_GROUP_SPAWN_CHANCE,
  DATA_CONTAINER_ROLE_BY_WORD,
  RELIC_CONTAINER_ROLE_BY_WORD,
  SECURITY_BANDS_BY_TIER,
  SOURCES,
  SOURCE_REF_KEYS,
  VERSION,
  WORMHOLE_CLASSES_BY_TIER,
  buildObjectiveMarkers,
  buildTemplateExtras,
  isChanceGroup,
  reconstructWave,
  resolveContainerRole,
  resolveSecurityBands,
  resolveWormholeClasses,
};
