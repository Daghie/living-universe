// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// C50 F3: writes ONE mined rock of a mining system. The key systems<US>ID<US>rock-row<US>ROCK (rockRowKey.js)
// exists only between gameStore and this file, never on disk. The rock's rows end up with the content the
// system's write trigger would give them, and the system row's part digests are updated in the same transaction,
// so the next whole save neither skips this rock nor skips the entities part. A saved rock is updated in place
// (the trigger deletes and inserts): its index entries go back where they were, so a write touches the same few
// pages however many rocks the system has.

const { invalidRecord, recordColumns, writeFields } = require("./recordSql");
const { resourceFields } = require("./miningSchemas");
const { digest } = require("./subtreeDigests");
const { parseRockRowKey } = require("../rockRowKey");

const TABLE = "miningRuntimeState";
// Never equal to a real digest, and as long as one: the digests keep their size, so the row is overwritten in place.
const ROCK_ROWS_NEWER = "rock-rows-are-newer".padEnd(44, "-");
// Each rock takes two arguments of jsonb_replace; SQLite limits the arguments of one function.
const ROCKS_PER_UPDATE = 40;

const fieldNames = resourceFields.map(([property]) => `'${property}'`).join(", ");
const statementsByConnection = new WeakMap();

function statementsFor(connection) {
  let statements = statementsByConnection.get(connection);
  if (statements) return statements;
  const columns = ["parent_id", "member_key", "member_order", "legacy_property_order", ...recordColumns(resourceFields)];
  // legacy_property_order and every column of the rock, from its document.
  const values = `(SELECT json_group_array(key ORDER BY id) FROM json_each(@document)),
        ${writeFields(resourceFields, "@document")}`;
  const updates = new Map();
  statements = {
    system: connection.prepare("SELECT row_id, mining_resources_kind AS kind FROM mining_systems WHERE legacy_key = ?"),
    stored: connection.prepare(`SELECT json FROM "${TABLE}" WHERE key = ?`),
    invalid: connection.prepare(`SELECT (${invalidRecord(resourceFields, "@document", [], true)}) AS invalid`),
    find: connection.prepare("SELECT row_id FROM mining_resources WHERE parent_id = ? AND member_key = ?").pluck(),
    nextOrder: connection.prepare("SELECT coalesce(max(member_order), -1) + 1 FROM mining_resources WHERE parent_id = ?").pluck(),
    update: connection.prepare(`UPDATE mining_resources SET (${columns.slice(3).join(", ")}) = (SELECT ${values})
      WHERE row_id = @row`),
    insert: connection.prepare(`INSERT INTO mining_resources (${columns.join(", ")})
      SELECT @parent, @member, @order, ${values}`),
    // The keys no column owns (revision, siteInstanceID, resourceSource ...), kept as the schema keeps them.
    extensions: connection.prepare(`SELECT json_group_object(entry.key, json(@document -> entry.fullkey))
      FROM json_each(@document) AS entry WHERE entry.key NOT IN (${fieldNames})`).pluck(),
    insertExtensionDocument: connection.prepare("INSERT INTO miningStateDocumentJson (key, json) VALUES (?, ?)"),
    insertExtensionLink: connection.prepare(
      "INSERT INTO mining_resources_extensions (parent_id) VALUES (?) ON CONFLICT (parent_id) DO NOTHING"),
    // The fragment document goes with its link (trigger mining_resources_extensions_remove_snapshot).
    removeExtensionLink: connection.prepare("DELETE FROM mining_resources_extensions WHERE parent_id = ?"),
    // jsonb_replace, not jsonb_set: a new rock gets no entry, which the write trigger reads as changed.
    // A row saved without digests stays without them (NULL), which rewrites it whole.
    updateDigests(rocks) {
      if (!updates.has(rocks)) {
        updates.set(rocks, connection.prepare(`UPDATE mining_systems
          SET subtree_digests = jsonb_replace(subtree_digests, '$."entities"', ?${", ?, ?".repeat(rocks)})
          WHERE row_id = ?`));
      }
      return updates.get(rocks);
    },
  };
  statementsByConnection.set(connection, statements);
  return statements;
}

function fail(message, code, key) {
  return Object.assign(new Error(message), { code, rowKey: key });
}

// One writer per batch, inside the batch's transaction. write() takes a rock row and returns false for any other
// key; finish() writes the digests of the rocks written. `allowed` false = this lane must never see a rock row.
// `upsertWhole` is the store's ordinary upsert of one row.
function writer(connection, { allowed, upsertWhole }) {
  const written = new Map(); // system row_id -> [[rockID, digest]]

  function write(key, json) {
    const rock = parseRockRowKey(TABLE, key);
    if (!rock) return false;
    if (!allowed) throw fail(`ROCK_ROW_NOT_ALLOWED: ${JSON.stringify(key)} in this save lane`, "ROCK_ROW_NOT_ALLOWED", key);
    const statements = statementsFor(connection);
    const system = statements.system.get(rock.systemRowKey);
    if (!system) {
      throw fail(`ROCK_WITHOUT_SYSTEM: no saved system for ${TABLE} row ${JSON.stringify(key)}`, "ROCK_WITHOUT_SYSTEM", key);
    }
    const document = { document: json };
    // The code of a refused row (sqliteStore isRowRefusal), as the write trigger's RAISE gives it.
    if (statements.invalid.get(document).invalid === 1) {
      throw fail("Invalid mining_resources field or shape", "SQLITE_CONSTRAINT_TRIGGER", key);
    }
    if (system.kind !== "object") {
      // The first rock of this system: write the system whole. The disk is the last acknowledged state.
      const stored = JSON.parse(statements.stored.get(rock.systemRowKey).json);
      stored.entities = { [rock.rockID]: JSON.parse(json) };
      upsertWhole([rock.systemRowKey, JSON.stringify(stored)]);
      return true;
    }
    const parent = system.row_id;
    let row = statements.find.get(parent, rock.rockID);
    if (row === undefined) {
      const order = statements.nextOrder.get(parent);
      row = statements.insert.run({ parent, member: rock.rockID, order, document: json }).lastInsertRowid;
    } else {
      statements.update.run({ row, document: json });
    }
    const extensions = statements.extensions.get(document);
    if (extensions !== "{}") {
      // An existing fragment of this key is replaced by the fragment view's own write trigger.
      statements.insertExtensionDocument.run(`mining_resources_extensions:${row}`, extensions);
      statements.insertExtensionLink.run(row);
    } else {
      statements.removeExtensionLink.run(row);
    }
    if (!written.has(parent)) written.set(parent, []);
    written.get(parent).push([rock.rockID, digest(json)]);
    return true;
  }

  function finish() {
    for (const [parent, rocks] of written) {
      for (let offset = 0; offset < rocks.length; offset += ROCKS_PER_UPDATE) {
        const chunk = rocks.slice(offset, offset + ROCKS_PER_UPDATE);
        statementsFor(connection).updateDigests(chunk.length).run(ROCK_ROWS_NEWER,
          ...chunk.flatMap(([rockID, value]) => [`$."entities/${rockID}"`, value]), parent);
      }
    }
    written.clear();
  }

  return { write, finish };
}

module.exports = { writer, ROCK_ROWS_NEWER, ROCKS_PER_UPDATE };
