"use strict";

// Which catalogs exist, in one place.
//
// There were two hardcoded lists of them and they were not the same list.
// `npcData.js` named seven row sources by hand; `npcDoctrineFitIntegrity.test.js`
// named four doctrine catalogs by hand. A new catalog is therefore covered by
// the sweep only if whoever wrote it remembered to edit a test in another
// directory -- and the alliance war catalog is the proof that nobody does:
// it sat outside the sweep until it had grown from six fits to twenty-four.
//
// So the lists live here, and both readers iterate them. Registering a catalog
// *is* covering it. A guard test walks the governance directory and fails on a
// `*DoctrineCatalog.js` that is not registered, which is the half a registry
// cannot do for itself.
//
// Everything is required lazily. This module is on `npcData`'s require path, so
// pulling four catalogs in at the top would undo the laziness each of them was
// given.

const path = require("path");

function load(relativePath) {
  return require(path.join(__dirname, relativePath));
}

// The catalogs that author doctrines: a hull, a fit, a role, a band, a pilot.
// Every one of these is swept by npcDoctrineFitIntegrity.test.js.
const DOCTRINE_CATALOGS = Object.freeze([
  Object.freeze({ key: "loreFleet", file: "loreFleetDoctrineCatalog.js",
    getDoctrines: () => load("./loreFleetDoctrineCatalog").getLoreFleetDoctrines() }),
  Object.freeze({ key: "shipFetch", file: "shipFetchDoctrineCatalog.js",
    getDoctrines: () => load("./shipFetchDoctrineCatalog").getShipFetchDoctrines() }),
  Object.freeze({
    key: "multiRoleMining",
    file: "multiRoleMiningDoctrineCatalog.js",
    getDoctrines: () => load("./multiRoleMiningDoctrineCatalog").getMultiRoleMiningDoctrines(),
  }),
  Object.freeze({
    key: "traffic",
    file: "trafficDoctrineCatalog.js",
    getDoctrines: () => load("./trafficDoctrineCatalog").getTrafficDoctrines(),
  }),
  Object.freeze({
    key: "regionalTraffic",
    file: "regionalTrafficDoctrineCatalog.js",
    getDoctrines: () => load("./regionalTrafficDoctrineCatalog").getRegionalTrafficDoctrines(),
  }),
  Object.freeze({
    key: "industrialCrew",
    file: "industrialCrewDoctrineCatalog.js",
    getDoctrines: () => load("./industrialCrewDoctrineCatalog").getIndustrialCrewDoctrines(),
  }),
  Object.freeze({
    key: "allianceWar",
    file: "allianceWarDoctrineCatalog.js",
    getDoctrines: () => load("./allianceWarDoctrineCatalog").getAllianceWarDoctrines(),
  }),
  Object.freeze({
    key: "imperialProcession",
    file: "imperialProcessionDoctrineCatalog.js",
    getDoctrines: () => load("./imperialProcessionDoctrineCatalog")
      .getImperialProcessionDoctrines(),
  }),
  // The 416 imported doctrine packages, read out of the authority file rather
  // than authored here.
  Object.freeze({
    key: "package",
    file: "packageDoctrineCatalog.js",
    // The import, then our tackler variants of its ladder rungs.
    getDoctrines: () => [...load("./packageDoctrineCatalog").getPackageDoctrines(),
      ...load("./packageDoctrineCatalog").getPackageTacklerVariants()],
  }),
]);

