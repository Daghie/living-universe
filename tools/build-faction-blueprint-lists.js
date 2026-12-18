"use strict";

// Regenerates each faction's blueprint-original list (the "Law-33 BPO genesis
// library" data file, livingEconomyBlueprintAuthority.json) from what the
// faction's pilots really fly and fit and from the recipes this economy really
// uses (#296, owner decision 3 of 7 Oct 2026: "Add the missing ones so each
// faction holds the originals for what they fly, including the frigates, and
// remove the ones that are not being used at all.").
//
//   node tools/build-faction-blueprint-lists.js            print the plan, write nothing
//   node tools/build-faction-blueprint-lists.js --write    rewrite the data file
//   node tools/build-faction-blueprint-lists.js --evidence <file.json>   also save the full plan
//
// A faction's list holds the original of
//   (a) every Tech 1 ship, module, rig, charge and drone some pilot flies or fits
//       (exactly as the pilot production usage index counts it: main, spare,
//       miners' ice and gas fits), and every faction / pirate hull it flies that
//       has a blueprint in the game data;
//   (b) every manufactured input those items need under this economy's recipes
//       (the same set the factories shelf-stock, _secondary/factionRequirements.js);
//   (c) for each Tech 2 item they use, the Tech 1 original behind it (the source
//       copy of this economy's invention path);
//   (d) the cargo frigate and cargo modules the Manufacturers will fly (#275),
//       named in CARGO_PLAN below, whether or not anyone flies them yet;
//   (e) the starting-grant module original (MINING-REACH r2: the Deep Core
//       Mining Laser I, granted at boot by _secondary/factionStartingDeepCore).
// Names are resolved against the reference data; no type ID is typed here.
//
// Include every reviewed matrix cell, even a cell with zero initial pilots,
// and mining alternates: those designs must remain rebuildable after growth.
// The pilots come from the plan a fresh world is built from, so a change of fits
// is picked up by running this again. It needs the generated reference data and
// world tables (the world lane's data), like the tests that call it.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DATA_FILE = path.join(ROOT, "server/src/space/npc/ambientTraffic/livingEconomyBlueprintAuthority.json");
const POPULATION = 5000;
// This library is for new lore-fleet worlds. Do not silently regenerate the
// retired role-pack library because pure population planning defaults to OFF.
const POPULATION_OPTIONS = Object.freeze({ loreFleetRevision: 1 });

// #275: each faction's cargo frigate and the two cargo modules it will be fitted with.
const CARGO_MODULES = Object.freeze(["Expanded Cargohold I", "Small Cargohold Optimization I"]);
const CARGO_FRIGATE_BY_FACTION = Object.freeze({
  500001: "Heron", 500010: "Heron",
  500002: "Probe", 500011: "Probe",
  500004: "Imicus", 500020: "Imicus",
  500003: "Magnate", 500012: "Magnate", 500019: "Magnate",
});

// MINING-REACH r2 (6 Dec 2026, coord item 5 ruling): every faction is granted one Deep Core
// Mining Laser I original at boot (_secondary/factionStartingDeepCore.js, 12109 -> 12108), so
// the regenerated lists must hold it whether or not a pilot flies the hull now.
const STARTING_GRANT_MODULES = Object.freeze(["Deep Core Mining Laser I"]);

