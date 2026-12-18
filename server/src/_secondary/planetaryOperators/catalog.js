"use strict";

// Planetary goods for the #260 PI operators, authored by item NAME.
//
// Names resolve to type IDs through the committed faction goods catalogue
// (`factionProductionGoods.json`, category "planetary", 83 rows). Nothing here
// is read from `_local/sde`, so the fast lane can check every name.
//
// All 68 schematics (input names, quantities and output quantities) and all
// 83 commodity identities/volumes were checked against build 3396210 locally.
// planetaryOperatorsVerification.test.js repeats that comparison when the
// generated reference tables are available. Planet type IDs are the stock
// engine's (`services/planet/planetStaticData.js`), with reference-data labels.

const P1_FROM_P0 = Object.freeze({
  "Aqueous Liquids": "Water",
  "Autotrophs": "Industrial Fibers",
  "Base Metals": "Reactive Metals",
  "Carbon Compounds": "Biofuels",
  "Complex Organisms": "Proteins",
  "Felsic Magma": "Silicon",
  "Heavy Metals": "Toxic Metals",
  "Ionic Solutions": "Electrolytes",
  "Microorganisms": "Bacteria",
  "Noble Gas": "Oxygen",
  "Noble Metals": "Precious Metals",
  "Non-CS Crystals": "Chiral Structures",
  "Planktic Colonies": "Biomass",
  "Reactive Gas": "Oxidizing Compound",
  "Suspended Plasma": "Plasmoids",
});

const P2 = Object.freeze({
  "Biocells": ["Biofuels", "Precious Metals"],
  "Construction Blocks": ["Reactive Metals", "Toxic Metals"],
  "Consumer Electronics": ["Toxic Metals", "Chiral Structures"],
  "Coolant": ["Electrolytes", "Water"],
  "Enriched Uranium": ["Precious Metals", "Toxic Metals"],
  "Fertilizer": ["Bacteria", "Proteins"],
  "Genetically Enhanced Livestock": ["Proteins", "Biomass"],
  "Livestock": ["Proteins", "Biofuels"],
  "Mechanical Parts": ["Reactive Metals", "Precious Metals"],
  "Microfiber Shielding": ["Industrial Fibers", "Silicon"],
  "Miniature Electronics": ["Chiral Structures", "Silicon"],
  "Nanites": ["Bacteria", "Reactive Metals"],
  "Oxides": ["Oxidizing Compound", "Oxygen"],
  "Polyaramids": ["Oxidizing Compound", "Industrial Fibers"],
  "Polytextiles": ["Biofuels", "Industrial Fibers"],
  "Rocket Fuel": ["Plasmoids", "Electrolytes"],
  "Silicate Glass": ["Oxidizing Compound", "Silicon"],
  "Superconductors": ["Plasmoids", "Water"],
  "Supertensile Plastics": ["Oxygen", "Biomass"],
  "Synthetic Oil": ["Electrolytes", "Oxygen"],
  "Test Cultures": ["Bacteria", "Water"],
  "Transmitter": ["Plasmoids", "Chiral Structures"],
  "Viral Agent": ["Bacteria", "Biomass"],
  "Water-Cooled CPU": ["Reactive Metals", "Water"],
});

const P3 = Object.freeze({
  "Biotech Research Reports": ["Nanites", "Livestock", "Construction Blocks"],
  "Camera Drones": ["Silicate Glass", "Rocket Fuel"],
  "Condensates": ["Oxides", "Coolant"],
  "Cryoprotectant Solution": ["Test Cultures", "Synthetic Oil", "Fertilizer"],
  "Data Chips": ["Supertensile Plastics", "Microfiber Shielding"],
  "Gel-Matrix Biopaste": ["Oxides", "Biocells", "Superconductors"],
  "Guidance Systems": ["Water-Cooled CPU", "Transmitter"],
  "Hazmat Detection Systems": ["Polytextiles", "Viral Agent", "Transmitter"],
  "Hermetic Membranes": ["Polyaramids", "Genetically Enhanced Livestock"],
  "High-Tech Transmitters": ["Polyaramids", "Transmitter"],
  "Industrial Explosives": ["Fertilizer", "Polytextiles"],
  "Neocoms": ["Biocells", "Silicate Glass"],
  "Nuclear Reactors": ["Microfiber Shielding", "Enriched Uranium"],
  "Planetary Vehicles": ["Supertensile Plastics", "Mechanical Parts", "Miniature Electronics"],
  "Robotics": ["Mechanical Parts", "Consumer Electronics"],
  "Smartfab Units": ["Construction Blocks", "Miniature Electronics"],
  "Supercomputers": ["Water-Cooled CPU", "Coolant", "Consumer Electronics"],
  "Synthetic Synapses": ["Supertensile Plastics", "Test Cultures"],
  "Transcranial Microcontrollers": ["Biocells", "Nanites"],
  "Ukomi Superconductors": ["Synthetic Oil", "Superconductors"],
  "Vaccines": ["Livestock", "Viral Agent"],
});

