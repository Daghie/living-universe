"use strict";

// The exotic-material catalog (#261/#262), authored by item NAME.
//
// Owner decision (2 Oct 2026): exotic materials are the only materials that
// genuinely spawn. X11 limits the initial catalog to what active recipes need:
// the five pirate NET Resonators, the invention datacores and generic
// decryptors, and the two orphaned rig salvage types. T3 relics, ancient
// salvage, tags, insignias and BPCs are deliberately absent: nothing here may
// spawn them (X6, ingredients only).
//
// Names are the authority. A name resolves to a type ID once, through the
// installed reference data, and the resolved record is checked against the
// expected group. `expectedTypeID` is research evidence from the pinned SDE
// build 3396210, NOT a runtime input:
// Verified against the local build-3396210 reference tables (4 Oct 2026);
// exoticMaterialsReference.test.js checks names, groups, native NET bills and
// decryptor dogma. `getCatalog().problems` lists resolution differences; the
// resolved ID wins, and an unresolved name keeps its lane idle.

const datacoreReferences = require("./datacoreReferencePrices");

const LANES = Object.freeze({
  DATACORE: "datacore",
  DECRYPTOR: "decryptor",
  OWN_INGREDIENT: "ownIngredient",
  RELIC_LOOT: "relicLoot",
});

// Verified groups 333/334/1304. Relic
// loot is not group-checked: both rows are already ordinary economy salvage.
const GROUP = Object.freeze({ DATACORE: 333, FACTION_INGREDIENT: 334, DECRYPTOR: 1304 });

// Pirate hull classes and their native NET requirement per hull (issue #261,
// pinned SDE): 20 per frigate, 60 per cruiser, 100 per battlecruiser and 160
// per battleship. Each pirate builds only with its OWN resonator.
const NET_PER_HULL_CLASS = Object.freeze({ frigate: 20, cruiser: 60, battlecruiser: 100, battleship: 160 });

const PIRATE_FACTIONS = Object.freeze([
  Object.freeze({
    factionID: 500011, key: "angel", factionName: "Angel Cartel",
    ingredient: "Angel NET Resonator", expectedTypeID: 83467,
    hulls: Object.freeze({ Dramiel: "frigate", Cynabal: "cruiser", Khizriel: "battlecruiser", Machariel: "battleship" }),
    // Faction research pair: the two empire starship engineering fields whose
    // hull lines the faction's ships combine (Angel: Minmatar + Gallente).
    researchDatacores: Object.freeze(["Datacore - Minmatar Starship Engineering", "Datacore - Gallentean Starship Engineering"]),
  }),
  Object.freeze({
    factionID: 500012, key: "blood", factionName: "Blood Raider Covenant",
    ingredient: "Blood Raider NET Resonator", expectedTypeID: 83468,
    hulls: Object.freeze({ Cruor: "frigate", Ashimmu: "cruiser", Bhaalgorn: "battleship" }),
    researchDatacores: Object.freeze(["Datacore - Amarrian Starship Engineering", "Datacore - Minmatar Starship Engineering"]),
  }),
  Object.freeze({
    factionID: 500010, key: "guristas", factionName: "Guristas Pirates",
    ingredient: "Guristas NET Resonator", expectedTypeID: 83469,
    hulls: Object.freeze({ Worm: "frigate", Gila: "cruiser", Alligator: "battlecruiser", Rattlesnake: "battleship" }),
    researchDatacores: Object.freeze(["Datacore - Caldari Starship Engineering", "Datacore - Gallentean Starship Engineering"]),
  }),
  Object.freeze({
    factionID: 500019, key: "sansha", factionName: "Sansha's Nation",
    ingredient: "Sansha NET Resonator", expectedTypeID: 83471,
    hulls: Object.freeze({ Succubus: "frigate", Phantasm: "cruiser", Nightmare: "battleship" }),
    researchDatacores: Object.freeze(["Datacore - Amarrian Starship Engineering", "Datacore - Caldari Starship Engineering"]),
  }),
  Object.freeze({
    factionID: 500020, key: "serpentis", factionName: "Serpentis",
    ingredient: "Serpentis NET Resonator", expectedTypeID: 83472,
    hulls: Object.freeze({ Daredevil: "frigate", Vigilant: "cruiser", Vindicator: "battleship" }),
    researchDatacores: Object.freeze(["Datacore - Gallentean Starship Engineering", "Datacore - Minmatar Starship Engineering"]),
  }),
]);

