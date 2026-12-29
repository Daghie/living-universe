// Living Universe additions to a shared save.

"use strict";

// The LU half of upgrades.js: that file is the stock one plus one call of applyLuUpgrades. Every step checks for
// itself, runs inside the caller's open transaction and is a no-op on a save that already has it. A step uses the
// stock helpers (addColumns, addColumnsByTable, addTables) it is given; nothing here is a copy of them.

const { missionRuntimeSchema } = require("./missionRuntimeSchema");
const { ISSUED_COMBAT_AMMO_COLUMN, ISSUED_REARM_COLUMN, inventorySchema } = require("./inventorySchema");
const { PAID_MINING_OPERATION_TABLE, miningSchemas } = require("./miningSchemas");
const { CORPORATION_MAIN_RESERVE_COLUMN, walletSchema } = require("./walletSchema");
const {
  CORP_MINING_HOLD_COLUMN, ISSUED_VICTORY_COLUMN, ISSUED_IMPACT_HISTORY_COLUMN,
  CORP_ENCOUNTER_WRECK_REF_COLUMN, npcCargoSchemas,
} = require("./npcCargoSchemas");
const { ASSIGNED_REPAIR_TABLE, repairOperationSchema } = require("./repairSchema");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");

function jsonColumn(column) {
  return [column, `${column} TEXT CHECK (${column} IS NULL OR json_valid(${column}))`];
}

function hasTable(db, table) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !== undefined;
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

// #715 Advanced Ops: paid-mining storage. The new table and the hold columns of its two manifests arrive in one
// rebuild (stock's alterExisting); a save that has the table but not the columns gets the columns alone.
function addPaidMiningStorage(db, Database, miningHoldColumn, { addColumnsByTable, addTables, tableColumns }) {
  const holds = ["mining_cargo_prior_npc_manifest", "mining_cargo_next_npc_manifest"];
  if (hasTable(db, PAID_MINING_OPERATION_TABLE)) {
    return addColumnsByTable(db, Database, holds.map((table) => [table, miningHoldColumn]), miningSchemas.miningCargoCommits);
  }
  return addTables(db, Database, "mining_cargo_commits", miningSchemas.miningCargoCommits, () => {
    for (const table of holds) {
      const columns = tableColumns(db, table);
      for (const [column, definition] of miningHoldColumn) {
        if (columns.size > 0 && !columns.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
      }
    }
  });
}

// A world played in plain EveJS has the mining tables without LU's own ones beside them, so the first rebuild below
// fails. It is refused exactly there, as before; only the text is LU's. The caller's transaction rolls back.
const PLAIN_WORLD_TEXT = "LU needs a new world. A world already played in plain EveJS cannot be taken over yet; " +
  "the server stops and leaves it unchanged. Planned for 1.0.4.1.";
function namePlainWorld(db, step) {
  try {
    return step();
  } catch (error) {
    const missing = /^no such table: (?:main\.)?(mining_cargo_\w+)$/.exec(error?.message || "")?.[1];
    if (!missing || !hasTable(db, "mining_cargo_commits") || hasTable(db, missing)) throw error;
    throw Object.assign(new Error(PLAIN_WORLD_TEXT, { cause: error }), { code: "LU_PLAIN_EVEJS_WORLD" });
  }
}

// Property order is run order.
function applyLuUpgrades(db, Database, stock) {
  const { addColumns, addColumnsByTable, addTables, tableColumns } = stock;
  const miningHoldColumn = [[CORP_MINING_HOLD_COLUMN, CORP_MINING_HOLD_COLUMN + " TEXT"]];
  return {
    // +510 global missions P2: the connected-chain progress root (two tables) joins the mission runtime
    // document. In-place addition at schema 35 like the ledger's; existing rows are kept.
    luMissionChainProgressTables: addTables(db, Database, "mission_characters", missionRuntimeSchema),
    // PR #696 (kept before the port's #715 steps): saved LU extraction receipts predate their typed
    // columns. A world made by the current release line has no custody fields, so this step ADDS
    // the six columns on its first boot; a world converted by the older LU installer gets the same
    // add here, before paidMiningCommitStorage rebuilds the table from the schema.
    miningCargoCustodyColumns: namePlainWorld(db, () => addColumns(db, Database, "mining_cargo_commits", [
      ["custody_version", "custody_version INTEGER CHECK (custody_version BETWEEN -9007199254740991 AND 9007199254740991)"],
      ["producer_key", "producer_key TEXT"],
      ["custody_owner_json", "custody_owner_json TEXT CHECK (custody_owner_json IS NULL OR json_valid(custody_owner_json))"],
      ["native_owner_instance_id", "native_owner_instance_id TEXT"],
      ["extraction_fingerprint", "extraction_fingerprint TEXT"],
      ["custody_acknowledged", "custody_acknowledged INTEGER CHECK (custody_acknowledged IN (0, 1))"],
    ], miningSchemas.miningCargoCommits)),
    stateDocumentViews: upgradeStateDocumentViews(db),
    // W5 B-1: the npc fragment's write trigger is the value-in-place form (or the stock form again under EVEJS_NPC_TYPED_INPLACE=0).
    stateDocumentWriteTriggers: upgradeStateDocumentWriteTriggers(db),
    // #715 Advanced Ops: paid-mining storage and the corp npc-hold columns.
    paidMiningCommitStorage: addPaidMiningStorage(db, Database, miningHoldColumn, stock),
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
    assignedHomeRepairStorage: !hasTable(db, ASSIGNED_REPAIR_TABLE) &&
      addTables(db, Database, "repair_operations", repairOperationSchema),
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
  };
}

module.exports = {
  applyLuUpgrades,
  exportsForTests: { upgradeStateDocumentViews, upgradeStateDocumentWriteTriggers },
};
