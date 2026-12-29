// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// In-place additions to a shared save that keep the schema version. Each
// upgrade checks for itself, so running them on every open is cheap and safe.
// Most additions below were made to schema 35. A schema 36 save is built from
// the schema of its day (a new store or the offline save upgrade), so it lacks
// only what was added after that: the pending medal award tables.

const { corporationRuntimeSchema } = require("./corporationRuntimeSchema");
const { corporationGovernanceSchemas, voteCaseResultFields } = require("./corporationGovernanceSchemas");
const { missionSettlementSchema, finalizationResultAddedFields } = require("./missionSettlementSchema");
const { bountySchemas, npcSecurityRecoveryOwnerField } = require("./bountySchemas");
const { dungeonSchema } = require("./dungeonSchema");
const {
  DOCKED_CAPACITOR_COLUMN,
  STRUCTURE_DAMAGE_BASIS_COLUMN,
  NULLIFIER_COOLDOWNS_COLUMN,
  inventorySchema,
} = require("./inventorySchema");
const { miningSchemas } = require("./miningSchemas");
const { DIGEST_COLUMN, digestColumnDefinition, elementJson } = require("./nestedRecordSql");
const { eventProgressSchemas } = require("./eventProgressSchemas");
const { sovereigntySchema, devIndexActivityFields } = require("./sovereigntySchema");
// LU hook: the Living Universe additions to a shared save (own file, own steps).
const luUpgrades = require("./luUpgrades");

// Adds columns a table gained after schema 35 shipped. The table gets the
// columns, and its domain's views and triggers are rebuilt from the current
// schema so writes use them. Existing rows are kept. Each definition is
// [column, column definition].
function addColumns(db, Database, table, definitions, schemaSql) {
  return addColumnsByTable(db, Database, [[table, definitions]], schemaSql);
}

function addColumnsByTable(db, Database, tables, schemaSql) {
  const missingDefinitions = () => tables.flatMap(([table, definitions]) => {
    const columns = tableColumns(db, table);
    return columns.size > 0
      ? definitions.filter(([column]) => !columns.has(column)).map(([, definition]) => [table, definition])
      : [];
  });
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

// Adds tables a domain gained after its schema version shipped, then rebuilds
// that domain's views and triggers from the current schema. Existing rows are
// kept. `existingTable` is any table the domain already had, so a store without
// the domain is left alone. `alterExisting` changes the domain's older tables in
// the same transaction, while the views and triggers are away.
function addTables(db, Database, existingTable, schemaSql, alterExisting = () => {}) {
  const savedNames = () => new Set(db.prepare("SELECT name FROM sqlite_schema").all().map(({ name }) => name));
  if (!savedNames().has(existingTable)) return false;

  const reference = new Database(":memory:");
  let objects;
  try {
    reference.exec(schemaSql());
    objects = reference.prepare("SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid").all();
  } finally {
    reference.close();
  }
  const missingObjects = () => {
    const names = savedNames();
    return objects.filter(({ type, name }) => (type === "table" || type === "index") && !names.has(name));
  };
  if (missingObjects().length === 0) return false;
  const rebuilt = objects.filter(({ type }) => type === "view" || type === "trigger");

  return db.transaction(() => {
    const missing = missingObjects();
    if (missing.length === 0) return false;
    for (const { type, name } of [...rebuilt].reverse()) db.exec(`DROP ${type.toUpperCase()} IF EXISTS "${name}"`);
    alterExisting();
    for (const { sql } of missing) db.exec(sql);
    for (const { sql } of rebuilt) db.exec(sql);
    return true;
  }).immediate();
}

// The pending awards are the first property of a medal book, and property_mask
// has one bit for each property in order. The saved bits of the medals and
// their recipients therefore move up by one. Without that, a saved book would
// lose its recipients.
function addPendingMedalAwards(db, Database) {
  return addTables(db, Database, "corp_runtime_medal_books", corporationRuntimeSchema, () => {
    db.exec(`ALTER TABLE corp_runtime_medal_books ADD COLUMN corp_runtime_pending_medal_awards_kind TEXT
      CHECK (corp_runtime_pending_medal_awards_kind IN ('object', 'null'));
      UPDATE corp_runtime_medal_books SET property_mask = property_mask << 1;`);
  });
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
    miningSystemsWrite: upgradeMiningSystemsWrite(db, Database),
    fwLayout: upgradeFwLayout(db),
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
    // A paid medal award is saved before the wallet pays for it.
    pendingMedalAwardTables: addPendingMedalAwards(db, Database),
    // LU hook: before the two trigger rewrites below, which must stay last.
    ...luUpgrades.applyLuUpgrades(db, Database, { addColumns, addColumnsByTable, addTables, tableColumns }),
    // Runs last: the upgrades above rebuild triggers from the current schema.
    childJoinOrder: upgradeChildJoinOrder(db),
    elementReads: upgradeElementReads(db),
  };
}

module.exports = { applySharedSchemaUpgrades, ...luUpgrades.exportsForTests };
