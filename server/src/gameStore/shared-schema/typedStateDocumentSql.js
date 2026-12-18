// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// Fields owned by variant-specific code can share the same typed hierarchy.
// The owner supplies the stable object types and any decimal-encoded FILETIMEs.
// LU stock seam (port 261126.2, npc in-place values): the mark inside a write trigger that carries the in-place fast path.
const IN_PLACE_MARK = "LU stock seam (port 261126.2, npc in-place values)";
// Rollback without code: EVEJS_NPC_TYPED_INPLACE=0 makes the generator (and so install and the boot-time trigger upgrade)
// produce the stock trigger even for an opted-in fragment.
const inPlaceEnabled = (env = process.env) => env.EVEJS_NPC_TYPED_INPLACE !== "0";

function typedStateDocumentSchema({ table, values, view, filetimeMembers = [], inPlaceValues = false }) {
  const filetime = filetimeMembers.length > 0
    ? `source.type = 'text' AND source.key IN (${filetimeMembers.map(key => `'${key}'`).join(", ")})
        AND CAST(CAST(source.atom AS INTEGER) AS TEXT) = source.atom AND CAST(source.atom AS INTEGER) >= 0`
    : "0";
  // The JSON text of one stored node c (a container opens, a scalar is whole).
  const atomText = `CASE c.value_kind
          WHEN 'object' THEN '{' WHEN 'array' THEN '['
          WHEN 'integer' THEN COALESCE(CAST(c.integer_value AS TEXT), c.outside_int64)
          WHEN 'filetime' THEN json_quote(CAST(c.integer_value AS TEXT))
          WHEN 'real' THEN json_quote(c.real_value)
          WHEN 'text' THEN json_quote(c.text_value)
          ELSE c.value_kind END`;
  const documentId = `(SELECT row_id FROM ${table} WHERE legacy_key = NEW.key)`;
  // The stock body, verbatim: delete every node of the document, insert one row per json_tree node.
  const stockDelete = (guard = "") => `DELETE FROM ${values} WHERE document_id = ${documentId}${guard};`;
  const stockInsert = (guard = "") => `INSERT INTO ${values} (
    document_id, node_id, visit_order, parent_node_id, document_path, member_key, value_kind,
    integer_value, real_value, text_value, outside_int64
  )
    SELECT documents.row_id, source.id, row_number() OVER (ORDER BY source.id) - 1, source.parent, source.fullkey, source.key,
      CASE WHEN ${filetime} THEN 'filetime' ELSE source.type END,
      CASE WHEN ${filetime} THEN CAST(source.atom AS INTEGER)
        WHEN source.type = 'integer' AND typeof(source.atom) = 'integer' THEN source.atom END,
      CASE WHEN source.type = 'real' THEN source.atom END,
      CASE WHEN source.type = 'text' AND NOT (${filetime}) THEN source.atom END,
      CASE WHEN source.type = 'integer' AND typeof(source.atom) <> 'integer' THEN NEW.json -> source.fullkey END
    FROM ${table} AS documents CROSS JOIN json_tree(NEW.json) AS source
    WHERE documents.legacy_key = NEW.key${guard} ORDER BY source.id;`;
  const triggerHead = `CREATE TRIGGER ${table}_write INSTEAD OF INSERT ON ${view} BEGIN
  SELECT RAISE(ABORT, 'Invalid ${table} document') WHERE json_type(NEW.json) IS NOT 'object';
  INSERT INTO ${table} (legacy_key) VALUES (NEW.key) ON CONFLICT (legacy_key) DO NOTHING;`;
  // LU stock seam (port 261126.2, npc in-place values; option inPlaceValues, set only by the npc fragment, rollback
  // EVEJS_NPC_TYPED_INPLACE=0). A pilot row re-saved with the SAME tree shape (every node path, in the same order) only
  // changed some leaf values: the stock body deleted and re-inserted all ~150 nodes (5 index entries each, FK cascade),
  // holding the write lock 0.5-8 s per batch. Here the saved nodes of an unchanged shape are UPDATEd in place (only the
  // value columns, only where one differs); any other shape runs the stock delete + insert unchanged. Same transaction,
  // same rows, same document read back (the view is the contract: node_id / parent_node_id / visit_order / document_path /
  // member_key keep their saved values on the fast path and the value columns equal what the stock body would store).
  // C1: after a fast-path write the stored node_id is NOT what the stock body would store (json_tree's source.id shifts
  // with the encoded size of earlier values); nothing but this view's walk reads node_id (pinned by the 'no other reader
  // of values.node_id' row), and the walk only needs ids that are unique, ordered by visit_order and below their children.
  // S-4 (port 261126.2, R32 S4-1): the DELETE below compares the saved paths with the new ones INSIDE its document-id lookup, so the comparison is
  // evaluated ONCE per write (an index-seek key), not once per candidate row of the DELETE (in the DELETE's own WHERE the two path-list subqueries refer
  // to NEW and were re-evaluated for every saved node: n x O(n), 3.6 s at 77k nodes; linear in this form). Same predicate, same rows deleted: a same
  // shape finds NULL = deletes nothing. (A JS comment, not SQL: the stored trigger text differs from r91's by this one statement only.)
  const inPlaceTrigger = `${triggerHead}
  -- ${IN_PLACE_MARK}
  -- SAME = the saved paths (visit order) equal json_tree's paths (id order): a path names its parent and member key.
  DELETE FROM ${values} WHERE document_id = (SELECT row_id FROM ${table} WHERE legacy_key = NEW.key
    AND (SELECT json_group_array(document_path ORDER BY visit_order) FROM ${values} WHERE document_id = ${table}.row_id)
      IS NOT (SELECT json_group_array(fullkey ORDER BY id) FROM json_tree(NEW.json)));
  UPDATE ${values} SET value_kind = s.value_kind, integer_value = s.integer_value, real_value = s.real_value,
      text_value = s.text_value, outside_int64 = s.outside_int64
    FROM (SELECT row_number() OVER (ORDER BY source.id) - 1 AS visit_order,
        CASE WHEN ${filetime} THEN 'filetime' ELSE source.type END AS value_kind,
        CASE WHEN ${filetime} THEN CAST(source.atom AS INTEGER)
          WHEN source.type = 'integer' AND typeof(source.atom) = 'integer' THEN source.atom END AS integer_value,
        CASE WHEN source.type = 'real' THEN source.atom END AS real_value,
        CASE WHEN source.type = 'text' AND NOT (${filetime}) THEN source.atom END AS text_value,
        CASE WHEN source.type = 'integer' AND typeof(source.atom) <> 'integer' THEN NEW.json -> source.fullkey END AS outside_int64
      FROM json_tree(NEW.json) AS source) AS s
    WHERE ${values}.document_id = ${documentId} AND ${values}.visit_order = s.visit_order
      AND (${values}.value_kind IS NOT s.value_kind OR ${values}.integer_value IS NOT s.integer_value
        OR ${values}.real_value IS NOT s.real_value OR ${values}.text_value IS NOT s.text_value
        OR ${values}.outside_int64 IS NOT s.outside_int64);
  ${stockInsert(` AND NOT EXISTS (SELECT 1 FROM ${values} WHERE document_id = documents.row_id)`)}
END;`;
  const writeTrigger = inPlaceValues && inPlaceEnabled() ? inPlaceTrigger : `${triggerHead}
  ${stockDelete()}
  ${stockInsert()}
END;`;
  return `
CREATE TABLE ${table} (
  row_id INTEGER PRIMARY KEY,
  legacy_key TEXT NOT NULL UNIQUE
) STRICT;
CREATE TABLE ${values} (
  document_id INTEGER NOT NULL REFERENCES ${table} ON DELETE CASCADE,
  node_id INTEGER NOT NULL CHECK (node_id >= 0),
  visit_order INTEGER NOT NULL CHECK (visit_order >= 0),
  parent_node_id INTEGER,
  document_path TEXT NOT NULL,
  -- An object key is TEXT. An array ordinal is INTEGER.
  member_key ANY,
  value_kind TEXT NOT NULL CHECK (value_kind IN ('object', 'array', 'null', 'true', 'false', 'integer', 'real', 'text', 'filetime')),
  integer_value INTEGER,
  real_value REAL,
  text_value TEXT,
  outside_int64 TEXT CHECK (outside_int64 IS NULL OR
    (json_valid(outside_int64) AND json_type(outside_int64) = 'integer'
      AND typeof(json_extract(outside_int64, '$')) = 'real')),
  PRIMARY KEY (document_id, node_id),
  FOREIGN KEY (document_id, parent_node_id) REFERENCES ${values} (document_id, node_id) ON DELETE CASCADE,
  UNIQUE (document_id, visit_order),
  UNIQUE (document_id, document_path),
  UNIQUE (document_id, parent_node_id, member_key),
  CHECK ((parent_node_id IS NULL AND member_key IS NULL AND visit_order = 0 AND document_path = '$' AND value_kind = 'object')
    OR (parent_node_id IS NOT NULL AND parent_node_id < node_id AND visit_order > 0
      AND substr(document_path, 1, 2) IN ('$.', '$[') AND (typeof(member_key) = 'text'
      OR (typeof(member_key) = 'integer' AND member_key >= 0)))),
  CHECK ((integer_value IS NOT NULL) + (outside_int64 IS NOT NULL) = (value_kind IN ('integer', 'filetime'))),
  CHECK (value_kind <> 'filetime' OR (integer_value IS NOT NULL AND integer_value >= 0)),
  CHECK ((real_value IS NOT NULL) = (value_kind = 'real')),
  CHECK ((text_value IS NOT NULL) = (value_kind = 'text'))
) STRICT;
CREATE UNIQUE INDEX ${table}_root ON ${values}(document_id) WHERE parent_node_id IS NULL;
CREATE VIEW ${view} AS
  SELECT legacy_key AS key, (
    -- LU stock seam (port 261126.2, boot load): the stock restore called jsonb_set once per node, copying the whole
    -- document each time (quadratic: ~125 ms per 1 MB npc/mining fragment, minutes for a 10k world). This walks the
    -- nodes once in visit order (depth-first) and joins the text of every node: one pass, same document.
    -- ids / closers = the containers open after a node, innermost first (",id,id," and one closing bracket each); a
    -- node pops the containers above its parent and writes their closing brackets before itself.
    -- SQLite counts the cursors of a whole expanded view chain against a limit of 1000 ('VIEWs and/or subqueries nested
    -- too deep'): newEdenStoreRuntime, corporationRuntime, sovereignty and characters sit near it with the stock restore,
    -- so this keeps to one CTE reference and no sub-select, like the stock form.
    WITH RECURSIVE walk(ordinal, node_id, ids, closers, piece) AS (
      SELECT v.visit_order, v.node_id, ',' || v.node_id || ',', '}', '{'
      FROM ${values} AS v WHERE v.document_id = documents.row_id AND v.parent_node_id IS NULL
      UNION ALL SELECT c.visit_order, c.node_id,
        CASE WHEN c.value_kind IN ('object', 'array') THEN ',' || c.node_id ELSE '' END
          || substr(walk.ids, instr(walk.ids, ',' || c.parent_node_id || ',')),
        CASE c.value_kind WHEN 'object' THEN '}' WHEN 'array' THEN ']' ELSE '' END
          || substr(walk.closers, 1 + length(substr(walk.ids, 1, instr(walk.ids, ',' || c.parent_node_id || ',') - 1))
            - length(replace(substr(walk.ids, 1, instr(walk.ids, ',' || c.parent_node_id || ',') - 1), ',', ''))),
        substr(walk.closers, 1, length(substr(walk.ids, 1, instr(walk.ids, ',' || c.parent_node_id || ',') - 1))
            - length(replace(substr(walk.ids, 1, instr(walk.ids, ',' || c.parent_node_id || ',') - 1), ',', '')))
          || CASE WHEN c.parent_node_id = walk.node_id THEN '' ELSE ',' END
          || CASE WHEN substr(walk.closers, 1 + length(substr(walk.ids, 1, instr(walk.ids, ',' || c.parent_node_id || ',') - 1))
              - length(replace(substr(walk.ids, 1, instr(walk.ids, ',' || c.parent_node_id || ',') - 1), ',', '')), 1) = '}'
            THEN json_quote(c.member_key) || ':' ELSE '' END
          || ${atomText}
      FROM walk CROSS JOIN ${values} AS c ON c.document_id = documents.row_id AND c.visit_order = walk.ordinal + 1
    )
    SELECT json(group_concat(piece, '' ORDER BY ordinal) || substr(max(printf('%012d', ordinal) || closers), 13)) FROM walk
  ) AS json FROM ${table} AS documents;
${writeTrigger}`;
}

module.exports = { typedStateDocumentSchema, IN_PLACE_MARK, inPlaceEnabled };