// Pure planning step; every game lookup is injected so a test can feed it real or fake data.
//   types        Set of type IDs the faction requires (pilots' items plus manufactured inputs)
//   cargo        type IDs of the planned #275 items for this faction
//   deps.definitionByProduct(typeID)  blueprint definition that manufactures it, or null
//   deps.inventionSource(typeID)      the invention recipe of a Tech 2 item ({ sourceBlueprintTypeID,
//                                     sourceProductTypeID }), or null
//   deps.advanced(typeID)             a registered Tech 2 / pirate good (built from finite copies)
//   deps.pirateHull(typeID)           a pirate faction hull (flown, never invented)
function planFaction({ types, cargo = [], starting = [] }, deps) {
  const originals = new Map(), unresolved = [];
  const add = (blueprintTypeID, productTypeID, reason, subject) => {
    const row = originals.get(blueprintTypeID) || { blueprintTypeID, productTypeID, reasons: [] };
    row.reasons.push({ reason, subject });
    originals.set(blueprintTypeID, row);
  };
  const note = (typeID, why) => unresolved.push({ typeID, why });
  const consider = (typeID, reason) => {
    const source = deps.inventionSource(typeID);
    if (source && source.sourceBlueprintTypeID > 0 && source.sourceProductTypeID > 0) {
      add(source.sourceBlueprintTypeID, source.sourceProductTypeID, "t1_behind_t2", typeID);
      return;
    }
    if (deps.advanced(typeID) && !deps.pirateHull(typeID)) {
      note(typeID, "Tech 2 item with no invention source in the game data");
      return;
    }
    const definition = deps.definitionByProduct(typeID);
    if (definition) add(Number(definition.blueprintTypeID), typeID, reason, typeID);
    else note(typeID, "no original exists in the game data for this item (named variant or loot item)");
  };
  for (const typeID of [...types].sort((a, b) => a - b)) {
    consider(typeID, "flown_fitted_or_input");
  }
  for (const typeID of cargo) consider(typeID, "cargo_plan_275");
  for (const typeID of starting) consider(typeID, "starting_grant_mining_reach_r2");
  return { originals, unresolved };
}

// The whole plan, for every faction, from the live engine.
function computePlan({ universe, requirements, catalog, employers, deps, resolveName }) {
  const selected = universe.inspect.getPilotProductionUsage();
  // Tool-owned snapshot, bounded by the nine factions and their reviewed fits.
  // Follow recipe inputs for the complete set, not only the initially flown set.
  const allTypes = new Map();
  const usage = { ...selected,
    types: factionID => allTypes.get(Number(factionID)) || new Set(),
    has: (factionID, typeID) => allTypes.get(Number(factionID))?.has(Number(typeID)) || false };
  const factions = [...new Map(employers.EMPLOYERS.map(row => [row.factionID, row])).values()]
    .map(row => ({ factionID: row.factionID, factionName: row.factionName }));
  for (const faction of factions) allTypes.set(Number(faction.factionID), new Set([
    ...selected.types(faction.factionID), ...(deps.matrixTypes?.(faction.factionID) || []),
  ]));
  const plan = {};
  for (const faction of factions) {
    const types = new Set(requirements.forFaction(usage, faction.factionID));
    // Items the pilots use that no factory builds (hulls of other kinds, skins) still count.
    for (const typeID of usage.types(faction.factionID)) {
      if (deps.definitionByProduct(typeID) || deps.inventionSource(typeID)) types.add(typeID);
    }
    const cargo = [CARGO_FRIGATE_BY_FACTION[faction.factionID], ...CARGO_MODULES]
      .filter(Boolean).map(name => resolveName(name));
    const starting = STARTING_GRANT_MODULES.map(name => resolveName(name));
    plan[faction.factionID] = { ...faction, ...planFaction({ types, cargo, starting }, deps) };
  }
  return plan;
}

