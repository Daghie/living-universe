#!/usr/bin/env node
"use strict";

// sha256 of the SQL each typed table's schema generates (tables, views, triggers, indexes), per table.
// Pins that LU's shared-schema seams change only the tables they are meant to change:
//   node tools/xeve-port/schema-sql-hashes.js <tree root>   -> JSON {table: sha256} on stdout
// The baseline (server/tests/fixtures/stockSchemaSql.sha256.json) is produced from the PURE stock tree.

const crypto = require("node:crypto");
const path = require("node:path");

// LU stock seam (port 261126.2, nestedRecordSql insertChild): "CROSS JOIN <t> AS child ON" is the stock inner JOIN with
// the loop order fixed. The comparison with stock reads it as the stock token, so every other difference still shows.
const normalizeJoinOrder = sql => sql.replace(/ CROSS JOIN (\w+) AS child ON /g, " JOIN $1 AS child ON ");

// LU stock seam (port 261126.2, boot load): the typed state-document view restores a document in one pass instead of one
// jsonb_set per node. The comparison with stock reads such a view as the stock view of the same names (rebuilt from the
// stock generator kept in tests/fixtures), so every other difference in the table's SQL still shows.
const FRAGMENT_VIEW_MARK = "LU stock seam (port 261126.2, boot load)";
function normalizeFragmentView(sql) {
  if (!sql.startsWith("CREATE VIEW ") || !sql.includes(FRAGMENT_VIEW_MARK)) return sql;
  const view = /^CREATE VIEW (\w+) AS/.exec(sql)?.[1];
  const table = /FROM (\w+) AS documents$/.exec(sql)?.[1];
  const values = /FROM (\w+) AS v WHERE v\.document_id = documents\.row_id AND v\.parent_node_id IS NULL/.exec(sql)?.[1];
  if (!view || !table || !values) throw new Error("fragment view seam not recognised: " + String(view));
  const stock = require("../../server/tests/fixtures/stockTypedStateDocumentSql").typedStateDocumentSchema({ table, values, view });
  return /CREATE VIEW [\s\S]*?(?=;\nCREATE TRIGGER)/.exec(stock)[0];
}

function hashes(root) {
  const Database = require(path.join(root, "server/node_modules/better-sqlite3"));
  const { TYPED_TABLES } = require(path.join(root, "server/src/gameStore/shared-schema/version.js"));
  const { installRuntimeTable } = require(path.join(root, "server/src/gameStore/shared-schema/install.js"));
  const out = {};
  for (const [table, file] of TYPED_TABLES) {
    const db = new Database(":memory:");
    try {
      installRuntimeTable(db, table, file);
      const sql = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all()
        
        .map(row => `${row.type} ${row.name}\n${normalizeFragmentView(normalizeJoinOrder(row.sql))}`).join("\n;;\n");
      out[table] = crypto.createHash("sha256").update(sql).digest("hex");
    } finally { db.close(); }
  }
  return out;
}

if (require.main === module) {
  const root = process.argv[2];
  if (!root) { console.error("usage: schema-sql-hashes.js <tree root>"); process.exit(2); }
  console.log(JSON.stringify(hashes(path.resolve(root)), null, 1));
}

module.exports = { hashes, normalizeFragmentView };