// The 17 ordinary invention fields (issue #261). Subsystem, Triglavian and
// Upwell cores wait for consumers (T3 waits for #252); unpublished group-333
// mission objects are never part of this list.
// All 17 names resolve to published group-333 items in the local reference data.
const DATACORES = Object.freeze([
  "Datacore - Amarrian Starship Engineering",
  "Datacore - Caldari Starship Engineering",
  "Datacore - Gallentean Starship Engineering",
  "Datacore - Minmatar Starship Engineering",
  "Datacore - Electromagnetic Physics",
  "Datacore - Electronic Engineering",
  "Datacore - Graviton Physics",
  "Datacore - High Energy Physics",
  "Datacore - Hydromagnetic Physics",
  "Datacore - Laser Physics",
  "Datacore - Mechanical Engineering",
  "Datacore - Molecular Engineering",
  "Datacore - Nanite Engineering",
  "Datacore - Nuclear Physics",
  "Datacore - Plasma Physics",
  "Datacore - Quantum Physics",
  "Datacore - Rocket Science",
]);

// The eight modern generic decryptors (group 1304). The modifiers are the
// published invention attributes (probability 1112, ME 1113, TE 1114, runs
// 1124). They are authored so the policy is testable without reference data.
// All four modifiers of every row match the installed typeDogma values.
const DECRYPTORS = Object.freeze([
  Object.freeze({ name: "Accelerant Decryptor", probabilityMultiplier: 1.2, runs: 1, materialEfficiency: 2, timeEfficiency: 10 }),
  Object.freeze({ name: "Attainment Decryptor", probabilityMultiplier: 1.8, runs: 4, materialEfficiency: -1, timeEfficiency: 4 }),
  Object.freeze({ name: "Augmentation Decryptor", probabilityMultiplier: 0.6, runs: 9, materialEfficiency: -2, timeEfficiency: 2 }),
  Object.freeze({ name: "Optimized Attainment Decryptor", probabilityMultiplier: 1.9, runs: 2, materialEfficiency: 1, timeEfficiency: -2 }),
  Object.freeze({ name: "Optimized Augmentation Decryptor", probabilityMultiplier: 0.9, runs: 7, materialEfficiency: 2, timeEfficiency: 0 }),
  Object.freeze({ name: "Parity Decryptor", probabilityMultiplier: 1.5, runs: 3, materialEfficiency: 1, timeEfficiency: -2 }),
  Object.freeze({ name: "Process Decryptor", probabilityMultiplier: 1.1, runs: 0, materialEfficiency: 3, timeEfficiency: 6 }),
  Object.freeze({ name: "Symmetry Decryptor", probabilityMultiplier: 1.0, runs: 2, materialEfficiency: 1, timeEfficiency: 8 }),
]);

// Relic-site rig salvage accrued at a faction base (X4/X9). Only the two
// consumed rig materials with no other replenishment path are on the lane;
// ordinary wreck salvage keeps its fleet path. Both are already economy goods.
const RELIC_LOOT = Object.freeze([
  Object.freeze({ name: "Tangled Power Conduit", expectedTypeID: 25594 }),
  Object.freeze({ name: "Defective Current Pump", expectedTypeID: 25592 }),
]);

