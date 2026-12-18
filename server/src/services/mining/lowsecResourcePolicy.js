"use strict";
// One effective resource policy for ordinary belts, ordinary ore anomalies, the moon ore
// fields and NPC mission planning. Highsec keeps the four basic ore families; Omber, Kernite
// and the mid families move into lowsec; the advanced families and every R4-R64 moon family
// concentrate in the lowsec systems the corridor authority admits; nullsec keeps what it
// has. Pure data and arithmetic: the runtime resolver at the bottom is the only part that
// touches world data, and it is injected. See docs/LOWSEC-RESOURCE-POLICY.md.
const path = require("path");
const corridors = require(path.join(__dirname, "../../space/npc/ambientTraffic/livingLowsecCorridors"));

const moonBelts = require("../../_secondary/moonBeltPolicy");
const POLICY_VERSION = 3;
// Base, II-Grade and III-Grade are what belts spawn; IV-Grade variants stay recognised
// as their family for filtering but are never added by enrichment.
const BELT_VARIANT_COUNT = 3;
const BANDS = Object.freeze({ HIGHSEC: "highsec", LOWSEC: "lowsec", CORRIDOR: "corridor", NULLSEC: "nullsec" });
const TIERS = Object.freeze({ BASIC: "basic", PROGRESSION: "progression", ADVANCED: "advanced", DEEP: "deep" });

// Base, II-Grade, III-Grade and IV-Grade variants of each ore family, verified against the
// build 3396210 item types. Compressed variants are cargo, not rocks, and are deliberately absent.
const FAMILIES = Object.freeze({
  Veldspar: Object.freeze({ tier: TIERS.BASIC, typeIDs: Object.freeze([1230, 17470, 17471, 46689]) }),
  Scordite: Object.freeze({ tier: TIERS.BASIC, typeIDs: Object.freeze([1228, 17463, 17464, 46687]) }),
  Pyroxeres: Object.freeze({ tier: TIERS.BASIC, typeIDs: Object.freeze([1224, 17459, 17460, 46686]) }),
  Plagioclase: Object.freeze({ tier: TIERS.BASIC, typeIDs: Object.freeze([18, 17455, 17456, 46685]) }),
  Omber: Object.freeze({ tier: TIERS.PROGRESSION, typeIDs: Object.freeze([1227, 17867, 17868, 46684]) }),
  Kernite: Object.freeze({ tier: TIERS.PROGRESSION, typeIDs: Object.freeze([20, 17452, 17453, 46683]) }),
  Jaspet: Object.freeze({ tier: TIERS.PROGRESSION, typeIDs: Object.freeze([1226, 17448, 17449, 46682]) }),
  Hemorphite: Object.freeze({ tier: TIERS.PROGRESSION, typeIDs: Object.freeze([1231, 17444, 17445, 46681]) }),
  Hedbergite: Object.freeze({ tier: TIERS.PROGRESSION, typeIDs: Object.freeze([21, 17440, 17441, 46680]) }),
  Gneiss: Object.freeze({ tier: TIERS.ADVANCED, typeIDs: Object.freeze([1229, 17865, 17866, 46679]) }),
  "Dark Ochre": Object.freeze({ tier: TIERS.ADVANCED, typeIDs: Object.freeze([1232, 17436, 17437, 46675]) }),
  Spodumain: Object.freeze({ tier: TIERS.ADVANCED, typeIDs: Object.freeze([19, 17466, 17467, 46688]) }),
  Crokite: Object.freeze({ tier: TIERS.ADVANCED, typeIDs: Object.freeze([1225, 17432, 17433, 46677]) }),
  Bistot: Object.freeze({ tier: TIERS.DEEP, typeIDs: Object.freeze([1223, 17428, 17429, 46676]) }),
  Arkonor: Object.freeze({ tier: TIERS.DEEP, typeIDs: Object.freeze([22, 17425, 17426, 46678]) }),
  Mercoxit: Object.freeze({ tier: TIERS.DEEP, typeIDs: Object.freeze([11396, 17869, 17870]) }),
});

