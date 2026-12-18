// Port 261126.2 (R7d2, R28/419e068c row): the tables whose R7c ROW_GROUPS differ from stock (mapTelemetry +livingActivity,
// planetRuntimeState +customsOperationReceipts, npcRuntimeState LU groups) are converted by convertTable and then LOADED through the
// ship runtime (sqliteStore.init + loadExistingTableObject): the loaded object must equal the source object. RED when the converter
// and the runtime disagree about groups (wrapper rows turned into rows the runtime reads differently, or refused by the typed schema).
// structures (array row) is covered by portConversionStructuresRuntimeLoad.test.js.
"use strict";

require("./helpers/isolatedGameStore");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const sqliteStore = require("../src/gameStore/sqliteStore");
const { installRuntimeTable, markSharedSchema } = require("../src/gameStore/shared-schema/install");
const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");

const SCHEMA = new Map(TYPED_TABLES);
const SEP = sqliteStore.ROW_KEY_SEP;

const OBJECTS = {
  mapTelemetry: () => ({
    _meta: { schemaVersion: 1 },
    visitsByCharacterID: { 90000001: { lastSolarSystemID: 30000142, systems: { 30000142: { solarSystemID: 30000142, visits: 2, lastDateTime: "134100000000000000", lastDateTimeMs: 1764300000000 } } } },
    jumpEvents: [],
    livingActivity: { 0: { hour: 490000, jumps: [[30000142, 3], [30000144, 1]], kills: [[30000142, 2]] }, 7: { hour: 490007, jumps: [], kills: [] } },
  }),
  // npcRuntimeState: two LU groups (R7c ROW_GROUPS, absent in stock) with one entity each + a plain scope row. Typed rows are
  // fragment documents, so the entity shapes are free-form; whether the typed schema takes these rows is part of what this row proves.
  npcRuntimeState: () => ({
    livingUniverseScope: { version: 1, pilots: {} },
    livingUniverseRetirementsV2: { 11: { id: 11, reason: "old age", at: 1764300000000 } },
    livingUniverseOffgridKillsV2: { 5: { id: 5, system: 30000142, count: 2 } },
  }),
  planetRuntimeState: () => ({
    schemaVersion: 1, nextIDs: { pinID: 3, routeID: 2, launchID: 2 },
    resourcesByPlanetID: {}, coloniesByKey: {}, launchesByID: {}, acceptedNetworkEditsByKey: {},
    networkEditReceiptsByKey: {}, customsOperationReceipts: {},
  }),
};

// Legacy (pre-conversion) rows = what LU's own store writes: wrapper `{}` skeleton per group + one row per entity.
function legacyRows(table) {
  return Object.entries(sqliteStore.explodeToRows(table, OBJECTS[table]()));
}

// The two converter shapes the ruling compares: "r7c" = the converter reads the ship (LU) groups, "stock" = the stock-261126.2 groups
// for the tables whose LU groups differ (mapTelemetry without livingActivity, planetRuntimeState with the stock list).
const STOCK_GROUPS = {
  mapTelemetry: ["visitsByCharacterID"],
  npcRuntimeState: [],
  planetRuntimeState: ["resourcesByPlanetID", "coloniesByKey", "launchesByID", "acceptedNetworkEditsByKey", "networkEditReceiptsByKey", "customsOperationReceipts"],
};
function freshConverter(shape) {
  const modulePath = require.resolve("../src/gameStore/migrateSharedStore");
  delete require.cache[modulePath];
  const real = sqliteStore.rowGroupsForLayout;
  if (shape === "stock") sqliteStore.rowGroupsForLayout = (table, shared) => STOCK_GROUPS[table] || real(table, shared);
  try { return require(modulePath).convertTable; } finally { sqliteStore.rowGroupsForLayout = real; delete require.cache[modulePath]; }
}

function convertAndLoad(t, table, rows, expected, shape = "r7c") {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "grouprt-"));
  const file = path.join(dir, "store.sqlite");
  const db = new Database(file);
  db.pragma("foreign_keys = ON");
  for (const [name, schema] of TYPED_TABLES) { if (name === table) break; installRuntimeTable(db, name, schema); }
  db.exec(`CREATE TABLE "${table}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, ?)`);
  for (const [key, doc] of rows) insert.run(key, JSON.stringify(doc));
  const convertTable = freshConverter(shape);
  const careerPlan = require("../src/gameStore/careerSaveRetirement").prepare(() => []);
  db.transaction(() => convertTable(db, table, SCHEMA.get(table), [], [], [], careerPlan)).immediate();
  markSharedSchema(db);
  db.close();
  sqliteStore.init(file);
  t.after(() => { sqliteStore.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const loaded = sqliteStore.loadExistingTableObject(table);
  assert.deepStrictEqual(loaded, expected, `${table} (${shape} converter): load`);
  // save through the ship runtime's own row layout, reload: still equal
  const saved = sqliteStore.explodeToRows(table, loaded);
  sqliteStore.applyDirectBatch(table, Object.entries(saved).map(([k, v]) => [k, JSON.stringify(v)]), []);
  assert.deepStrictEqual(sqliteStore.loadExistingTableObject(table), expected, `${table} (${shape} converter): save + reload`);
}

for (const shape of ["r7c", "stock"]) {
  for (const table of Object.keys(OBJECTS)) {
    test(`${table} [${shape} groups in the converter]: converted LU rows load through the ship runtime, save, reload equal to the source`, (t) => {
      convertAndLoad(t, table, legacyRows(table), OBJECTS[table](), shape);
    });
  }
}

// Not asserted here: an UNSPLIT whole-group blob (livingActivity as one object row). TO run a60a903cc: convertTable refused it
// ("Invalid map_living_activity_slots_collection field or shape"); the converter inserts a blob-split group's wrapper AFTER its entity
// rows and a stock-shape converter inserts the blob whole. Real LU stores are already split (wrapper + entity rows, as above), and this
// is the converter of 3f2c32d2b unchanged by the structures fix - a follow-up question for step 3, not part of the structures fix.
