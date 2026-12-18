// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// In-place additions to a shared save that keep the schema version. Each
// upgrade checks for itself, so running them on every open is cheap and safe.
// The additions below were made to schema 35. A schema 36 save is built from
// the current schema (a new store or the offline save upgrade), so it already
// has every one of them.

const { corporationGovernanceSchemas, voteCaseResultFields } = require("./corporationGovernanceSchemas");
const { missionSettlementSchema, finalizationResultAddedFields } = require("./missionSettlementSchema");
const { bountySchemas, npcSecurityRecoveryOwnerField } = require("./bountySchemas");
const { dungeonSchema } = require("./dungeonSchema");
const { missionRuntimeSchema } = require("./missionRuntimeSchema");
const {
  DOCKED_CAPACITOR_COLUMN,
  STRUCTURE_DAMAGE_BASIS_COLUMN,
  NULLIFIER_COOLDOWNS_COLUMN,
  ISSUED_COMBAT_AMMO_COLUMN,
  ISSUED_REARM_COLUMN,
  inventorySchema,
} = require("./inventorySchema");
const { PAID_MINING_OPERATION_TABLE, miningSchemas } = require("./miningSchemas");
const { CORPORATION_MAIN_RESERVE_COLUMN, walletSchema } = require("./walletSchema");
const {
  CORP_MINING_HOLD_COLUMN, ISSUED_VICTORY_COLUMN, ISSUED_IMPACT_HISTORY_COLUMN,
  CORP_ENCOUNTER_WRECK_REF_COLUMN, npcCargoSchemas,
} = require("./npcCargoSchemas");
const { ASSIGNED_REPAIR_TABLE, repairOperationSchema } = require("./repairSchema");
const { DIGEST_COLUMN, digestColumnDefinition, elementJson } = require("./nestedRecordSql");
const { eventProgressSchemas } = require("./eventProgressSchemas");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { sovereigntySchema, devIndexActivityFields } = require("./sovereigntySchema");

// Adds columns a table gained after schema 35 shipped. The table gets the
// columns, and its domain's views and triggers are rebuilt from the current
// schema so writes use them. Existing rows are kept. Each definition is
// [column, column definition].
function addColumns(db, Database, table, definitions, schemaSql) {
  return addColumnsByTable(db, Database, [[table, definitions]], schemaSql);
}

function jsonColumn(column) {
  return [column, `${column} TEXT CHECK (${column} IS NULL OR json_valid(${column}))`];
}

function missingColumnDefinitions(db, tables) {
  return tables.flatMap(([table, definitions]) => {
    const columns = tableColumns(db, table);
    return columns.size > 0
      ? definitions.filter(([column]) => !columns.has(column)).map(([, definition]) => [table, definition])
      : [];
  });
}

function addColumnsByTable(db, Database, tables, schemaSql) {
  const missingDefinitions = () => missingColumnDefinitions(db, tables);
  if (missingDefinitions().length === 0) return false;

  const reference = new Database(":memory:");
  let objects;
  try {
    reference.exec(schemaSql());
    objects = reference.prepare(
      "SELECT type, name, sql FROM sqlite_schema WHERE type IN ('view', 'trigger') ORDER BY rowid",
    ).all();
  } finally {
    reference.close();
  }

  return db.transaction(() => {
    const missing = missingDefinitions();
    if (missing.length === 0) return false;
    for (const [table, definition] of missing) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    for (const { type, name } of [...objects].reverse()) db.exec(`DROP ${type.toUpperCase()} IF EXISTS "${name}"`);
    for (const { sql } of objects) db.exec(sql);
    return true;
  }).immediate();
}