// The ore type IDs a belt can ever carry: the first BELT_VARIANT_COUNT grades of each family.
// IV-Grade variants are recognised above but never spawned, so a demand for one can never be
// fulfilled. Built once at load; the lookup is a Set hit.
const SPAWNABLE_ORE_TYPE_IDS = new Set(Object.values(FAMILIES).flatMap(f => f.typeIDs.slice(0, BELT_VARIANT_COUNT)));
function isSpawnableOre(typeID) { return SPAWNABLE_ORE_TYPE_IDS.has(Number(typeID)) || Boolean(moonBelts.ore(typeID)); }

const FAMILY_NAMES_BY_TIER = Object.freeze(Object.fromEntries(Object.values(TIERS).map(tier =>
  [tier, Object.freeze(Object.keys(FAMILIES).filter(name => FAMILIES[name].tier === tier))])));
const FAMILY_BY_TYPE_ID = new Map();
for (const [name, family] of Object.entries(FAMILIES)) for (const typeID of family.typeIDs) FAMILY_BY_TYPE_ID.set(typeID, name);

// Which families a belt in each band may contain. null means the band is not policed and
// keeps its static assignments and existing enrichment untouched.
const BELT_FAMILIES_BY_BAND = Object.freeze({
  [BANDS.HIGHSEC]: FAMILY_NAMES_BY_TIER.basic,
  [BANDS.LOWSEC]: Object.freeze([...FAMILY_NAMES_BY_TIER.basic, ...FAMILY_NAMES_BY_TIER.progression]),
  [BANDS.CORRIDOR]: Object.freeze([...FAMILY_NAMES_BY_TIER.basic, ...FAMILY_NAMES_BY_TIER.progression, ...FAMILY_NAMES_BY_TIER.advanced, "Mercoxit"]),
  [BANDS.NULLSEC]: null,
});

// Which families enrichment may add. Corridor systems are always enriched so the advanced
// deposits actually appear there; the other bands keep the existing "thin pool" trigger.
const ENRICHMENT_BY_BAND = Object.freeze({
  [BANDS.HIGHSEC]: Object.freeze({ families: FAMILY_NAMES_BY_TIER.basic, always: false }),
  [BANDS.LOWSEC]: Object.freeze({ families: Object.freeze(["Omber", "Kernite"]), always: false }),
  [BANDS.CORRIDOR]: Object.freeze({ families: Object.freeze([...FAMILY_NAMES_BY_TIER.progression, ...FAMILY_NAMES_BY_TIER.advanced, "Mercoxit"]), always: true }),
  [BANDS.NULLSEC]: null,
});

// Draft (owner decides): livingEconomyEmpireDeepOresEnabled (off) also puts Arkonor and
// Bistot in corridor belts, so the empires it admits to them can find them there. Off, the
// two tables above are the whole answer, unchanged; anomalies and the other bands never change.
const CORRIDOR_DEEP_FAMILIES = Object.freeze(["Arkonor", "Bistot"]);
const CORRIDOR_BELT_FAMILIES_WITH_DEEP = Object.freeze([...BELT_FAMILIES_BY_BAND[BANDS.CORRIDOR], ...CORRIDOR_DEEP_FAMILIES]);
const CORRIDOR_ENRICHMENT_WITH_DEEP = Object.freeze({ families: Object.freeze([...ENRICHMENT_BY_BAND[BANDS.CORRIDOR].families,
  ...CORRIDOR_DEEP_FAMILIES]), always: true });
let subsystemGates = null;
function corridorDeepOres(band) {
  if (band !== BANDS.CORRIDOR) return false;
  if (!subsystemGates) subsystemGates = require("../../config/subsystemGates");
  return subsystemGates.isEnabled("livingEconomy.empireDeepOres");
}