function gameDeps() {
  const database = require(path.join(ROOT, "server/src/gameStore"));
  const registry = require(path.join(ROOT, "server/src/services/inventory/itemTypeRegistry"));
  const exotic = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingExoticMaterials"));
  const catalog = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingEconomyCatalog"));
  const result = database.read("industryBlueprints", "/");
  const definitions = result && result.success && Array.isArray(result.data && result.data.blueprintDefinitions)
    ? result.data.blueprintDefinitions : [];
  const byProduct = new Map();
  for (const definition of definitions) {
    const product = definition.activities && definition.activities.manufacturing && Array.isArray(definition.activities.manufacturing.products)
      ? definition.activities.manufacturing.products.find(row => Number(row.typeID) === Number(definition.productTypeID)) : null;
    if (product && !byProduct.has(Number(definition.productTypeID))) byProduct.set(Number(definition.productTypeID), definition);
  }
  const invention = require(path.join(ROOT, "server/src/_secondary/exoticMaterials/factionInvention"));
  const matrix = matrixTypesByFaction();
  return {
    matrixTypes: factionID => matrix.get(Number(factionID)) || new Set(),
    definitionByProduct: typeID => byProduct.get(Number(typeID)) || null,
    advanced: typeID => catalog.getGood(typeID)?.factionRecipe?.kind === "advanced",
    pirateHull: typeID => catalog.isPirateFactionHull(Number(typeID)),
    inventionSource: typeID => {
      const good = catalog.getGood(typeID);
      const recipe = good ? invention.recipeFor(good, { catalog: exotic.getCatalog(), index: exotic.getIndex() }) : null;
      return recipe && recipe.kind === "t2-invention" && recipe.sourceProductTypeID > 0 ? recipe : null;
    },
    name: typeID => String(registry.resolveItemByTypeID(Number(typeID))?.name || typeID),
    definition: blueprintTypeID => definitions.find(row => Number(row.blueprintTypeID) === Number(blueprintTypeID)) || null,
  };
}

// All 443 cells and their alternate mining fits, including initially empty cells.
// Resolve each reviewed fit through the same profile and validation as genesis.
function matrixTypesByFaction() {
  const lore = require(path.join(ROOT, "server/src/space/npc/governance/loreFleetLadder"));
  const profiles = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/ambientTrafficNpcCatalog"));
  const loadout = require(path.join(ROOT, "server/src/space/npc/governance/actorLoadout"));
  const resolveFit = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingDeploymentFits"))
    .createDeploymentFitResolver(require(path.join(ROOT, "server/src/space/npc/npcData")));
  const types = new Map();
  const owners = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/factionProductionOwners"));
  const factionIDs = new Map(owners.EMPLOYERS.map(row => [row.factionName, Number(row.factionID)]));
  const cells = lore.listCells().concat(lore.getAlternateCells());
  for (const cell of cells) {
    const doctrine = lore.getDoctrine(cell.doctrineID);
    const actor = { role: doctrine.role };
    loadout.assignDoctrine(actor, doctrine, { profileID: profiles.getLoreProfileID(doctrine.doctrineID) });
    const fit = resolveFit(actor);
    if (!fit) throw new Error("BLUEPRINT_MATRIX_FIT_UNRESOLVED: " + cell.doctrineID);
    // Alternate metadata is built once from a Caldari representative, but
    // its declared faction names cover all nine employers. Use that authority
    // rather than assigning every alternate original to the representative.
    const factions = cell.factions.map(name => {
      const id = factionIDs.get(name);
      if (!id) throw new Error("BLUEPRINT_MATRIX_FACTION_UNKNOWN: " + name);
      return id;
    });
    for (const factionID of factions) {
      if (!types.has(factionID)) types.set(factionID, new Set());
      for (const item of fit.items) types.get(factionID).add(Number(item.typeID));
    }
  }
  return types;
}

// Builds the document's corporations from a plan. Every corporation of a faction
// lists the faction's whole set: the two custodians of an empire are one faction's
// industrial arms, and a station-owning custodian must keep building what its
// faction holds (no corporation loses a design except by being removed outright).
function rewriteDocument(document, plan, deps) {
  const next = JSON.parse(JSON.stringify(document));
  const byFactionName = new Map(Object.values(plan).map(row => [row.factionName, row]));
  for (const factionName of new Set(next.corporations.map(row => row.factionName))) {
    const row = byFactionName.get(factionName);
    if (!row) throw new Error(`no plan for ${factionName}`);
    const corporations = next.corporations.filter(c => c.factionName === factionName);
    const known = new Map();
    for (const corporation of corporations) for (const blueprint of corporation.blueprints) {
      if (!known.has(blueprint.blueprintTypeID)) known.set(blueprint.blueprintTypeID, blueprint);
    }
    const entries = [...row.originals.values()].sort((a, b) => a.blueprintTypeID - b.blueprintTypeID).map(original => {
      const definition = deps.definition(original.blueprintTypeID);
      return known.get(original.blueprintTypeID) || {
        blueprintTypeID: original.blueprintTypeID,
        blueprintName: String(definition?.blueprintName || `${deps.name(original.productTypeID)} Blueprint`),
        productTypeID: original.productTypeID,
        productName: deps.name(original.productTypeID),
        authorityClass: deps.pirateHull(original.productTypeID) ? "pirate_exception_bpo" : "genuine_normal_bpo",
      };
    });
    for (const corporation of corporations) corporation.blueprints = entries.map(entry => ({ ...entry }));
  }
  next.genesis = { ...next.genesis, corporations: next.corporations.length,
    blueprintInstances: next.corporations.reduce((sum, c) => sum + c.blueprints.length, 0) };
  next.listsGeneratedBy = "tools/build-faction-blueprint-lists.js";
  return next;
}