// Adds tables and optional columns a domain gained after schema 35 shipped, then rebuilds that
// domain's views and triggers from the current schema. Existing rows are kept.
// `existingTable` is any table the domain already had, so a store without the
// domain is left alone.
function addTables(db, Database, existingTable, schemaSql, { columnAdditions = [], addedTable } = {}) {
  const readNames = () => new Set(db.prepare("SELECT name FROM sqlite_schema").all().map(({ name }) => name));
  const names = readNames();
  if (!names.has(existingTable)) return false;
  if (addedTable && names.has(addedTable) && missingColumnDefinitions(db, columnAdditions).length === 0) return false;

  const reference = new Database(":memory:");
  let objects;
  try {
    reference.exec(schemaSql());
    objects = reference.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
  } finally {
    reference.close();
  }
  const missingObjects = current => objects.filter(({ type, name }) =>
    (type === "table" || type === "index") && !current.has(name));
  if (missingObjects(names).length === 0 && missingColumnDefinitions(db, columnAdditions).length === 0) return false;
  const rebuilt = objects.filter(({ type }) => type === "view" || type === "trigger");

  return db.transaction(() => {
    // Another opener may have installed this layout while we compiled the SQL.
    const current = readNames();
    const missing = missingObjects(current);
    const missingColumns = missingColumnDefinitions(db, columnAdditions);
    if (!current.has(existingTable) || (missing.length === 0 && missingColumns.length === 0)) return false;
    for (const { type, name } of [...rebuilt].reverse()) db.exec(`DROP ${type.toUpperCase()} IF EXISTS "${name}"`);
    for (const { sql } of missing) db.exec(sql);
    for (const [table, definition] of missingColumns) db.exec("ALTER TABLE " + table + " ADD COLUMN " + definition);
    for (const { sql } of rebuilt) db.exec(sql);
    return true;
  }).immediate();
}

function upgradeMiningSystemsWrite(db, Database) {
  const triggerSql = database => database.prepare(
    "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'mining_systems_write'",
  ).pluck();
  const current = triggerSql(db);
  // Only replace the Schema 35 trigger that deletes all of a system's resources.
  const legacyDelete = "DELETE FROM mining_resources WHERE parent_id = " +
    "(SELECT row_id FROM mining_systems WHERE legacy_key = NEW.key);";
  const needsUpgrade = () => current.get()?.includes(legacyDelete);
  if (!needsUpgrade()) return false;

  const reference = new Database(":memory:");
  let replacement;
  try {
    reference.exec(miningSchemas.miningRuntimeState());
    replacement = triggerSql(reference).get();
  } finally {
    reference.close();
  }

  return db.transaction(() => {
    if (!needsUpgrade()) return false;
    db.exec("DROP TRIGGER mining_systems_write");
    db.exec(replacement);
    return true;
  }).immediate();
}

function addIntegerColumns(db, Database, table, fields, schemaSql) {
  return addColumns(db, Database, table, fields.map(([, column]) => [column,
    `${column} INTEGER CHECK (${column} BETWEEN -9007199254740991 AND 9007199254740991)`]), schemaSql);
}

const FW_COLUMNS = {
  fw_occupation_state: {
    hub_shield: "REAL", hub_armor_damage: "REAL", hub_hull_damage: "REAL",
    hub_damaged_at_ms: "INTEGER", hub_transfer_at_ms: "INTEGER",
  },
  fw_completion_receipts: { replacement_at_ms: "INTEGER" },
  fw_reward_participants: { gross_loyalty_points: "INTEGER", corporation_lp_tax: "INTEGER" },
};

function tableColumns(db, table) {
  return new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(({ name }) => name));
}

function getMissingFwColumns(db) {
  return Object.entries(FW_COLUMNS).flatMap(([table, fields]) => {
    const columns = tableColumns(db, table);
    return Object.entries(fields).filter(([column]) => !columns.has(column))
      .map(([column, type]) => `ALTER TABLE ${table} ADD COLUMN ${column} ${type}` +
        (type === "INTEGER" ? ` CHECK (${column} BETWEEN -9007199254740991 AND 9007199254740991)` : ""));
  });
}