function anomaly(sourceDungeonID, expectedName, families, weight = 1, options = {}) {
  return Object.freeze({ sourceDungeonID, templateID: `client-dungeon:${sourceDungeonID}`, expectedName,
    families: Object.freeze(families), weight,
    // W52/R39: an entry may spawn in a band without advertising its families there. anomalyFamilies() feeds
    // describeSystemResources.anomalyTypeIDs, every planner's source list; the Remnant site holds no Veldspar,
    // so advertising its documented family made every band a phantom Veldspar source and a booked duty wing
    // could not claim the order (NO_SUPPLIED_MINER_AND_ESCORT). All three Remnant entries pass
    // advertise: false (W52 for low-sec/corridor, R39 for highsec). Spawn catalog, weight and site content
    // are unchanged.
    advertise: options.advertise !== false });
}

// Owner ore numbers (28 Nov 2026). Asteroid Belt Remnants (client dungeon 5641) used to be one of five equal
// highsec anomalies (a 20% pick per slot); 0.08 against four weight-1 rivals is a 1.96% pick, 1/10 of that.
// The site now carries the rarest ores (e163cc75b, _secondary/beltRemnantSite.js MIX: Mercoxit, Arkonor,
// Bistot and R32/R64 moon ores, no Veldspar in any tier). Advertising the rare set made every hs/ls/corridor
// system an R32/R64 source, while a low-sec moon belt never holds R32 (moonBeltPolicy: lowsec and corridor
// hold R64 only), so an R32 idle target was always false and its pass launched nothing (RV2 F1, 171e56a0f).
// RV2 F1's answer, advertising Veldspar instead, was a false target too: the MIX holds no Veldspar, so a
// Veldspar order could be planned to an anomaly 5641 site that can never supply it (W52's DutyStop row:
// NO_SUPPLIED_MINER_AND_ESCORT). W52 made the low-sec and corridor entries spawn-only; R39 (1 Dec) covers
// highsec too: NO band advertises a family from anomaly 5641. Every entry keeps its site, weight and content;
// `families` stays as the spawn entry's documented (wiki Veldspar) family only, never a planner source.
// Discovery reads the site's patched resourceComposition, not this catalog.
const REMNANT_FAMILIES = ["Veldspar"];
const BELT_REMNANT_WEIGHT = 0.08;
// Coord decision 28 Nov (owner may veto): low-sec gets Remnants at the same ~1.9% per slot: 0.155 / (8 + 0.155) in lowsec,
// 0.33 / (17 + 0.33) in the corridor tier.
const BELT_REMNANT_WEIGHT_LOWSEC = 0.155;
const BELT_REMNANT_WEIGHT_CORRIDOR = 0.33;

// Owner ore numbers: Bistot, Arkonor and Mercoxit in about one in four ORDINARY lowsec belts (corridor
// belts keep their own, richer rule above). One deterministic roll per belt, taken from the belt ID, so it never
// touches a belt's random stream (rock order and geometry stay as they were) and a survey replays it exactly.
const LOWSEC_DEEP_BELT_CHANCE = 0.25;
const LOWSEC_DEEP_FAMILY_ODDS = Object.freeze([["Bistot", 0.45], ["Arkonor", 0.35], ["Mercoxit", 0.2]]);
function beltRoll(beltID, salt) {
  let value = 2166136261;
  for (const char of `lowsec-deep:${beltID}:${salt}`) { value ^= char.charCodeAt(0); value = Math.imul(value, 16777619); }
  value ^= value >>> 16; value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15; value = Math.imul(value, 0x846ca68b);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
}
// The one deep family an ordinary lowsec belt adds to its pool, or null. Same switch as the corridor deep ores.
function lowsecDeepOresOn() {
  if (!subsystemGates) subsystemGates = require("../../config/subsystemGates");
  return subsystemGates.isEnabled("livingEconomy.empireDeepOres");
}
function lowsecDeepFamilyForBelt(beltID, band) {
  if (band !== BANDS.LOWSEC) return null;
  if (!lowsecDeepOresOn()) return null;
  if (!(beltRoll(beltID, "presence") < LOWSEC_DEEP_BELT_CHANCE)) return null;
  const pick = beltRoll(beltID, "family");
  let sum = 0;
  for (const [family, odds] of LOWSEC_DEEP_FAMILY_ODDS) { sum += odds; if (pick < sum) return family; }
  return LOWSEC_DEEP_FAMILY_ODDS.at(-1)[0];
}

