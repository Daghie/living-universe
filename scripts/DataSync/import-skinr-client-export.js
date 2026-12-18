"use strict";

// Builds the SKINR component authority and the SKINR sequencing tier tables from
// client records extracted by DatabaseCreator. Point it at the records for the
// same build as the public SDE.
//
//   node scripts/DataSync/import-skinr-client-export.js --export <folder with ship_skin_design_components.jsonl>
//        [--item-types <itemTypes data.json | SDE jsonl folder>] --out <scratch folder> [--check]
//
// What it writes to the scratch folder:
//   shipSkinComponentAuthority  every design component, category, slot and slot configuration the client has,
//                               and the physical items that grant rights to a component
//   shipSkinSequencingAuthority client thresholds, ship groups and skill rules;
//                               rates and the base saved-design budget come from skinrEconomy.json
// Market fees and optional local catalogues are server policy. This scratch tool checks any local catalogue
// against client types; fresh setup uses empty catalogue defaults and the same explicit economy policy.
// --check writes nothing and exits 1 when the files would change.
//
// Item types are read from --item-types: an itemTypes table (data.json) or the public SDE folder for the same build.
// By default the SDE folder _local/sde/eve-online-static-data-<export build>-jsonl is used, then
// the store's itemTypes table.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { buildSequencingEconomy } = require("../../tools/DatabaseCreator/build-skinr-economy");

const REPO_ROOT = path.resolve(__dirname, "../..");
const SHIP_CATEGORY_ID = 6;
// The client names a projection mode; the wire contract numbers them.
const PROJECTION_MODE = Object.freeze({ Clamp: 0, Repeat: 1, Border: 2 });
const IMPORTER = "scripts/DataSync/import-skinr-client-export.js";

function readJsonl(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}
function sha256(bytes) { return crypto.createHash("sha256").update(bytes).digest("hex"); }
function sortedRows(rows, key = "_key") { return [...rows].sort((a, b) => Number(a[key]) - Number(b[key])); }
function projectionMode(value, componentID) {
  if (!Object.hasOwn(PROJECTION_MODE, value)) throw new Error(`Component ${componentID}: unknown projection mode ${value}`);
  return PROJECTION_MODE[value];
}