function upgradeFwLayout(db) {
  const needsUpgrade = () => tableColumns(db, "fw_occupation_state").size > 0 &&
    !tableColumns(db, "fw_membership_warnings").size;
  if (!needsUpgrade()) return false;
  return db.transaction(() => {
    if (!needsUpgrade()) return false;
    db.exec(`DROP VIEW fwOpenReplay;
      DROP VIEW fw_occupation_state_legacy_rows;
      DROP VIEW fw_completion_receipts_legacy_rows;
      DROP VIEW fw_reward_participants_legacy_rows;`);
    for (const sql of getMissingFwColumns(db)) db.exec(sql);
    db.exec(eventProgressSchemas.fwOpenReplay({ existingRoots: 3 }));
    return true;
  }).immediate();
}

// LU stock seam (port 261126.2, boot load): a save made before the one-pass document restore keeps the stock view of
// every typed state document, which copies the whole document once per node on each read (minutes for a 10k world's
// npc and mining state). Swaps each such view for the current one; the tables and rows are not touched.
function stateDocumentNames(sql) {
  return { table: /FROM (\w+) AS documents\s*$/.exec(sql)?.[1],
    values: (/FROM restored CROSS JOIN (\w+) AS v/.exec(sql) || /FROM (\w+) AS v WHERE v\.document_id = documents\.row_id AND v\.parent_node_id IS NULL/.exec(sql))?.[1] };
}

function currentStateDocumentView(table, values, view) {
  return /CREATE VIEW [\s\S]*?(?=;\nCREATE TRIGGER)/.exec(typedStateDocumentSchema({ table, values, view }))[0];
}

function upgradeStateDocumentViews(db) {
  // The stock restore, or an earlier form of the one-pass restore: anything but the current text is swapped.
  const stock = () => db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'view'
    AND (sql LIKE '%WITH RECURSIVE restored(ordinal, document)%' OR sql LIKE '%LU stock seam (port 261126.2, boot load)%')`)
    .all().filter(({ name, sql }) => {
      const { table, values } = stateDocumentNames(sql);
      return table && values && sql !== currentStateDocumentView(table, values, name);
    });
  if (stock().length === 0) return false;
  return db.transaction(() => {
    const views = stock();
    for (const { name, sql } of views) {
      const { table, values } = stateDocumentNames(sql);
      if (!table || !values) throw new Error(`State document view ${name} is not in the expected layout`);
      const current = currentStateDocumentView(table, values, name);
      // Dropping a view drops the triggers on it (the INSTEAD OF write trigger); keep them as they are.
      const triggers = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?").all(name);
      db.exec(`DROP VIEW "${name}"`);
      db.exec(current);
      for (const { sql: trigger } of triggers) db.exec(trigger);
    }
    return views.length > 0;
  }).immediate();
}

// LU stock seam (port 261126.2, npc in-place values): the write triggers of an opted-in fragment (npc) and of its parent are swapped to the text
// the generator produces now: the in-place form, or the stock form while EVEJS_NPC_TYPED_INPLACE=0 (the no-code way back).
// Tables, views and rows are untouched; one immediate transaction; a second call finds nothing to do.
function upgradeStateDocumentWriteTriggers(db) {
  const { npcExtension, npcRuntimeSchema } = require("./npcRuntimeSchemas");
  // r89 FIX-1: the parent trigger of the npc runtime scopes keeps the scope link (and so the fragment document) when the scope is still an
  // object, so the fragment trigger above reaches its in-place path. Same swap: generated text now, DROP + CREATE when it differs.
  const parentName = "npc_runtime_scopes_write";
  const parentSchema = npcRuntimeSchema();
  const parentStart = parentSchema.indexOf(`CREATE TRIGGER ${parentName} `);
  const parentEnd = parentSchema.indexOf("\n    END;", parentStart);
  if (parentStart < 0 || parentEnd < 0) throw new Error(`Generated ${parentName} trigger not found`);
  const targets = [
    [`${npcExtension.table}_write`, /CREATE TRIGGER [\s\S]*END;/.exec(typedStateDocumentSchema(npcExtension))[0].replace(/;$/, "")],
    [parentName, parentSchema.slice(parentStart, parentEnd + "\n    END".length)],
  ];
  const saved = name => db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name);
  const differs = ([name, desired]) => { const row = saved(name); return Boolean(row) && row.sql !== desired; };
  if (!targets.some(differs)) return false;
  return db.transaction(() => {
    let swapped = false;
    for (const target of targets) {
      if (!differs(target)) continue;
      db.exec(`DROP TRIGGER "${target[0]}"`);
      db.exec(target[1]);
      swapped = true;
    }
    return swapped;
  }).immediate();
}

// A nested record's trigger used to join a list's element rows with a plain
// JOIN, which let SQLite walk the whole list once per element: a save took the
// square of the list's length (a 950-item contract settlement, 42 s). The
// current schema joins with CROSS JOIN (see insertChild). That word is the only
// difference, so the saved triggers are rewritten in place.
const OLD_CHILD_JOIN = /AS (entry|source) JOIN ([A-Za-z0-9_]+) AS child ON/g;

function upgradeChildJoinOrder(db) {
  const stale = () => db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'
    AND (sql LIKE '%AS entry JOIN % AS child ON %' OR sql LIKE '%AS source JOIN % AS child ON %')`).all();
  if (stale().length === 0) return false;
  return db.transaction(() => {
    const triggers = stale();
    for (const { name, sql } of triggers) {
      db.exec(`DROP TRIGGER "${name}"`);
      db.exec(sql.replace(OLD_CHILD_JOIN, "AS $1 CROSS JOIN $2 AS child ON"));
    }
    return triggers.length > 0;
  }).immediate();
}