// Ordinary ore anomaly templates from the official ore pack, by band. Every entry names
// the families it carries so the effective resource index can advertise them; the Belt
// Remnants are the one exception (see REMNANT_FAMILIES).
const ANOMALY_CATALOG_BY_BAND = Object.freeze({
  [BANDS.HIGHSEC]: Object.freeze([
    anomaly(12982, "Large Veldspar Deposit", ["Veldspar", "Scordite", "Plagioclase"]),
    anomaly(12245, "Small Veldspar Deposit", ["Veldspar"]),
    anomaly(10778, "Veldspar Deposit", ["Veldspar", "Scordite", "Plagioclase"]),
    anomaly(13440, "Veldspar Deposit", ["Veldspar", "Scordite", "Plagioclase"]),
    anomaly(5641, "Asteroid Belt Remnants", REMNANT_FAMILIES, BELT_REMNANT_WEIGHT, { advertise: false }),
  ]),
  [BANDS.LOWSEC]: Object.freeze([
    anomaly(1345, "Small Omber Deposit", ["Omber"]),
    anomaly(1349, "Average Omber Deposit", ["Omber"]),
    anomaly(1413, "Large Omber Deposit", ["Omber"]),
    anomaly(1347, "Small Kernite and Omber Deposit", ["Kernite", "Omber"]),
    anomaly(1448, "Average Kernite and Omber Deposit", ["Kernite", "Omber"]),
    anomaly(1456, "Large Kernite and Omber Deposit", ["Kernite", "Omber"]),
    anomaly(1458, "Small Jaspet, Kernite and Omber Deposit", ["Jaspet", "Kernite", "Omber"]),
    anomaly(1457, "Average Jaspet, Kernite and Omber Deposit", ["Jaspet", "Kernite", "Omber"]),
    anomaly(5641, "Asteroid Belt Remnants", REMNANT_FAMILIES, BELT_REMNANT_WEIGHT_LOWSEC, { advertise: false }),
  ]),
  [BANDS.CORRIDOR]: Object.freeze([
    anomaly(1466, "Average Jaspet Deposit", ["Jaspet"]),
    anomaly(1464, "Small Gneiss Deposit", ["Gneiss"]),
    anomaly(1465, "Average Gneiss Deposit", ["Gneiss"]),
    anomaly(1482, "Large Gneiss Deposit", ["Gneiss"]),
    anomaly(1499, "Small Dark Ochre and Gneiss Deposit", ["Dark Ochre", "Gneiss"]),
    anomaly(1505, "Average Dark Ochre and Gneiss Deposit", ["Dark Ochre", "Gneiss"]),
    anomaly(1521, "Large Dark Ochre and Gneiss Deposit", ["Dark Ochre", "Gneiss"]),
    anomaly(1540, "Small Crokite and Dark Ochre Deposit", ["Crokite", "Dark Ochre"]),
    anomaly(1527, "Average Crokite and Dark Ochre Deposit", ["Crokite", "Dark Ochre"]),
    anomaly(1533, "Small Crokite, Dark Ochre and Gneiss Deposit", ["Crokite", "Dark Ochre", "Gneiss"]),
    anomaly(1555, "Large Crokite, Dark Ochre and Gneiss Deposit", ["Crokite", "Dark Ochre", "Gneiss"]),
    anomaly(1348, "Small Hedbergite, Hemorphite and Jaspet Deposit", ["Hedbergite", "Hemorphite", "Jaspet"]),
    anomaly(1344, "Average Hedbergite, Hemorphite and Jaspet Deposit", ["Hedbergite", "Hemorphite", "Jaspet"]),
    anomaly(1350, "Large Hedbergite, Hemorphite and Jaspet Deposit", ["Hedbergite", "Hemorphite", "Jaspet"]),
    anomaly(1412, "Small Hemorphite, Jaspet and Kernite Deposit", ["Hemorphite", "Jaspet", "Kernite"]),
    anomaly(1439, "Average Hemorphite, Jaspet and Kernite Deposit", ["Hemorphite", "Jaspet", "Kernite"]),
    anomaly(1443, "Large Hemorphite, Jaspet and Kernite Deposit", ["Hemorphite", "Jaspet", "Kernite"]),
    anomaly(5641, "Asteroid Belt Remnants", REMNANT_FAMILIES, BELT_REMNANT_WEIGHT_CORRIDOR, { advertise: false }),
  ]),
  [BANDS.NULLSEC]: Object.freeze([
    anomaly(1565, "Small Arkonor and Bistot Deposit", ["Arkonor", "Bistot"]),
    anomaly(1455, "Medium Arkonor and Bistot Deposit", ["Arkonor", "Bistot"]),
    anomaly(1564, "Average Arkonor and Bistot Deposit", ["Arkonor", "Bistot"]),
    anomaly(1562, "Large Arkonor and Bistot Deposit", ["Arkonor", "Bistot"]),
    anomaly(1558, "Small Bistot Deposit", ["Bistot"]),
    anomaly(1563, "Average Bistot Deposit", ["Bistot"]),
    anomaly(1559, "Large Bistot Deposit", ["Bistot"]),
  ]),
});