function readExport(exportDir) {
  const read = name => {
    const file = path.join(exportDir, `${name}.jsonl`);
    if (!fs.existsSync(file)) throw new Error(`Missing ${file}`);
    const bytes = fs.readFileSync(file);
    return { rows: bytes.toString("utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)), sha256: sha256(bytes) };
  };
  let meta = {};
  const metaFile = path.join(exportDir, "_sde.jsonl");
  if (fs.existsSync(metaFile)) meta = readJsonl(metaFile)[0] || {};
  const tables = {};
  for (const name of ["ship_skin_design_components", "ship_skin_design_component_categories",
    "ship_skin_design_component_point_values", "ship_skin_design_tier_thresholds",
    "ship_cosmetic_slots", "ship_cosmetic_slot_configurations", "types"]) tables[name] = read(name);
  const build = Number(meta.clientBuild || path.basename(exportDir).match(/(\d{6,})/)?.[1]);
  if (!Number.isSafeInteger(build)) throw new Error("Cannot tell the client build of the export; _sde.jsonl has no clientBuild");
  const contractsFile = path.join(exportDir, "skinr-contracts.json");
  if (!fs.existsSync(contractsFile)) throw new Error("Missing skinr-contracts.json; export client records with this release");
  const contracts = JSON.parse(fs.readFileSync(contractsFile, "utf8"));
  if (contracts.source?.build !== build) throw new Error("SKINR skill contracts are for a different client build");
  return { build, generatedAt: meta.generatedAt || null, tables, contracts };
}

// A map of typeID to category for every type the server will have an item for.
function readItemTypes(itemTypesArg, build) {
  const checkedBuild = (value, file) => {
    const found = Number(value);
    if (!Number.isSafeInteger(found) || found !== build) {
      throw new Error(`Item types at ${file} must report build ${build}; found ${value ?? "no build metadata"}`);
    }
    return found;
  };
  const candidates = [];
  if (itemTypesArg) candidates.push(path.resolve(itemTypesArg));
  else {
    candidates.push(path.join(REPO_ROOT, "_local/sde", `eve-online-static-data-${build}-jsonl`));
    candidates.push(path.join(REPO_ROOT, "_local/gameStore/data/itemTypes/data.json"));
  }
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (fs.statSync(candidate).isDirectory()) {
      const groups = new Map(readJsonl(path.join(candidate, "groups.jsonl")).map(row => [Number(row._key), Number(row.categoryID)]));
      const types = new Map(readJsonl(path.join(candidate, "types.jsonl")).map(row => [Number(row._key), groups.get(Number(row.groupID)) ?? null]));
      const sde = readJsonl(path.join(candidate, "_sde.jsonl"))[0] || {};
      return { categoryByTypeID: types, source: candidate, build: checkedBuild(sde.buildNumber, candidate) };
    }
    const table = JSON.parse(fs.readFileSync(candidate, "utf8"));
    return { categoryByTypeID: new Map(table.types.map(row => [Number(row.typeID), Number(row.categoryID)])),
      source: candidate, build: checkedBuild(table.source?.buildNumber, candidate) };
  }
  throw new Error(`No item types found; pass --item-types (looked at ${candidates.join(", ")})`);
}

function buildComponentAuthority(client, itemTypes, previous) {
  const { tables } = client;
  const categories = {};
  for (const row of sortedRows(tables.ship_skin_design_component_categories.rows)) {
    categories[row._key] = { categoryID: row._key, internalName: row.name, name: row.name, nameTextID: 0, descriptionTextID: 0 };
  }
  const points = {};
  for (const row of tables.ship_skin_design_component_point_values.rows) {
    const { _key, ...byRarity } = row;
    points[_key] = byRarity;
  }
  const source = sortedRows(tables.ship_skin_design_components.rows);
  // A physical item that two components both claim cannot say which one it grants. Refuse both, as before.
  const ownersByTypeID = new Map();
  for (const row of source) {
    for (const item of row.associated_type_ids) {
      if (!ownersByTypeID.has(item.type_id)) ownersByTypeID.set(item.type_id, new Set());
      ownersByTypeID.get(item.type_id).add(row._key);
    }
  }
  const ambiguous = [...ownersByTypeID].filter(([, owners]) => owners.size > 1).map(([typeID]) => typeID).sort((a, b) => a - b);
  const rejected = new Set();
  const componentsByID = {};
  const itemsByTypeID = {};
  for (const row of source) {
    if (!categories[row.category]) throw new Error(`Component ${row._key}: unknown category ${row.category}`);
    const pointsValue = points[row.category]?.[row.rarity];
    if (!Number.isFinite(pointsValue)) throw new Error(`Component ${row._key}: no point value for category ${row.category} rarity ${row.rarity}`);
    const associatedItems = [];
    for (const item of row.associated_type_ids) {
      if (!itemTypes.categoryByTypeID.has(item.type_id)) { rejected.add(item.type_id); continue; }
      if (ownersByTypeID.get(item.type_id).size > 1) continue;
      const licenseType = item.license_uses_granted === -1 ? "infinite" : "finite";
      associatedItems.push({ typeID: item.type_id, licenseUsesGranted: item.license_uses_granted, licenseType });
      itemsByTypeID[item.type_id] = { typeID: item.type_id, componentID: row._key, categoryID: row.category,
        licenseUsesGranted: item.license_uses_granted, licenseType };
    }
    componentsByID[row._key] = {
      componentID: row._key,
      categoryID: row.category,
      categoryInternalName: categories[row.category].internalName,
      internalName: row.internal_name || "",
      nameTextID: row.name,
      descriptionTextID: row.description || 0,
      rarity: row.rarity,
      pointsValue,
      disallowedSlotIDs: row.disallowed_slots || [],
      projection: { typeU: projectionMode(row.projection_type_u, row._key), typeV: projectionMode(row.projection_type_v, row._key) },
      sequenceBinder: { typeID: row.sequence_binder.item_type_id, count: row.sequence_binder.count },
      published: Boolean(row.published),
      associatedItems,
    };
  }
  const slotsByID = {};
  for (const row of sortedRows(tables.ship_cosmetic_slots.rows)) {
    slotsByID[row._key] = { slotID: row._key, categoryID: row.category, internalName: String(row.internal_name),
      nameTextID: row.name, descriptionTextID: row.description, allowedComponentCategoryIDs: row.allowed_design_component_categories };
  }
  // Lowest priority first: the first configuration that lists a ship wins and "allow all ships" must come last.
  const slotConfigurations = [...tables.ship_cosmetic_slot_configurations.rows]
    .sort((a, b) => a.priority - b.priority || a._key - b._key)
    .map(row => ({ configurationID: row._key, name: row.name, priority: row.priority, allowAllShips: Boolean(row.allow_all_ships),
      shipTypeIDs: row.ships || [], slotIDs: row.config || [] }));
  const dropped = Object.keys(previous?.componentsByID || {}).filter(id => !componentsByID[id]);
  return {
    version: 1,
    source: {
      authority: "Installed client SKINR static records",
      build: String(client.build),
      generatedAt: client.generatedAt,
      importedBy: IMPORTER,
      sourceSha256: sha256(Buffer.from(JSON.stringify({
        components: tables.ship_skin_design_components.sha256, categories: tables.ship_skin_design_component_categories.sha256,
        pointValues: tables.ship_skin_design_component_point_values.sha256, slots: tables.ship_cosmetic_slots.sha256,
        slotConfigurations: tables.ship_cosmetic_slot_configurations.sha256 }))),
      targetBuild: itemTypes.build,
      compatibility: "Client component/category/slot wire contract; physical items restricted to the target itemTypes",
      excludedPhysicalTypeIDs: [...rejected].sort((a, b) => a - b),
      ambiguousPhysicalTypeIDs: ambiguous,
      componentsRemovedSincePreviousImport: dropped.map(Number).sort((a, b) => a - b),
    },
    categoriesByID: categories,
    componentsByID,
    itemsByTypeID,
    slotsByID,
    slotConfigurations,
  };
}

function buildSkillRules(contracts, savedDesignBase) {
  const levels = (rows, factor = 1) => Object.fromEntries(Object.entries(rows).map(([typeID, values]) => [typeID,
    Array.from({ length: 5 }, (_, i) => {
      if (!Number.isFinite(values[i + 1])) throw new Error(`Missing client SKINR skill ${typeID} level ${i + 1}`);
      return values[i + 1] * factor;
    })]));
  const { sequencing, trading, savedDesigns } = contracts;
  return {
    maxRuns: { base: sequencing.max_runs_default, skills: levels(sequencing.max_runs_added_by_skill_and_level) },
    maxConcurrentJobs: { base: sequencing.max_concurrent_jobs_default,
      skills: levels(sequencing.max_concurrent_jobs_added_by_skill_and_level) },
    durationBonusPercent: { skills: levels(sequencing.sequencing_time_bonus_by_skill_and_level, 100) },
    maxConcurrentListings: { base: trading.max_concurrent_listings_default,
      skills: levels(trading.max_concurrent_listings_added_by_skill_and_level) },
    taxReductionPercent: { skills: levels(trading.tax_rate_percent_reduction_per_level) },
    maxSavedDesigns: { base: savedDesignBase, skills: levels(savedDesigns.max_saved_designs_added_by_skill_and_level) },
  };
}

function buildSequencingAuthority(client, itemTypes, economyPolicy) {
  const thresholdsByGroupID = {};
  for (const row of sortedRows(client.tables.ship_skin_design_tier_thresholds.rows)) {
    const { _key, ...tiers } = row;
    thresholdsByGroupID[_key] = Object.fromEntries(Object.entries(tiers).sort((a, b) => Number(a[0]) - Number(b[0])));
  }
  // A ship's sequencing group is its ship tree group, which the client types file calls isisGroupID.
  const shipGroupIDByTypeID = {};
  for (const row of sortedRows(client.tables.types.rows)) {
    if (itemTypes.categoryByTypeID.get(row._key) !== SHIP_CATEGORY_ID || !row.isisGroupID) continue;
    shipGroupIDByTypeID[row._key] = row.isisGroupID;
  }
  // skin_tier.py appends the zero threshold; nineteen upper bounds define twenty tiers.
  const maxTier = 1 + Math.max(...Object.values(thresholdsByGroupID).flatMap((tiers) => Object.keys(tiers).map(Number)));
  if (!Number.isSafeInteger(maxTier) || maxTier < 1) throw new Error("Missing client SKINR tier thresholds");
  const { savedDesignBase, ...localPolicy } = buildSequencingEconomy(maxTier, economyPolicy);
  return {
    ...localPolicy,
    maxTier,
    skills: buildSkillRules(client.contracts, savedDesignBase),
    source: { ...localPolicy.source,
      skillAuthority: "Installed client sequencing, trading and saved-design constants",
      clientSkillContracts: client.contracts.source,
      savedDesignBaseAuthority: "Server policy base budget; absent from the client skill constant modules",
      thresholdAuthority: "Installed client SKINR tier thresholds",
      thresholdBuild: String(client.build),
      thresholdSourceSha256: sha256(Buffer.from(JSON.stringify({ thresholds: client.tables.ship_skin_design_tier_thresholds.sha256, types: client.tables.types.sha256 }))),
      targetBuild: itemTypes.build,
      importedBy: IMPORTER },
    thresholdsByGroupID,
    shipGroupIDByTypeID,
  };
}

// Validate locally authored catalogue designs against matching client types.
function checkStoreCatalogue(storeAuthority, componentAuthority, itemTypes) {
  const problems = [];
  const walk = (value, visit) => {
    if (Array.isArray(value)) value.forEach(item => walk(item, visit));
    else if (value && typeof value === "object") {
      visit(value);
      Object.values(value).forEach(item => walk(item, visit));
    }
  };
  for (const [hex, design] of Object.entries(storeAuthority.designsByHex || {})) {
    if (itemTypes.categoryByTypeID.get(design.shipTypeID) !== SHIP_CATEGORY_ID) problems.push(`${hex}: ship ${design.shipTypeID} is not a ship`);
    for (const slot of design.layout?.slots || []) {
      walk(slot.configuration, node => {
        const id = node.coating?.sequential ?? node.pattern?.sequential;
        if (id !== undefined && !componentAuthority.componentsByID[id]) problems.push(`${hex}: component ${id} is not in the authority`);
      });
    }
  }
  return problems;
}

function writeTable(outputRoot, table, document, check) {
  const file = path.join(outputRoot, table, "data.json");
  const text = `${JSON.stringify(document, null, 2)}\n`;
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") : null;
  const changed = current !== text;
  if (changed && !check) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  return { table, file, changed };
}

function run(options) {
  if (!options.out) throw new Error("--out <scratch folder> is required");
  const outputRoot = path.resolve(options.out);
  const client = readExport(path.resolve(options.export));
  const itemTypes = readItemTypes(options.itemTypes, client.build);
  const readExisting = table => {
    const file = path.join(outputRoot, table, "data.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  };
  const components = buildComponentAuthority(client, itemTypes, readExisting("shipSkinComponentAuthority"));
  const sequencing = buildSequencingAuthority(client, itemTypes);
  const store = readExisting("shipSkinStoreAuthority");
  const storeProblems = store ? checkStoreCatalogue(store, components, itemTypes) : [];
  const writes = [
    writeTable(outputRoot, "shipSkinComponentAuthority", components, options.check),
    writeTable(outputRoot, "shipSkinSequencingAuthority", sequencing, options.check),
  ];
  return { build: client.build, itemTypesSource: itemTypes.source, itemTypesBuild: itemTypes.build,
    components: Object.keys(components.componentsByID).length,
    unpublishedComponents: Object.values(components.componentsByID).filter(row => !row.published).length,
    physicalItemMappings: Object.keys(components.itemsByTypeID).length,
    excludedPhysicalTypeIDs: components.source.excludedPhysicalTypeIDs, ambiguousPhysicalTypeIDs: components.source.ambiguousPhysicalTypeIDs,
    componentsRemovedSincePreviousImport: components.source.componentsRemovedSincePreviousImport,
    slots: Object.keys(components.slotsByID).length, slotConfigurations: components.slotConfigurations.length,
    sequencingShipTypes: Object.keys(sequencing.shipGroupIDByTypeID).length, tierGroups: Object.keys(sequencing.thresholdsByGroupID).length,
    storeDesignsChecked: store ? Object.keys(store.designsByHex).length : 0, storeProblems,
    writes: writes.map(({ table, changed }) => ({ table, changed })) };
}

function parseArguments(argv) {
  const options = { check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--check") options.check = true;
    else if (["--export", "--item-types", "--out"].includes(argument) && argv[index + 1]) options[argument === "--item-types" ? "itemTypes" : argument.slice(2)] = argv[++index];
    else throw new Error(`Unknown or incomplete argument: ${argument}`);
  }
  if (!options.export) throw new Error("Usage: node scripts/DataSync/import-skinr-client-export.js --export <client export folder> [--item-types <path>] --out <scratch folder> [--check]");
  return options;
}

if (require.main === module) {
  try {
    const result = run(parseArguments(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.storeProblems.length) process.exitCode = 2;
    else if (parseArguments(process.argv.slice(2)).check && result.writes.some(row => row.changed)) process.exitCode = 1;
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
module.exports = { run, buildComponentAuthority, buildSequencingAuthority, buildSkillRules, checkStoreCatalogue, readExport, readItemTypes, PROJECTION_MODE };