// A list's scalar element used to be read from its parent document by path,
// which rebuilt the parent for every element: a save took the square of the
// list's length (one achievement's 6,000 kill references, 17 s). The current
// schema takes the element from json_each where that gives the same JSON (see
// elementJson). Which form a list gets depends on the field it fills, so a
// saved trigger is replaced by the current trigger of the same name, and only
// when the current one with each element read put back is the saved one
// character for character. Any other trigger is left as it is.
const PARENT_ELEMENT_READ = "json(source.document -> entry.fullkey)";
const OLD_ELEMENT_READ = /json_object\('(?!__legacyScalar')[A-Za-z0-9_]+', json\(source\.document -> entry\.fullkey\)\)/;

function withParentElementReads(sql) {
  return [true, false].reduce((text, sameValue) =>
    text.split(elementJson("source.document", sameValue)).join(PARENT_ELEMENT_READ), sql);
}

function currentTriggers() {
  const { installRuntimeTable } = require("./install");
  const { TYPED_TABLES } = require("./version");
  const triggers = new Map();
  const collect = { exec(sql) {
    for (const [statement, name] of sql.matchAll(/CREATE TRIGGER (\S+) [\s\S]*?(?=;\s*(?:CREATE |$))/g)) {
      triggers.set(name, statement);
    }
  } };
  for (const [table, schemaFile] of TYPED_TABLES) installRuntimeTable(collect, table, schemaFile);
  return triggers;
}

function upgradeElementReads(db) {
  const stale = () => db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND sql LIKE ?")
    .all(`%, ${PARENT_ELEMENT_READ})%`).filter(({ sql }) => OLD_ELEMENT_READ.test(sql));
  if (stale().length === 0) return false;
  const current = currentTriggers();
  return db.transaction(() => {
    let rewritten = 0;
    for (const { name, sql } of stale()) {
      const replacement = current.get(name);
      if (!replacement || withParentElementReads(replacement) !== sql) continue;
      db.exec(`DROP TRIGGER "${name}"`);
      db.exec(replacement);
      rewritten += 1;
    }
    return rewritten > 0;
  }).immediate();
}