// The set of original blueprint type IDs a document lists for one faction name.
function listedForFaction(document, factionName) {
  const set = new Map();
  for (const corporation of document.corporations) if (corporation.factionName === factionName) {
    for (const blueprint of corporation.blueprints) set.set(blueprint.blueprintTypeID, blueprint);
  }
  return set;
}

function main(argv) {
  const write = argv.includes("--write");
  const evidenceAt = argv.includes("--evidence") ? argv[argv.indexOf("--evidence") + 1] : null;
  require(path.join(ROOT, "server/tests/helpers/testEnv"))({ livingEconomy: true });
  const world = require(path.join(ROOT, "server/tests/helpers/referenceData")).linkWorldData();
  if (!world.available) throw new Error(`reference data unavailable: ${world.reason}. Run with EVEJS_TEST_WORLD=1.`);
  const universe = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingUniverseRuntime")).createLivingUniverseRuntime();
  universe._testing.setRuntimeStateForTest(universe.plan.buildPopulationPlan(POPULATION, 1_700_000_000_000, POPULATION_OPTIONS));
  const industry = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingEconomyIndustry"));
  const deps = gameDeps();
  const { itemTypeIDByName } = require(path.join(ROOT, "server/src/space/npc/governance/doctrineAuthoring"));
  const plan = computePlan({ universe, requirements: industry._testing.factionRequirements,
    catalog: require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingEconomyCatalog")),
    employers: require(path.join(ROOT, "server/src/space/npc/ambientTraffic/factionProductionOwners")),
    deps, resolveName: name => itemTypeIDByName(name, "faction blueprint lists") });
  const document = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const next = rewriteDocument(document, plan, deps);
  const report = {};
  for (const row of Object.values(plan)) {
    const before = listedForFaction(document, row.factionName), after = listedForFaction(next, row.factionName);
    const names = ids => [...ids].map(id => (before.get(id) || after.get(id))?.productName || String(id)).sort();
    report[row.factionName] = { before: before.size, after: after.size,
      added: names([...after.keys()].filter(id => !before.has(id))),
      removed: names([...before.keys()].filter(id => !after.has(id))),
      unresolved: row.unresolved.map(u => ({ ...u, name: deps.name(u.typeID) })) };
    console.log(`${row.factionName}: ${before.size} -> ${after.size} (+${report[row.factionName].added.length} -${report[row.factionName].removed.length}), unresolved ${row.unresolved.length}`);
  }
  if (evidenceAt) fs.writeFileSync(evidenceAt, JSON.stringify(report, null, 1));
  if (write) {
    fs.writeFileSync(DATA_FILE, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`wrote ${path.relative(ROOT, DATA_FILE)}`);
  } else console.log("dry run: nothing written (use --write)");
  process.exit(0);
}

module.exports = { CARGO_FRIGATE_BY_FACTION, CARGO_MODULES, STARTING_GRANT_MODULES, planFaction, computePlan,
  gameDeps, rewriteDocument, listedForFaction, matrixTypesByFaction, DATA_FILE, POPULATION, POPULATION_OPTIONS };
if (require.main === module) main(process.argv.slice(2));