// The five moon ore families as warpable anomalies. Concept and default site shape follow
// Delta0070's moon-ore anomaly patch as repackaged in MoonOreAnomalies v0.12.8-v1 (see
// docs/LOWSEC-RESOURCE-POLICY.md for provenance). Identities are Living Universe's own:
// no client dungeon is taken over. Type IDs match moonCompositionPackGenerator.MOON_ORES_BY_TIER.
const MOON_TEMPLATE_ID_PREFIX = "living-universe:moon-ore:";
const MOON_FAMILIES = Object.freeze([
  Object.freeze({ key: "r4", tier: "R4", name: "R4 Moon Ore Field", typeIDs: Object.freeze([45490, 45491, 45492, 45493]),
    rocksPerOre: 4, quantityPerRock: 4000, weight: 16, difficulty: 3 }),
  Object.freeze({ key: "r8", tier: "R8", name: "R8 Moon Ore Field", typeIDs: Object.freeze([45494, 45495, 45496, 45497]),
    rocksPerOre: 4, quantityPerRock: 3500, weight: 8, difficulty: 3 }),
  Object.freeze({ key: "r16", tier: "R16", name: "R16 Moon Ore Field", typeIDs: Object.freeze([45498, 45499, 45500, 45501]),
    rocksPerOre: 4, quantityPerRock: 3000, weight: 4, difficulty: 4 }),
  Object.freeze({ key: "r32", tier: "R32", name: "R32 Moon Ore Field", typeIDs: Object.freeze([45502, 45503, 45504, 45506]),
    rocksPerOre: 4, quantityPerRock: 2500, weight: 2, difficulty: 4 }),
  Object.freeze({ key: "r64", tier: "R64", name: "R64 Moon Ore Field", typeIDs: Object.freeze([45510, 45511, 45512, 45513]),
    rocksPerOre: 4, quantityPerRock: 2000, weight: 1, difficulty: 5 }),
]);
const MOON_SPAWN_FAMILY = "moon_ore";
const MOON_TYPE_IDS = moonBelts.TYPE_IDS;

function moonTemplateID(family) {
  return `${MOON_TEMPLATE_ID_PREFIX}${family.key}:v1`;
}

function familyForTypeID(typeID) {
  return FAMILY_BY_TYPE_ID.get(Number(typeID)) || null;
}

function allowedFamilies(band) {
  if (corridorDeepOres(band)) return CORRIDOR_BELT_FAMILIES_WITH_DEEP;
  return BELT_FAMILIES_BY_BAND[band] === undefined ? null : BELT_FAMILIES_BY_BAND[band];
}