function applySharedSchemaUpgrades(db, Database) {
  const shipItemColumns = [
    [DOCKED_CAPACITOR_COLUMN,
      `${DOCKED_CAPACITOR_COLUMN} INTEGER CHECK (${DOCKED_CAPACITOR_COLUMN} BETWEEN -9007199254740991 AND 9007199254740991)`],
    [STRUCTURE_DAMAGE_BASIS_COLUMN, `${STRUCTURE_DAMAGE_BASIS_COLUMN} REAL`],
    [NULLIFIER_COOLDOWNS_COLUMN,
      `${NULLIFIER_COOLDOWNS_COLUMN} TEXT CHECK (${NULLIFIER_COOLDOWNS_COLUMN} IS NULL OR json_valid(${NULLIFIER_COOLDOWNS_COLUMN}))`],
  ];
  const miningHoldColumn = [[CORP_MINING_HOLD_COLUMN, CORP_MINING_HOLD_COLUMN + " TEXT"]];
  return {
    // Corporation vote cases gained three result columns (PR 480).
    voteCaseResultColumns: addIntegerColumns(db, Database, "corporation_vote_cases",
      voteCaseResultFields, corporationGovernanceSchemas.corporationVotes),
    // A settled mission reward records the storyline agent it offered (PR 487).
    missionRewardStorylineColumn: addIntegerColumns(db, Database, "mission_reward_finalizations",
      finalizationResultAddedFields, missionSettlementSchema),
    // Pirate-kill history records the NPC owner alongside the recovery modifier.
    npcBountyRecoveryOwnerColumn: addIntegerColumns(db, Database, "npc_bounty_security_recoveries",
      [npcSecurityRecoveryOwnerField], bountySchemas.pendingNpcBounties),
    // A dungeon instance keeps digests of its parts, so a save skips the parts
    // that did not change.
    dungeonInstanceDigestColumn: addColumns(db, Database, "dungeon_instances",
      [[DIGEST_COLUMN, digestColumnDefinition]], dungeonSchema),
    // The mining ledger keeps one row per extraction and a header per observer.
    miningLedgerEventTables: addTables(db, Database, "mining_ledger_metadata", miningSchemas.miningLedger),
    // +510 global missions P2: the connected-chain progress root (two tables) joins the mission runtime
    // document. In-place addition at schema 35 like the ledger's; existing rows are kept.
    luMissionChainProgressTables: addTables(db, Database, "mission_characters", missionRuntimeSchema),
    miningSystemsWrite: upgradeMiningSystemsWrite(db, Database),
    // PR #696 (kept before the port's #715 steps): saved LU extraction receipts predate their typed
    // columns. A world made by the current release line has no custody fields, so this step ADDS
    // the six columns on its first boot; a world converted by the older LU installer gets the same
    // add here, before paidMiningCommitStorage rebuilds the table from the schema.
    miningCargoCustodyColumns: addColumns(db, Database, "mining_cargo_commits", [
      ["custody_version", "custody_version INTEGER CHECK (custody_version BETWEEN -9007199254740991 AND 9007199254740991)"],
      ["producer_key", "producer_key TEXT"],
      ["custody_owner_json", "custody_owner_json TEXT CHECK (custody_owner_json IS NULL OR json_valid(custody_owner_json))"],
      ["native_owner_instance_id", "native_owner_instance_id TEXT"],
      ["extraction_fingerprint", "extraction_fingerprint TEXT"],
      ["custody_acknowledged", "custody_acknowledged INTEGER CHECK (custody_acknowledged IN (0, 1))"],
    ], miningSchemas.miningCargoCommits),
    fwLayout: upgradeFwLayout(db),
    stateDocumentViews: upgradeStateDocumentViews(db),
    // W5 B-1: the npc fragment's write trigger is the value-in-place form (or the stock form again under EVEJS_NPC_TYPED_INPLACE=0).
    stateDocumentWriteTriggers: upgradeStateDocumentWriteTriggers(db),
    // Both projections carry an item snapshot and must be rebuilt together.
    shipItemColumns: addColumnsByTable(db, Database, [
      ["inventory_items", shipItemColumns],
      ["inventory_snapshots", shipItemColumns],
    ], () => inventorySchema({
      includeIncursionAssistance: tableColumns(db, "inventory_incursion_combat_receipts")
        .has("assistance_consequence_json"),
    })),
    incursionAssistance: addColumns(db, Database, "inventory_incursion_combat_receipts", [[
      "assistance_consequence_json",
      "assistance_consequence_json TEXT CHECK (assistance_consequence_json IS NULL OR json_valid(assistance_consequence_json))",
    ]], inventorySchema),
    // Military and industrial indices record their daily loss and the points
    // gained since it (sovIndexActivity.js).
    sovIndexActivityColumns: addIntegerColumns(db, Database, "sov_development_indices",
      devIndexActivityFields, sovereigntySchema),
    // #715 Advanced Ops: paid-mining storage and the corp npc-hold columns, after
    // every port step and before childJoinOrder/elementReads, which rebuild
    // triggers from the current schema and must run last.
    paidMiningCommitStorage: addTables(db, Database, "mining_cargo_commits", miningSchemas.miningCargoCommits, {
      addedTable: PAID_MINING_OPERATION_TABLE,
      columnAdditions: [
        ["mining_cargo_prior_npc_manifest", miningHoldColumn],
        ["mining_cargo_next_npc_manifest", miningHoldColumn],
      ],
    }),
    nativeMiningHoldStorage: addColumnsByTable(db, Database, [
      ["npc_cargo", miningHoldColumn],
      ["npc_mining_transfer_cargo", miningHoldColumn],
    ], npcCargoSchemas.npcCargo),
    // #715 Advanced Ops additions, after the port's steps. Each one checks for itself.
    corporationMainReserve: addColumns(db, Database, "corporation_wallets",
      [jsonColumn(CORPORATION_MAIN_RESERVE_COLUMN)], walletSchema),
    corpWreckReceipts: addColumns(db, Database, "npc_wrecks",
      [ISSUED_VICTORY_COLUMN, ISSUED_IMPACT_HISTORY_COLUMN, CORP_ENCOUNTER_WRECK_REF_COLUMN].map(jsonColumn),
      npcCargoSchemas.npcWrecks),
    corpWreckItemReceipts: addColumns(db, Database, "npc_wreck_items",
      [jsonColumn(CORP_ENCOUNTER_WRECK_REF_COLUMN)], npcCargoSchemas.npcWreckItems),
    assignedHomeRepairStorage: addTables(db, Database, "repair_operations", repairOperationSchema, {
      addedTable: ASSIGNED_REPAIR_TABLE,
    }),
    // #715 Advanced Ops: the ammo/rearm columns on both inventory projections,
    // rebuilt with the same schema callback as shipItemColumns and after every
    // port step, so the incursion column exists before the table is rebuilt.
    advancedOpsShipItemColumns: addColumnsByTable(db, Database, [
      ["inventory_items", [jsonColumn(ISSUED_COMBAT_AMMO_COLUMN), jsonColumn(ISSUED_REARM_COLUMN)]],
      ["inventory_snapshots", [jsonColumn(ISSUED_COMBAT_AMMO_COLUMN), jsonColumn(ISSUED_REARM_COLUMN)]],
    ], () => inventorySchema({
      includeIncursionAssistance: tableColumns(db, "inventory_incursion_combat_receipts")
        .has("assistance_consequence_json"),
    })),
    // Runs last: the upgrades above rebuild triggers from the current schema.
    childJoinOrder: upgradeChildJoinOrder(db),
    elementReads: upgradeElementReads(db),
  };
}

module.exports = { applySharedSchemaUpgrades, upgradeStateDocumentViews, upgradeStateDocumentWriteTriggers };
