"use strict";

// Owner #258, 4 October 2026. Moon geology has its own lottery: it must not
// consume the ordinary belt's random stream or its 511 asteroid ordinals.
const REVISION = 1;
const SOURCE = "moon-belt";
const RENEWAL_MS = 24 * 60 * 60_000;
// Owner ore numbers (26 Nov, confirmed 28 Nov): three times the moon ore in belts, 0.1 -> 0.3. The roll is the
// same per belt, so every belt that held moon ore at 0.1 still does (a superset): no belt loses its rocks.
const PRESENCE = 0.3;
const GRADE_WEIGHTS = Object.freeze([0.8, 0.15, 0.05]);
const TIERS_BY_BAND = Object.freeze({ highsec: ["R4", "R8"], lowsec: ["R64"], corridor: ["R64"], nullsec: ["R16", "R32"] });
const CAP_M3 = Object.freeze({ highsec: 8000, lowsec: 4000, corridor: 4000, nullsec: 8000 });
// Names are the authoring authority. Published IDs are checked when resolving
// reference metadata, and let pure planners classify ore without loading SDE.
const families = [
  ["R4", "Brimful", "Glistening", [["Zeolites",45490,46280,46281],["Sylvite",45491,46282,46283],["Bitumens",45492,46284,46285],["Coesite",45493,46286,46287]]],
  ["R8", "Copious", "Twinkling", [["Cobaltite",45494,46288,46289],["Euxenite",45495,46290,46291],["Titanite",45496,46292,46293],["Scheelite",45497,46294,46295]]],
  ["R16", "Lavish", "Shimmering", [["Otavite",45498,46296,46297],["Sperrylite",45499,46298,46299],["Vanadinite",45500,46300,46301],["Chromite",45501,46302,46303]]],
  ["R32", "Replete", "Glowing", [["Carnotite",45502,46304,46305],["Zircon",45503,46306,46307],["Pollucite",45504,46308,46309],["Cinnabar",45506,46310,46311]]],
  ["R64", "Bountiful", "Shining", [["Xenotime",45510,46312,46313],["Monazite",45511,46314,46315],["Loparite",45512,46316,46317],["Ytterbite",45513,46318,46319]]],
];
const ORES = Object.freeze(families.flatMap(([tier, enhanced, richest, rows]) => rows.flatMap(([family, ...ids]) =>
  ids.map((typeID, grade) => Object.freeze({ tier, family, grade, typeID,
    name: grade === 0 ? family : `${grade === 1 ? enhanced : richest} ${family}`, volume: 10, portionSize: 100 })))));
const byID = new Map(ORES.map(row => [row.typeID, row]));
const TYPE_IDS = Object.freeze(ORES.map(row => row.typeID));
const BASE_TYPE_IDS = Object.freeze(ORES.filter(row => row.grade === 0).map(row => row.typeID));
function ore(typeID) { return byID.get(Number(typeID)) || null; }
function tiers(band) { return [...(TIERS_BY_BAND[band] || [])]; }
function typeIDs(band) { return ORES.filter(row => tiers(band).includes(row.tier)).map(row => row.typeID); }
function hash(text) {
  let value = 2166136261;
  for (const char of String(text)) { value ^= char.charCodeAt(0); value = Math.imul(value, 16777619); }
  // Avalanche consecutive belt IDs before taking the presence fraction.
  value ^= value >>> 16; value = Math.imul(value, 0x7feb352d);
  value ^= value >>> 15; value = Math.imul(value, 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}
function roll(key) { return hash(key) / 4294967296; }
function occupied(beltID, band) {
  return Boolean(CAP_M3[band]) && Number.isSafeInteger(Number(beltID)) && beltID > 0 && beltID < 500_000_000 &&
    roll(`moon-belt:${beltID}:presence`) < PRESENCE;
}
// Disjoint from ordinary belts (5e12), dungeon sites (5.3-6.57e12), and
// native moon chunks/fields (7.1/7.2e12). Belt IDs occupy <1e9 per generation.
// Never wrap an exhausted namespace or recycle an old cycle's target identity.
function entityID(beltID, generation, index) {
  if (!(beltID > 0 && beltID < 500_000_000 && Number.isSafeInteger(beltID)) ||
      !(generation >= 1 && generation <= 1_000_000 && Number.isSafeInteger(generation)) || ![0, 1].includes(index))
    throw Error("MOON_BELT_ID_OUT_OF_RANGE");
  return 8_000_000_000_000 + generation * 1_000_000_000 + beltID * 2 + index;
}
function definitions(belt, band, generation = 1) {
  const beltID = Number(belt.itemID);
  if (!occupied(beltID, band)) return [];
  const allowed = tiers(band), quantity = CAP_M3[band] / 2 / 10;
  return [0, 1].map(index => {
    const key = `moon-belt:${beltID}:${generation}:${index}`;
    const tier = allowed.length === 1 || roll(key + ":tier") < 2 / 3 ? allowed[0] : allowed[1];
    const family = families.find(row => row[0] === tier)[3][hash(key + ":family") % 4][0];
    const gradeRoll = roll(key + ":grade"), grade = gradeRoll < 0.8 ? 0 : gradeRoll < 0.95 ? 1 : 2;
    const selected = ORES.find(row => row.tier === tier && row.family === family && row.grade === grade);
    const angle = roll(key + ":position") * Math.PI * 2;
    return { ...selected, itemID: entityID(beltID, generation, index), beltID, generation,
      quantity, position: { x: Number(belt.position?.x || 0) + Math.cos(angle) * 12000,
        y: Number(belt.position?.y || 0) + index * 1000, z: Number(belt.position?.z || 0) + Math.sin(angle) * 12000 } };
  });
}

module.exports = { REVISION, SOURCE, RENEWAL_MS, PRESENCE, GRADE_WEIGHTS, TIERS_BY_BAND, CAP_M3,
  ORES, TYPE_IDS, BASE_TYPE_IDS, ore, tiers, typeIDs, occupied, entityID, definitions };