function isTypeAllowedInBand(typeID, band) {
  const families = allowedFamilies(band);
  if (!families) return true;
  const family = familyForTypeID(typeID);
  return family ? families.includes(family) : false;
}

// Rows carry typeID; anything not a known family (a new ore, a moon rock) is kept only where
// the band is not policed, because a belt policy that admits the unknown cannot be audited.
function filterOrePool(rows, band) {
  if (!allowedFamilies(band)) return [...rows];
  return rows.filter(row => isTypeAllowedInBand(row && row.typeID, band));
}

function enrichmentPlan(band) {
  const plan = corridorDeepOres(band) ? CORRIDOR_ENRICHMENT_WITH_DEEP : ENRICHMENT_BY_BAND[band];
  if (!plan) return null;
  return { always: plan.always, candidates: plan.families.flatMap(familyName =>
    FAMILIES[familyName].typeIDs.slice(0, BELT_VARIANT_COUNT).map(typeID => ({ familyName, typeID }))) };
}

// Apply after filtering and merging duplicate types. Belts and resource discovery must
// use the same thin-pool trigger; the optional resolver preserves legacy named families.
function shouldEnrichOrePool(rows, plan, familyNameForRow = row => familyForTypeID(row && row.typeID)) {
  if (plan && plan.always) return true;
  const familyCount = new Set(rows.map(familyNameForRow).filter(Boolean)).size;
  return rows.length < 10 || familyCount < 4;
}

function anomalyCatalog(band) {
  return ANOMALY_CATALOG_BY_BAND[band] || [];
}

function anomalyFamilies(band) {
  return [...new Set(anomalyCatalog(band)
    .filter(entry => entry.advertise !== false)
    .flatMap(entry => entry.families))].sort();
}

// Highsec is at or above the corridor policy's highsec minimum; a lowsec system admitted by
// any corridor is a corridor system; everything else follows the shared security rule.
function resolveResourceBand({ security, corridor = false } = {}) {
  const band = corridors.classifySecurity(security);
  if (band == null) return null;
  if (band === corridors.BANDS.LOWSEC) return corridor ? BANDS.CORRIDOR : BANDS.LOWSEC;
  return band === corridors.BANDS.HIGHSEC ? BANDS.HIGHSEC : BANDS.NULLSEC;
}

function ringOffset(index, total, radiusMeters) {
  const angle = (index / total) * Math.PI * 2;
  return { x: Math.round(Math.cos(angle) * radiusMeters), y: Math.round(((index % 3) - 1) * radiusMeters * 0.08), z: Math.round(Math.sin(angle) * radiusMeters) };
}