// Every module that contributes generated rows to the NPC tables, in the order
// `getRawNpcRows` used to spell out by hand. Order is load-bearing: rows are
// concatenated after the authored ones and the first row with an ID wins the
// index, so moving an entry moves which definition a duplicate ID resolves to.
const NPC_ROW_SOURCES = Object.freeze([
  Object.freeze({ key: "shipFetch",
    getRows: table => load("./shipFetchDoctrineCatalog").getShipFetchGeneratedRows(table) }),
  Object.freeze({
    key: "empireSecurity",
    getRows: (tableName) => load("../empireSecurity/empireSecurityNpcCatalog")
      .getEmpireSecurityGeneratedRows(tableName),
  }),
  Object.freeze({
    key: "ambientTraffic",
    getRows: (tableName) => load("../ambientTraffic/ambientTrafficNpcCatalog")
      .getAmbientTrafficGeneratedRows(tableName),
  }),
  Object.freeze({
    key: "capitals",
    getRows: (tableName) => load("../capitals/capitalNpcCatalog")
      .getCapitalNpcGeneratedRows(tableName),
  }),
  Object.freeze({
    key: "trigDrifter",
    getRows: (tableName) => load("../trigDrifter/trigDrifterNpcCatalog")
      .getTrigDrifterGeneratedRows(tableName),
  }),
  Object.freeze({
    key: "abyssal",
    getRows: (tableName) => load("../abyssal/abyssalNpcCatalog")
      .getAbyssalNpcGeneratedRows(tableName),
  }),
  // Added by EveJS 0.12.9, which reads it from npcData.js directly. It sits here
  // in the position upstream gives it -- after abyssal, ahead of the mod's own
  // sources -- because the first row with an ID wins the index.
  Object.freeze({
    key: "mining",
    getRows: (tableName) => load("../miningNpcCatalog")
      .getMiningNpcGeneratedRows(tableName),
  }),
  // Added by EveJS 261018.1 straight after mining, for the same reason.
  Object.freeze({
    key: "homefront",
    getRows: (tableName) => load("../homefrontNpcCatalog")
      .getHomefrontNpcGeneratedRows(tableName),
  }),
  Object.freeze({
    key: "industrialCrew",
    getRows: (tableName) => load("./industrialCrewDoctrineCatalog")
      .getIndustrialCrewGeneratedRows(tableName),
  }),
  Object.freeze({
    key: "allianceWar",
    getRows: (tableName) => load("./allianceWarDoctrineCatalog")
      .getAllianceWarGeneratedRows(tableName),
  }),
  // Seven showpiece hulls. Like the packages below, no spawn group, pool or
  // population plan names them: the rows make them addressable and put no hull
  // in space. _secondary/imperialProcession.js spawns them by profile ID.
  Object.freeze({
    key: "imperialProcession",
    getRows: (tableName) => load("./imperialProcessionDoctrineCatalog")
      .getImperialProcessionGeneratedRows(tableName),
  }),
  // Last, and it matters here more than anywhere else on this list. 416 rows is
  // more than every other source combined, and the first row with an ID wins
  // the index -- so a package profile can never shadow an existing one, only be
  // shadowed. Nothing spawns these: no spawn group, pool or population plan
  // names a package profile, so the rows make them addressable and put no hull
  // in space.
  Object.freeze({
    key: "package",
    getRows: (tableName) => load("./packageDoctrineCatalog")
      .getPackageGeneratedRows(tableName),
  }),
  // The wing tackler variants of the ladder rungs (owner, 28 Oct 2026).
  Object.freeze({
    key: "packageTackler",
    getRows: (tableName) => load("./packageDoctrineCatalog")
      .getPackageTacklerGeneratedRows(tableName),
  }),
]);

function listDoctrineCatalogs() {
  return [...DOCTRINE_CATALOGS];
}

function listNpcRowSources() {
  return [...NPC_ROW_SOURCES];
}

// Five of the seven sources hand back the same cached array every call; two
// build a fresh clone. `npcData` compares row identity to decide whether its
// index is stale, so a source that clones can never compare equal to itself and
// would rebuild the index on every read. Memoised here instead, once per source
// and table -- every source derives its rows from frozen module data that does
// not change after load, which is why the five already do this themselves.
const memoisedRowsBySourceKey = new Map();

function readSourceRows(source, tableName) {
  let byTable = memoisedRowsBySourceKey.get(source.key);
  if (!byTable) {
    byTable = new Map();
    memoisedRowsBySourceKey.set(source.key, byTable);
  }
  if (!byTable.has(tableName)) {
    const rows = source.getRows(tableName);
    byTable.set(tableName, Array.isArray(rows) ? rows : []);
  }
  return byTable.get(tableName);
}

// Sources a running service adds after load: a mod whose rows come from its own
// data (player corp members' career doctrines). They go after every static
// source, so they can never shadow a stock ID, and each registration bumps a
// revision that npcData folds into its index key so the rows become
// addressable at once.
const runtimeRowSources = new Map();
let runtimeRowSourceRevision = 0;

function registerRuntimeNpcRowSource(source = {}) {
  const key = String(source.key || "").trim();
  if (!key || typeof source.getRows !== "function") {
    return { success: false, errorMsg: "NPC_ROW_SOURCE_INVALID" };
  }
  if (NPC_ROW_SOURCES.some((entry) => entry.key === key)) {
    return { success: false, errorMsg: "NPC_ROW_SOURCE_KEY_TAKEN" };
  }
  runtimeRowSources.set(key, Object.freeze({ key, getRows: source.getRows }));
  memoisedRowsBySourceKey.delete(key);
  runtimeRowSourceRevision += 1;
  return { success: true, data: { key, revision: runtimeRowSourceRevision } };
}

function unregisterRuntimeNpcRowSource(key) {
  const removed = runtimeRowSources.delete(String(key || "").trim());
  if (removed) {
    memoisedRowsBySourceKey.delete(String(key).trim());
    runtimeRowSourceRevision += 1;
  }
  return removed;
}

function getRuntimeRowSourceRevision() {
  return runtimeRowSourceRevision;
}

// `[{ key, rows }]` for one table, in registration order.
function collectNpcRows(tableName) {
  return [...NPC_ROW_SOURCES, ...runtimeRowSources.values()].map((source) => ({
    key: source.key,
    rows: readSourceRows(source, tableName),
  }));
}

// Every doctrine in the tree, labelled with the catalog that authored it. The
// sweep iterates this rather than a list of its own.
function listAllDoctrines() {
  return DOCTRINE_CATALOGS.map((catalog) => ({
    key: catalog.key,
    file: catalog.file,
    doctrines: catalog.getDoctrines(),
  }));
}

module.exports = {
  DOCTRINE_CATALOGS,
  NPC_ROW_SOURCES,
  collectNpcRows,
  getRuntimeRowSourceRevision,
  listAllDoctrines,
  listDoctrineCatalogs,
  listNpcRowSources,
  registerRuntimeNpcRowSource,
  unregisterRuntimeNpcRowSource,
};
