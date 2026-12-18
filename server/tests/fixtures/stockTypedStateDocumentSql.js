// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// Fields owned by variant-specific code can share the same typed hierarchy.
// The owner supplies the stable object types and any decimal-encoded FILETIMEs.
function typedStateDocumentSchema({ table, values, view, filetimeMembers = [] }) {
  const filetime = filetimeMembers.length > 0
    ? `source.type = 'text' AND source.key IN (${filetimeMembers.map(key => `'${key}'`).join(", ")})
        AND CAST(CAST(source.atom AS INTEGER) AS TEXT) = source.atom AND CAST(source.atom AS INTEGER) >= 0`
    : "0";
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
    WITH RECURSIVE restored(ordinal, document) AS (
      SELECT 0, jsonb('{}')
      UNION ALL SELECT v.visit_order, jsonb_set(restored.document, v.document_path, jsonb(CASE v.value_kind
        WHEN 'object' THEN '{}' WHEN 'array' THEN '[]'
        WHEN 'integer' THEN COALESCE(CAST(v.integer_value AS TEXT), v.outside_int64)
        WHEN 'filetime' THEN json_quote(CAST(v.integer_value AS TEXT))
        WHEN 'real' THEN json_quote(v.real_value)
        WHEN 'text' THEN json_quote(v.text_value)
        ELSE v.value_kind END))
      FROM restored CROSS JOIN ${values} AS v
        ON v.document_id = documents.row_id AND v.visit_order = restored.ordinal + 1
    )
    SELECT json(document) FROM restored WHERE ordinal = (
      SELECT max(visit_order) FROM ${values} WHERE document_id = documents.row_id
    )
  ) AS json FROM ${table} AS documents;
CREATE TRIGGER ${table}_write INSTEAD OF INSERT ON ${view} BEGIN
  SELECT RAISE(ABORT, 'Invalid ${table} document') WHERE json_type(NEW.json) IS NOT 'object';
  INSERT INTO ${table} (legacy_key) VALUES (NEW.key) ON CONFLICT (legacy_key) DO NOTHING;
  DELETE FROM ${values} WHERE document_id = (SELECT row_id FROM ${table} WHERE legacy_key = NEW.key);
  INSERT INTO ${values} (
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
    WHERE documents.legacy_key = NEW.key ORDER BY source.id;
END;`;
}

module.exports = { typedStateDocumentSchema };