// A complete dungeon template for one moon family, in the shape the ore pack's authored
// (non-client) templates already use, so the site materializer treats it like any other
// anomaly: sixteen mineable rocks in a ring around a cosmic anomaly beacon.
function buildMoonOreTemplate(family, { typeNames = {} } = {}) {
  const templateID = moonTemplateID(family);
  const total = family.typeIDs.length * family.rocksPerOre;
  const miningRocks = [];
  family.typeIDs.forEach((typeID, oreIndex) => {
    for (let rock = 0; rock < family.rocksPerOre; rock++) {
      const index = oreIndex * family.rocksPerOre + rock;
      miningRocks.push({ key: `${templateID}:rock:${index + 1}`, typeID, oreTypeID: typeID, kind: "ore",
        label: typeNames[typeID] || `type ${typeID}`, count: 1, quantity: family.quantityPerRock,
        positionOffset: ringOffset(index, total, 18000), source: "living_universe_lowsec_resource_policy" });
    }
  });
  const resources = { oreTypeIDs: [...family.typeIDs], gasTypeIDs: [], iceTypeIDs: [], hasAnyResources: true };
  return {
    templateID, source: "living-universe", sourcePriority: 100,
    sourceConfidence: { label: "Living Universe authored moon ore field", score: 100 },
    siteFamily: "ore", siteKind: "anomaly", siteOrigin: "living_universe_authored",
    resolvedName: family.name, title: family.name, archetypeID: 27, dungeonNameID: null, descriptionID: null,
    factionID: null, difficulty: family.difficulty, entryObjectTypeID: 28356, missionBriefingID: null, objectivesID: null,
    useDefaultSpaceMusic: false, connections: [], gates: [],
    archetype: { descriptionID: 660912, contentTags: ["activity_mining", "career_path_industrialist", "feature_ore_anomalies"], location: "", titleID: 660913 },
    securityBands: ["lowsec"], securityBandSourceRefs: ["livingUniverseLowsecResourcePolicy"],
    moonOreTier: family.tier, spawnFamilyKey: MOON_SPAWN_FAMILY,
    rooms: [{ roomId: "entry", title: "Moon Ore Field", source: "living_universe_lowsec_resource_policy", groups: [], spawnEntries: [] }],
    entryRoomKey: "room:entry",
    resourceComposition: resources, resourceFamily: "ore", resourceYieldKind: "ore",
    populationHints: {
      source: "living_universe_lowsec_resource_policy", siteFamily: "ore", siteKind: "anomaly", encounter: null, encounters: [],
      completion: { mode: "resource_depletion", fallback: "extract_available_resources" }, containers: [], hazards: [],
      environmentProps: [], lootProfiles: [], resources: { ...resources }, dangerousWarpIn: false, safeFromNpc: true,
      objectiveMarkers: [{ role: "objective", label: "Mine resource deposits", key: "mine_resource_deposits" },
        { role: "task", label: "Extract mineable resources", key: "extract_mineable_resources" }],
      exactClientContent: false, resourceFamily: "ore", resourceYieldKind: "ore", miningRocks,
      playability: { playable: true, grade: "authored_resource_layout", strategy: "spawn_mineable_resource_rocks",
        source: "living_universe_lowsec_resource_policy", gaps: [] },
    },
    siteSceneProfile: { source: "living_universe_lowsec_resource_policy", confidence: { label: "Authored", score: 100 },
      evidence: ["docs/LOWSEC-RESOURCE-POLICY.md"], roomProfiles: [{ roomKey: "room:entry", label: "Moon Ore Field", source: "living_universe_lowsec_resource_policy", initialState: "active" }],
      gateProfiles: [], structureProfiles: [], objectiveVisualProfiles: [{ role: "objective", label: "Mine resource deposits", key: "mine_resource_deposits" }] },
    resourceHints: { oreTypesByDungeonIDAvailable: true, gasTypesByDungeonIDAvailable: false, iceTypesByDungeonIDAvailable: false },
    provenance: { designedBy: "Delta0070 (moon-ore anomaly concept)", repackagedAs: "MoonOreAnomalies v0.12.8-v1",
      adaptedBy: "Living Universe lowsec resource policy", note: "Identity and content are Living Universe's own; no client dungeon is repurposed." },
  };
}

function buildMoonOrePackPayload({ typeNames = {}, systemSpawnChance = 0.75, siteLifetimeMinutes = 1440 } = {}) {
  const templatesByID = {};
  for (const family of MOON_FAMILIES) templatesByID[moonTemplateID(family)] = buildMoonOreTemplate(family, { typeNames });
  return {
    dungeon: {
      templatesByID,
      spawnProfilesByFamily: {
        [MOON_SPAWN_FAMILY]: {
          enabled: false, selectionAuthority: "strict_security_ore", bands: ["lowsec"],
          siteLifetimeMinutes, siteOrigin: "universe_dungeon", systemSpawnChance,
          templateFilters: { siteFamilies: [], siteKinds: [], nameIncludesAny: [], nameExcludesAny: [] },
        },
      },
    },
  };
}