// Three P3 inputs, or two P3 plus one P1 (the P1 at 40 per cycle).
const P4 = Object.freeze({
  "Broadcast Node": ["Neocoms", "Data Chips", "High-Tech Transmitters"],
  "Integrity Response Drones": ["Gel-Matrix Biopaste", "Hazmat Detection Systems", "Planetary Vehicles"],
  "Nano-Factory": ["Industrial Explosives", "Ukomi Superconductors", "Reactive Metals"],
  "Organic Mortar Applicators": ["Condensates", "Robotics", "Bacteria"],
  "Recursive Computing Module": ["Synthetic Synapses", "Guidance Systems", "Transcranial Microcontrollers"],
  "Self-Harmonizing Power Core": ["Camera Drones", "Nuclear Reactors", "Hermetic Membranes"],
  "Sterile Conduits": ["Smartfab Units", "Vaccines", "Water"],
  "Wetware Mainframe": ["Supercomputers", "Biotech Research Reports", "Cryoprotectant Solution"],
});

const TIER_RECIPE = Object.freeze({
  1: { inputQuantity: 3000, output: 20 },
  2: { inputQuantity: 40, output: 5 },
  3: { inputQuantity: 10, output: 3 },
  4: { inputQuantity: 6, p1InputQuantity: 40, output: 1 },
});

// Labels for the stock engine's planet type IDs. Shattered (30889) and any
// type the engine has no resource list for are blocked, not guessed.
const PLANET_TYPE_NAMES = Object.freeze({
  11: "Temperate", 12: "Ice", 13: "Gas", 2014: "Oceanic", 2015: "Lava",
  2016: "Barren", 2017: "Storm", 2063: "Plasma",
  56018: "Barren", 56019: "Ice", 56020: "Lava", 56021: "Oceanic",
  56022: "Plasma", 56023: "Temperate", 56024: "Storm", 73911: "Scorched Barren",
});

function tierOf(name) {
  if (P1_FROM_P0[name]) return 0;
  if (Object.values(P1_FROM_P0).includes(name)) return 1;
  if (P2[name]) return 2;
  if (P3[name]) return 3;
  if (P4[name]) return 4;
  return null;
}

// Resolve every authored name against the goods catalogue once. A missing or
// misspelt name throws: a silently absent product would read as a shortage.
function buildCatalog(goods, planetResources) {
  const byName = new Map(goods.filter(row => row.category === "planetary").map(row => [row.name, row]));
  const resolve = name => {
    const row = byName.get(name);
    if (!row) throw Error(`PI_ITEM_NAME_UNRESOLVED:${name}`);
    return row;
  };
  const products = new Map();
  const p1ByP0 = new Map();
  for (const [p0Name, p1Name] of Object.entries(P1_FROM_P0)) {
    const p0 = resolve(p0Name), p1 = resolve(p1Name);
    products.set(p0.typeID, { typeID: p0.typeID, name: p0Name, tier: 0, volume: p0.volume, p0Cost: 1, species: [p0.typeID] });
    p1ByP0.set(p0.typeID, p1.typeID);
    products.set(p1.typeID, { typeID: p1.typeID, name: p1Name, tier: 1, volume: p1.volume,
      p0Cost: TIER_RECIPE[1].inputQuantity / TIER_RECIPE[1].output, species: [p0.typeID],
      inputs: [{ typeID: p0.typeID, quantity: TIER_RECIPE[1].inputQuantity }], output: TIER_RECIPE[1].output });
  }
  for (const [tier, table] of [[2, P2], [3, P3], [4, P4]]) {
    for (const [name, inputNames] of Object.entries(table)) {
      const row = resolve(name), recipe = TIER_RECIPE[tier];
      const inputs = inputNames.map(inputName => {
        const input = products.get(resolve(inputName).typeID);
        if (!input || input.tier >= tier) throw Error(`PI_RECIPE_ORDER:${name}:${inputName}`);
        const quantity = tier === 4 && input.tier === 1 ? recipe.p1InputQuantity : recipe.inputQuantity;
        return { typeID: input.typeID, quantity, p0Cost: input.p0Cost, species: input.species };
      });
      const cost = inputs.reduce((sum, input) => sum + input.quantity * input.p0Cost, 0) / recipe.output;
      products.set(row.typeID, { typeID: row.typeID, name, tier, volume: row.volume,
        // Integer P0 units keep accrual exact; a fractional ratio rounds up so
        // the abstraction can never yield more than the real chain would.
        p0Cost: Math.ceil(cost),
        species: [...new Set(inputs.flatMap(input => input.species))].sort((a, b) => a - b),
        inputs: inputs.map(({ typeID, quantity }) => ({ typeID, quantity })), output: recipe.output });
    }
  }
  const planetTypes = new Map();
  for (const [typeID, species] of Object.entries(planetResources || {})) {
    planetTypes.set(Number(typeID), { typeID: Number(typeID), name: PLANET_TYPE_NAMES[typeID] || `Planet type ${typeID}`,
      species: [...species].map(Number).sort((a, b) => a - b) });
  }
  return {
    products, planetTypes, p1ByP0,
    product: typeID => products.get(Number(typeID)) || null,
    planetType: typeID => planetTypes.get(Number(typeID)) || null,
    byName: name => products.get(byName.get(name)?.typeID) || null,
  };
}

let cached = null;
function defaultCatalog() {
  if (cached) return cached;
  const engine = require("../../modApi");
  cached = buildCatalog(engine.factionProductionGoods, engine.planetStaticData.PLANET_RESOURCES_BY_TYPE_ID);
  return cached;
}

module.exports = { P1_FROM_P0, P2, P3, P4, TIER_RECIPE, PLANET_TYPE_NAMES, tierOf, buildCatalog, defaultCatalog };