// Resolves every authored name exactly once against injected reference
// lookups. Nothing here reads a world, a market or the SDE by itself.
//   resolveName(name) -> typeID | 0      (published, unambiguous only)
//   resolveType(typeID) -> { groupID, volume, basePrice, name } | null
function createExoticCatalog({ resolveName, resolveType = () => null } = {}) {
  const problems = [];
  const byTypeID = new Map();
  function resolve(name, lane, expectedGroup, extra = {}) {
    let typeID = 0;
    try { typeID = Number(resolveName(name)) || 0; } catch (_error) { typeID = 0; }
    if (!(typeID > 0)) {
      problems.push({ name, lane, reason: "TYPE_UNRESOLVED" });
      return null;
    }
    const record = resolveType(typeID);
    if (record && Number(record.groupID) > 0 && expectedGroup && Number(record.groupID) !== expectedGroup) {
      // A name that resolves into the wrong family is not this material.
      problems.push({ name, lane, typeID, reason: "GROUP_MISMATCH", groupID: Number(record.groupID) });
      return null;
    }
    if (extra.expectedTypeID && extra.expectedTypeID !== typeID) {
      problems.push({ name, lane, typeID, expectedTypeID: extra.expectedTypeID, reason: "EXPECTED_TYPE_ID_DIFFERS" });
    }
    const entry = Object.freeze({ ...extra, name, lane, typeID,
      volume: Number(record?.volume) > 0 ? Number(record.volume) : 0.1,
      // b22 C3 (#253): a datacore without an SDE basePrice takes its reference market price, not the flat 10,000.
      priceAnchor: Number(record?.basePrice) > 0 ? Number(record.basePrice)
        : (lane === LANES.DATACORE && datacoreReferences.priceOf(typeID)) || 10_000 });
    byTypeID.set(typeID, entry);
    return entry;
  }
  const datacores = DATACORES.map(name => resolve(name, LANES.DATACORE, GROUP.DATACORE)).filter(Boolean);
  const decryptors = DECRYPTORS.map(row => resolve(row.name, LANES.DECRYPTOR, GROUP.DECRYPTOR, {
    probabilityMultiplier: row.probabilityMultiplier, runs: row.runs,
    materialEfficiency: row.materialEfficiency, timeEfficiency: row.timeEfficiency })).filter(Boolean);
  const pirates = PIRATE_FACTIONS.map(faction => {
    const ingredient = resolve(faction.ingredient, LANES.OWN_INGREDIENT, GROUP.FACTION_INGREDIENT,
      { expectedTypeID: faction.expectedTypeID, factionID: faction.factionID });
    const research = faction.researchDatacores.map(name => datacores.find(core => core.name === name) || null);
    return Object.freeze({ ...faction, ingredientTypeID: ingredient?.typeID || 0,
      researchDatacoreTypeIDs: Object.freeze(research.map(core => core?.typeID || 0)) });
  });
  const relicLoot = RELIC_LOOT.map(row => resolve(row.name, LANES.RELIC_LOOT, 0,
    { expectedTypeID: row.expectedTypeID })).filter(Boolean);
  const piratesByFactionID = new Map(pirates.map(row => [row.factionID, row]));
  const hullClassByName = new Map(pirates.flatMap(row => Object.entries(row.hulls)
    .map(([hull, hullClass]) => [hull, Object.freeze({ factionID: row.factionID, hullClass })])));
  return Object.freeze({
    datacores: Object.freeze(datacores),
    decryptors: Object.freeze(decryptors),
    pirates: Object.freeze(pirates),
    relicLoot: Object.freeze(relicLoot),
    problems: Object.freeze(problems.map(Object.freeze)),
    get: typeID => byTypeID.get(Number(typeID)) || null,
    isExotic: typeID => byTypeID.has(Number(typeID)),
    pirate: factionID => piratesByFactionID.get(Number(factionID)) || null,
    // A pirate hull by NAME: { factionID, hullClass, netPerHull } or null.
    pirateHull(name) {
      const row = hullClassByName.get(String(name || ""));
      return row ? { ...row, netPerHull: NET_PER_HULL_CLASS[row.hullClass] } : null;
    },
    decryptor: typeID => decryptors.find(row => row.typeID === Number(typeID)) || null,
  });
}

// The economy good for an exotic type: tradeable stock that is never seeded,
// targeted or produced. `getCatalog` supplies the resolved catalog lazily.
function createGoodLookup(getCatalog) {
  const goods = new Map();
  return {
    getGood(typeID) {
      const id = Number(typeID);
      if (goods.has(id)) return goods.get(id);
      const entry = getCatalog().get(id);
      if (!entry) return null;
      const good = Object.freeze({ typeID: id, name: entry.name, category: "exotic", exoticLane: entry.lane,
        priceAnchor: entry.priceAnchor, targetQuantity: 0, shipmentQuantity: 0, productionBatch: 0,
        volume: entry.volume });
      goods.set(id, good);
      return good;
    },
    clear: () => goods.clear(),
  };
}

module.exports = {
  LANES, GROUP, NET_PER_HULL_CLASS, PIRATE_FACTIONS, DATACORES, DECRYPTORS, RELIC_LOOT,
  createExoticCatalog, createGoodLookup,
};