// Runtime resolution: security from world data, corridor membership from the cached
// corridor authority. Dependencies are injected so the fast lane never touches either.
//
// The question asked is `enriches`, not `admits`. They used to be the same set, and that
// made "a pirate works here" and "the advanced families and the moon fields are here" one
// statement -- so widening the pirate theatres would have tripled lowsec's rich supply
// without anybody deciding to. Half of each region's work systems carry the band now.
// An authority too old to answer falls back to the hunting ground, which is what it meant.
function createBandResolver({ worldData, corridorAuthority } = {}) {
  let world = worldData || null, authority = corridorAuthority || null;
  return systemID => {
    if (!world) world = require(path.join(__dirname, "../../space/worldData"));
    const system = world.getSolarSystemByID(Number(systemID));
    if (!system) return null;
    if (corridors.isExcludedSystem(system)) return null;
    const security = system.securityStatus ?? system.security;
    if (corridors.classifySecurity(security) !== corridors.BANDS.LOWSEC) return resolveResourceBand({ security });
    if (!authority) authority = corridors.forWorld(world);
    const rich = authority.enriches || authority.admits;
    return resolveResourceBand({ security, corridor: rich.call(authority, Number(systemID)) });
  };
}

let defaultResolver = null;
function resolveSystemResourceBand(systemID) {
  if (!defaultResolver) defaultResolver = createBandResolver();
  return defaultResolver(systemID);
}

function setBandResolverForTests(resolver) {
  defaultResolver = resolver || null;
}

// What a system can actually supply under the policy, given its static belt assignments.
// The caller proves the per-system geology: `deepBeltTypeIDs` is the union of the deep
// families this system's own ordinary lowsec belts rolled (lowsecDeepFamilyForBelt), never
// the band-wide three (R39); `moonBeltTypeIDs` is its occupied moon geology.
function describeSystemResources({ band, staticTypeIDs = [], deepBeltTypeIDs = [], moonBeltTypeIDs = moonBelts.typeIDs(band) }) {
  const belt = new Set(filterOrePool(staticTypeIDs.map(typeID => ({ typeID })), band).map(row => row.typeID));
  const plan = enrichmentPlan(band);
  if (plan && shouldEnrichOrePool([...belt].map(typeID => ({ typeID })), plan)) {
    for (const candidate of plan.candidates) belt.add(candidate.typeID);
  }
  // Ordinary lowsec belts roll one deep family each; add only what this system's own belts
  // rolled, so a belt-less or all-null-belt system advertises no deep ore.
  if (band === BANDS.LOWSEC) for (const typeID of deepBeltTypeIDs) belt.add(typeID);
  const anomalyTypeIDs = new Set(anomalyFamilies(band).flatMap(name => FAMILIES[name].typeIDs));
  const moon = [...moonBeltTypeIDs];
  for (const typeID of moon) belt.add(typeID);
  return { band, beltTypeIDs: [...belt].sort((a, b) => a - b), anomalyTypeIDs: [...anomalyTypeIDs].sort((a, b) => a - b), moonTypeIDs: moon,
    typeIDs: [...new Set([...belt, ...anomalyTypeIDs, ...moon])].sort((a, b) => a - b) };
}

module.exports = {
  POLICY_VERSION, BELT_REMNANT_WEIGHT, LOWSEC_DEEP_BELT_CHANCE, lowsecDeepFamilyForBelt, BELT_VARIANT_COUNT, BANDS, TIERS, FAMILIES, FAMILY_NAMES_BY_TIER, BELT_FAMILIES_BY_BAND, ENRICHMENT_BY_BAND,
  ANOMALY_CATALOG_BY_BAND, MOON_FAMILIES, MOON_SPAWN_FAMILY, MOON_TYPE_IDS, MOON_TEMPLATE_ID_PREFIX,
  moonBelts, moonTemplateID, familyForTypeID, isSpawnableOre, allowedFamilies, isTypeAllowedInBand, filterOrePool, enrichmentPlan, shouldEnrichOrePool,
  anomalyCatalog, anomalyFamilies, resolveResourceBand, buildMoonOreTemplate, buildMoonOrePackPayload,
  createBandResolver, resolveSystemResourceBand, describeSystemResources,
  _testing: { setBandResolverForTests, ringOffset },
};
