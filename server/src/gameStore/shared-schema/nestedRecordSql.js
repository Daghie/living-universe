// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { createTable, recordColumns, validateRecord, writeFields, project } = require("./recordSql");
const { inPlaceEnabled } = require("./typedStateDocumentSql");
const legacyScalarProperty = "__legacyScalar";
// A change-aware record keeps a digest of each of its parts as last saved. The
// store computes them from the document text it saves (see subtreeDigests.js).
const DIGEST_COLUMN = "subtree_digests";
const digestColumnDefinition = `${DIGEST_COLUMN} BLOB CHECK (${DIGEST_COLUMN} IS NULL OR json_valid(${DIGEST_COLUMN}, 8))`;

// A plain object child keeps its row across saves and is updated in place, so
// each part below it can be skipped on its own.
function updatesInPlace(child) {
  const { node } = child;
  return child.kind === "object" && !node.fragment && !node.scalar && !node.tuple && !node.scalarFallback
    && !child.valueProperty && !child.fromLegacy && !child.toLegacy;
}

// The parts of a change-aware record that a save can skip: every child, and the
// JSON fields and children of each child updated in place. A part's digest key
// is its property path joined with "/".
function digestPlan(node) {
  const fields = node.fields.filter(([, , kind]) => kind === "json").map(([property]) => property);
  const children = {};
  // LU seam (port 261126.2): a map child marked memberDigests is saved member by member, so one changed
  // member (a rock, a belt) rewrites only its own rows. The plan marks it; subtreeDigests.js digests each member.
  for (const child of node.children || []) {
    children[child.property] = updatesInPlace(child) ? digestPlan(child.node)
      : child.memberDigests && child.kind === "map" ? memberPlan(child) : null;
  }
  for (const property of [...fields, ...Object.keys(children)]) {
    if (/[/"'\\]/.test(property)) throw new Error(`A change-aware property cannot contain / or quotes: ${property}`);
  }
  // LU seam (blocker 12): a root that opts in (node.extensionDigest) also digests its EXTENSION fragment (the keys no field/child owns), so an
  // unchanged fragment is not rewritten by every upsert of the row (a mining system's receipt history is ~0.4-0.5 s per MB to re-insert).
  return { fields, children, extensions: Boolean(node.extensionDigest) };
}

// LU seam (port 261126.2): memberChildren names map children of each member that are saved member by member
// too (a division's receipts). Such a member row keeps its place and is updated in place; its other children
// are rewritten whole only when their own digest changed.
function memberPlan(child) {
  const plan = { fields: [], children: {}, members: true };
  if (!child.memberChildren) return plan;
  const { node } = child;
  if (node.fragment || node.scalar || node.tuple || node.scalarFallback || child.valueProperty || child.fromLegacy || child.toLegacy) {
    throw new Error("A member that is updated in place must be a plain record");
  }
  const names = (node.children || []).map(({ property }) => property);
  for (const name of child.memberChildren) {
    const found = (node.children || []).find(({ property }) => property === name);
    if (!found || found.kind !== "map") throw new Error(`memberChildren names a map child that does not exist: ${name}`);
  }
  plan.inPlace = { maps: [...child.memberChildren], whole: names.filter(name => !child.memberChildren.includes(name)) };
  for (const name of names) if (/[/"'\\]/.test(name)) throw new Error(`A change-aware property cannot contain / or quotes: ${name}`);
  return plan;
}

function propertyOrder(document) {
  return `(SELECT json_group_array(key ORDER BY id) FROM json_each(${document}))`;
}

// A few persisted fingerprints compare JSON text. Keep their original property
// sequence while letting a typed writer add fields without editing that order.
function orderedProjection(document, table, extensions) {
  const extensionRows = extensions ? `
    UNION ALL SELECT json, 1 FROM ${extensions.table}_legacy_rows WHERE parent_id = ${table}.row_id` : "";
  return `(WITH payload(document, source_order) AS MATERIALIZED (SELECT ${document}, 0 ${extensionRows})
    SELECT json_group_object(entry.key, json(payload.document -> entry.fullkey)
      ORDER BY original.key IS NULL, original.key, payload.source_order, entry.id)
    FROM payload CROSS JOIN json_each(payload.document) AS entry
    LEFT JOIN json_each(${table}.legacy_property_order) AS original ON original.value = entry.key)`;
}

function tupleProperties(node) {
  return [...node.fields.map(([property]) => property), ...(node.children || []).map(({ property }) => property)];
}

function extensionProperties(document, fields) {
  const names = fields.map(([property]) => "'" + property + "'").join(", ");
  return `(SELECT json_group_object(entry.key, json(${document} -> entry.fullkey))
    FROM json_each(${document}) AS entry ${names ? `WHERE entry.key NOT IN (${names})` : ""})`;
}

function validateNode(node, document, from, where) {
  return validateRecord(node.fields, document, node.table, from, where, [], Boolean(node.extensions));
}

// The JSON of the list element that json_each is on. json_each returns a
// scalar as an SQL value, which turns true and false into 1 and 0 and loses
// the spelling of a number or string, so an element used to be read from the
// parent document by its path. SQLite folds the parent's subquery into the
// statement, so that read rebuilt the parent's whole document for every
// element and a save cost the square of the list's length (6,000 strings:
// 17 s). An object or an array is its value and true, false and null are their
// type, so those come from json_each unchanged. With `sameValue` a string or an
// integer does too: its spelling can change ("-0", an escaped letter) but its
// type and value cannot, and those are all that a field which does not keep
// JSON text reads. Anything else is still read from the parent.
function elementJson(parentDocument, sameValue) {
  return `CASE WHEN entry.type IN ('object', 'array') THEN json(entry.value)
        WHEN entry.type IN ('true', 'false', 'null') THEN json(entry.type)${sameValue ? `
        WHEN entry.type = 'text' OR typeof(entry.value) = 'integer' THEN entry.value` : ""}
        ELSE json(${parentDocument} -> entry.fullkey) END`;
}

// Each descriptor names an actual relation and its columns. Parent IDs join
// decomposed records, and the property mask preserves omitted versus null
// fields in the legacy projection. A child never needs to retain its wrapper.
function nestedRecordSchema(view, roots, { existingRoots = 0, refreshViews = [] } = {}) {
  const definitions = [];
  const triggers = [];

  function compile(node, parent = null, link = null) {
    const table = node.table;
    if (node.fragment) {
      // The association owns the typed snapshot and deletes it with the parent.
      const ordered = link?.kind === "array";
      if (!ordered && link?.kind !== "object") throw new Error("A shared fragment must be an object or an array child");
      const { table: fragmentTable, view } = node.fragment;
      definitions.push(`
CREATE TABLE ${table} (
  parent_id INTEGER NOT NULL REFERENCES ${parent.table} ON DELETE CASCADE,
  ${ordered ? "ordinal INTEGER NOT NULL CHECK (ordinal >= 0)," : ""}
  snapshot_key TEXT GENERATED ALWAYS AS ('${table}:' || parent_id${ordered ? " || ':' || ordinal" : ""}) STORED UNIQUE
    REFERENCES ${fragmentTable}(legacy_key),
  PRIMARY KEY (parent_id${ordered ? ", ordinal" : ""})
) STRICT;
CREATE VIEW ${table}_legacy_rows AS
  SELECT parent_id${ordered ? ", ordinal" : ""}, (SELECT fragment.json FROM ${view} AS fragment
    WHERE fragment.key = ${table}.snapshot_key) AS json FROM ${table};
CREATE TRIGGER ${table}_remove_snapshot AFTER DELETE ON ${table} BEGIN
  DELETE FROM ${fragmentTable} WHERE legacy_key = OLD.snapshot_key;
END;`);
      return { table, fragment: node.fragment };
    }
    const children = node.children || [];
    const fields = [...node.fields];
    if (node.scalarFallback) fields.push([legacyScalarProperty, "legacy_scalar_json", "jsonScalar"]);
    const keys = ["row_id INTEGER PRIMARY KEY"];
    const constraints = [...(node.constraints || [])];
    const preserveOrder = node.preserveOrder || Boolean(node.extensions);
    if (preserveOrder) keys.push("legacy_property_order TEXT CHECK (json_type(legacy_property_order) = 'array')");
    if (!parent) {
      keys.push("legacy_key TEXT NOT NULL UNIQUE");
      if (node.recordsDigests) keys.push(digestColumnDefinition);
    } else {
      keys.push(`parent_id INTEGER NOT NULL REFERENCES ${parent.table} ON DELETE CASCADE`);
      if (link.kind === "map") {
        keys.push("member_key TEXT NOT NULL", "member_order INTEGER NOT NULL");
        constraints.push("UNIQUE (parent_id, member_key)");
      } else if (link.kind === "array") {
        keys.push("ordinal INTEGER NOT NULL CHECK (ordinal >= 0)");
        constraints.push("UNIQUE (parent_id, ordinal)");
      } else {
        constraints.push("UNIQUE (parent_id)");
      }
    }
    const substitutions = {};
    for (const child of children) {
      const kind = child.kind === "map" ? "object" : child.kind;
      const column = `${child.node.table}_kind`;
      fields.push([child.property, column, kind]);
      const relation = `${child.node.table}_legacy_rows`;
      const childJson = child.toLegacy ? child.toLegacy("child.json") : child.node.scalarFallback
        ? `COALESCE(child.json -> '$.${legacyScalarProperty}', child.json)`
        : child.node.tuple
        ? `json_array(${tupleProperties(child.node).map(property => `json(child.json -> '$.${property}')`).join(", ")})`
        : child.node.scalar ? "child.json -> '$.value'"
          : child.valueProperty ? `child.json -> '$.${child.valueProperty}'` : "child.json";
      const query = {
        object: childJson,
        array: `json_group_array(json(${childJson}) ORDER BY child.ordinal)`,
        map: `json_group_object(child.member_key, json(${childJson}) ORDER BY child.member_order)`,
      }[child.kind];
      substitutions[child.property] = `json(CASE WHEN ${column} = '${kind}' THEN (
          SELECT ${query} FROM ${relation} AS child WHERE child.parent_id = ${table}.row_id
        ) END)`;
    }

    fields.push(...(node.trailingFields || []));
    definitions.push(createTable(table, keys, fields, constraints));
    const projection = project(fields, substitutions);
    const extensions = node.extensions ? compile({
      table: `${table}_extensions`,
      fragment: node.extensions,
    }, node, { kind: "object" }) : null;
    definitions.push(`CREATE VIEW ${table}_legacy_rows AS SELECT ${parent ? "parent_id" : "legacy_key"}
      ${link?.kind === "map" ? ", member_key, member_order" : ""}
      ${link?.kind === "array" ? ", ordinal" : ""},
      ${preserveOrder ? orderedProjection(projection, table, extensions) : projection}
      AS json FROM ${table};`);
    return { table, fields, preserveOrder, extensions, scalar: node.scalar,
      tuple: node.tuple ? tupleProperties(node) : null, scalarFallback: node.scalarFallback,
      children: children.map(child => ({ ...child, node: compile(child.node, node, child) })) };
  }

  function insertExtensions(node, sourceSql, onlyWhen = "") {
    if (!node.extensions) return "";
    const table = node.extensions.table;
    const properties = extensionProperties("source.document", node.fields);
    const source = `FROM (${sourceSql}) AS source WHERE ${properties} <> '{}'${onlyWhen ? ` AND ${onlyWhen}` : ""}`;
    return `
      INSERT INTO ${node.extensions.fragment.view} (key, json)
        SELECT '${table}:' || source.row_id, ${properties} ${source};
      INSERT INTO ${table} (parent_id) SELECT source.row_id ${source};`;
  }

  // LU stock seam (port 261126.2, r89 FIX-1 'npc in-place reach'): an OBJECT child whose fragment opted into in-place values
  // keeps its link row (and with it the fragment document) across a root rewrite, so the fragment's own write trigger sees the
  // saved nodes. Rollback EVEJS_NPC_TYPED_INPLACE=0 (same switch as the fragment trigger). Every other child: stock SQL.
  function keepsLink({ kind, node }) {
    return kind === "object" && Boolean(node.fragment?.inPlaceValues) && inPlaceEnabled();
  }

  function insertChildren(parent, sourceSql) {
    return parent.children.map(child => insertChild(child, sourceSql)).join("\n");
  }

  function insertChild({ property, kind, node, valueProperty, fromLegacy }, sourceSql, entryWhere = "") {
    const path = `'$.${property}'`;
    const parentDocument = "source.document";
    const isObject = kind === "object";
    const jsonType = kind === "array" ? "array" : "object";
    const from = `FROM (${sourceSql}) AS source${isObject ? "" : ` CROSS JOIN json_each(${parentDocument}, ${path}) AS entry`}`;
    const where = `json_type(${parentDocument}, ${path}) = '${jsonType}'${entryWhere ? ` AND ${entryWhere}` : ""}`;
    let document = isObject ? `${parentDocument} -> ${path}` : "entry.value";
    // A field that keeps its value's JSON text reads it with ->.
    if (node.scalar) document = `json_object('value', ${elementJson(parentDocument,
      !fromLegacy && !writeFields(node.fields, "document").includes("document ->"))})`;
    if (node.scalarFallback) document = `CASE WHEN entry.type IN ('null', 'text', 'integer', 'real', 'false', 'true')
        THEN json_object('${legacyScalarProperty}', json(${parentDocument} -> entry.fullkey)) ELSE entry.value END`;
    const tuple = node.tuple;
    if (tuple) document = `json_object(${tuple.map((field, index) =>
      `'${field}', json(entry.value -> '$[${index}]')`).join(", ")})`;
    if (valueProperty) document = `json_object('${valueProperty}', ${elementJson(parentDocument, false)})`;
    if (fromLegacy) document = fromLegacy(document);
    const columns = ["parent_id"];
    const values = ["source.row_id"];
    let match = "child.parent_id = source.row_id";
    if (kind === "map") {
      columns.push("member_key", "member_order");
      values.push("entry.key", "entry.id");
      match += " AND child.member_key = entry.key";
    } else if (kind === "array") {
      columns.push("ordinal");
      values.push("entry.key");
      match += " AND child.ordinal = entry.key";
    }
    if (node.fragment) {
      const key = `'${node.table}:' || source.row_id${isObject ? "" : " || ':' || entry.key"}`;
      return `
      INSERT INTO ${node.fragment.view} (key, json)
        SELECT ${key}, ${document} ${from} WHERE ${where};
      INSERT INTO ${node.table} (${columns.join(", ")})
        SELECT ${values.join(", ")} ${from} WHERE ${where}${keepsLink({ kind, node }) ? `
        ON CONFLICT (parent_id) DO NOTHING` : ""};`;
    }
    // LU stock seam (port 261126.2): CROSS JOIN = the same rows as the stock inner JOIN, but it fixes the loop order
    // (source, entry, child). With a plain JOIN SQLite may scan json_each of a large member once per child row
    // (quadratic: ~3 s of a 3.5 s save of 2000 receipts, the 'database is locked' write hold).
    const childSource = `SELECT child.row_id, ${document} AS document
        ${from} CROSS JOIN ${node.table} AS child ON ${match} WHERE ${where}`;
    if (node.preserveOrder) {
      columns.push("legacy_property_order");
      values.push(propertyOrder(document));
    }
    columns.push(...recordColumns(node.fields));
    const tupleCheck = tuple ? `SELECT RAISE(ABORT, 'Invalid ${node.table} tuple') ${from}
        WHERE ${where} AND (entry.type <> 'array' OR json_array_length(entry.value) <> ${tuple.length});` : "";
    return `
      ${tupleCheck}
      ${validateNode(node, document, from, where)}
      INSERT INTO ${node.table} (${columns.join(", ")})
        SELECT ${values.join(", ")}, ${writeFields(node.fields, document)} ${from} WHERE ${where};
      ${insertExtensions(node, childSource)}
      ${insertChildren(node, childSource)}`;
  }

  function upsertChangedRows(table, keys, columns) {
    const assignments = columns.map(column => `${column} = excluded.${column}`).join(", ");
    const tuple = alias => `(${columns.map(column => `${alias}.${column}`).join(", ")})`;
    return `ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${assignments}
        WHERE ${tuple(table)} IS NOT ${tuple("excluded")}`;
  }

  function orderedMapRows(table, incomingSql) {
    // Existing rows can have sparse order values (legacy JSON offsets). Keep
    // them while the incoming keys keep their relative order. New keys at the
    // end get the next slots. A reorder or insertion in the middle uses ranks.
    return `
      WITH positions AS (
        SELECT incoming.*, saved.member_order AS saved_order,
          row_number() OVER input_order AS position,
          lag(saved.member_order) OVER input_order AS previous_order
        FROM (${incomingSql}) AS incoming
        LEFT JOIN ${table} AS saved USING (parent_id, member_key)
        WINDOW input_order AS (PARTITION BY incoming.parent_id ORDER BY incoming.input_order)
      ), ranks AS (
        SELECT positions.*,
          max(CASE WHEN saved_order IS NOT NULL AND position > 1
            AND (previous_order IS NULL OR previous_order >= saved_order) THEN 1 ELSE 0 END)
            OVER siblings AS needs_reorder,
          max(saved_order) OVER siblings AS last_saved_order,
          count(saved_order) OVER siblings AS saved_count
        FROM positions
        WINDOW siblings AS (PARTITION BY parent_id)
      )
      SELECT parent_id, member_key, document,
        CASE WHEN needs_reorder THEN position - 1
          ELSE coalesce(saved_order, coalesce(last_saved_order, -1) + (position - saved_count))
        END AS member_order
      FROM ranks`;
  }

  function reconcileChildren(parent, sourceSql) {
    return parent.children.map(child => reconcileChild(child, sourceSql)).join("\n");
  }

  function reconcileChild({ property, kind, node, valueProperty, fromLegacy, toLegacy }, sourceSql) {
    const { table } = node;
    if (node.fragment || node.extensions || node.tuple || node.scalarFallback || valueProperty || fromLegacy || toLegacy ||
        (node.scalar && kind === "object")) {
      throw new Error(`Unsupported incremental child: ${table}`);
    }
    const path = `'$.${property}'`;
    const fromParent = `FROM (${sourceSql}) AS source`;
    const isObject = kind === "object";
    const jsonType = kind === "array" ? "array" : "object";
    const type = `json_type(source.document, ${path})`;
    const from = isObject ? fromParent : `${fromParent} CROSS JOIN jsonb_each(source.document, ${path}) AS entry`;
    const isMap = kind === "map";
    const key = isMap ? "member_key" : "ordinal";
    const keys = isObject ? ["parent_id"] : ["parent_id", key];

    let document = isObject ? `jsonb_extract(source.document, ${path})`
      : "CASE WHEN entry.type = 'object' THEN entry.value END";
    if (node.scalar) {
      // jsonb_each returns SQL 0/1 for booleans. Preserve their JSON type so
      // an integer list still rejects booleans, while allowing JSON null.
      document = `jsonb_object('value', CASE entry.type
        WHEN 'false' THEN jsonb('false') WHEN 'true' THEN jsonb('true') ELSE entry.value END)`;
    }
    const incoming = `SELECT source.row_id AS parent_id, ${document} AS document
      ${isObject ? "" : `, entry.key AS ${key}`}${isMap ? ", entry.id AS input_order" : ""}
      ${from} WHERE ${type} = '${jsonType}'`;

    const duplicates = isMap ? `
      SELECT RAISE(ABORT, 'Duplicate ${table} member key') FROM (${incoming}) AS incoming
        GROUP BY parent_id, member_key HAVING count(*) > 1;` : "";
    // EXCEPT builds the incoming key set once per statement. A correlated
    // search would walk the entire incoming map for each saved row.
    const removeMissing = isObject ? `
      DELETE FROM ${table} WHERE parent_id IN (
        SELECT source.row_id ${fromParent} WHERE ${type} IS NOT 'object'
      );` : `
      DELETE FROM ${table} WHERE (parent_id, ${key}) IN (
        SELECT saved.parent_id, saved.${key} ${fromParent}
          CROSS JOIN ${table} AS saved ON saved.parent_id = source.row_id
        EXCEPT
        SELECT parent_id, ${key} FROM (${incoming}) AS incoming
      );`;

    const columns = recordColumns(node.fields);
    const orderColumn = isMap ? ["member_order"] : [];
    const propertyOrderColumn = node.preserveOrder ? ["legacy_property_order"] : [];
    const changedColumns = [...orderColumn, ...propertyOrderColumn, ...columns];
    const values = [
      ...keys,
      ...orderColumn,
      ...(node.preserveOrder ? [propertyOrder("incoming.document")] : []),
      writeFields(node.fields, "incoming.document"),
    ];
    const savedSource = `SELECT saved.row_id, incoming.document FROM (${incoming}) AS incoming
      CROSS JOIN ${table} AS saved ON ${keys.map(column => `saved.${column} = incoming.${column}`).join(" AND ")}`;
    return `
      ${duplicates}
      ${validateNode(node, "incoming.document", `FROM (${incoming}) AS incoming`)}
      ${removeMissing}
      INSERT INTO ${table} (${[...keys, ...changedColumns].join(", ")})
        SELECT ${values.join(", ")} FROM (${isMap ? orderedMapRows(table, incoming) : incoming}) AS incoming WHERE 1
        ${upsertChangedRows(table, keys, changedColumns)};
      ${reconcileChildren(node, savedSource)}`;
  }

  // A change-aware save rewrites a part only when its digest differs from the
  // saved one. Each part is saved by a trigger of its own, which its parent
  // fires through the parts view only when the part changed. The trigger gets
  // the parent's row and, as NEW.json, the child's own value when it is updated
  // in place, or else a document holding just that property. A child updated in
  // place keeps its row, so its own parts are checked in turn; any other child
  // is deleted and written again whole. One trigger per part also keeps each
  // trigger small: SQLite keeps every cursor a trigger opens until the trigger
  // ends and walks them all for each new one.
  const partSource = "SELECT NEW.parent_id AS row_id, NEW.json AS document";

  function changeAwareChildren(node, plan, prefix, parentSource, save) {
    return node.children.map(child => {
      const key = prefix + child.property;
      if (plan.children[child.property] && plan.children[child.property].members) {
        const { inPlace } = plan.children[child.property];
        return save.part(key, child, parentSource, inPlace ? memberInPlaceChild(child, key, save, inPlace) : memberChild(child, key, save), false);
      }
      const body = plan.children[child.property]
        ? inPlaceChild(child, plan.children[child.property], key, save)
        : `
      DELETE FROM ${child.node.table} WHERE parent_id = NEW.parent_id;
      ${insertChild(child, partSource)}`;
      return save.part(key, child, parentSource, body, Boolean(plan.children[child.property]));
    }).join("\n");
  }

  // The digest keys equal in the new and the saved digests; the saved ones are read before they are replaced.
  const unchangedDigests = save => `(SELECT same.key FROM (SELECT key, value FROM json_each(NEW.${DIGEST_COLUMN})
      INTERSECT SELECT key, value FROM json_each((SELECT saved.${DIGEST_COLUMN} FROM ${save.table} AS saved
        WHERE saved.legacy_key = NEW.key))) AS same)`;

  // LU seam: a map child saved member by member. Members gone from the document are deleted; members whose
  // digest ("<key>/<member>") differs from the saved one (or that have none) are deleted and written again,
  // children and extension fragments included (they cascade); every other member keeps its rows.
  function memberChild(child, key, save) {
    const path = `'$.${child.property}'`;
    // A member key the JSON path cannot carry (quote, backslash) has no digest: always rewritten.
    // LU seam (blocker 12): ONE set of unchanged digest keys per statement (INTERSECT of the new and the saved digests, the
    // memberInPlaceChild pattern) and a set lookup per member. The old form ran `digests ->> path` twice per member, a linear key
    // scan of a JSONB object per rock = O(N^2) per row (a 16,000-rock system took seconds even for one changed rock).
    // No digests / no saved row / a member absent from the new digests / a differing value: not in the set = changed.
    const memberChanged = `(instr(entry.key, '"') > 0 OR instr(entry.key, char(92)) > 0
      OR NOT (('${key}/' || entry.key) IN ${unchangedDigests(save)}))`;
    return `
      DELETE FROM ${child.node.table} WHERE parent_id = NEW.parent_id AND (
        member_key NOT IN (SELECT gone.key FROM json_each(NEW.json, ${path}) AS gone)
        OR member_key IN (SELECT entry.key FROM json_each(NEW.json, ${path}) AS entry WHERE ${memberChanged}));
      ${insertChild(child, partSource, memberChanged)}`;
  }

  // LU seam: a map child whose members keep their rows (a corporation's wallet divisions). A member row is
  // updated in place, so its children are not cascaded away; each child map is saved member by member (a changed
  // receipt rewrites that receipt only) and every other child is rewritten whole only when its digest changed.
  // Digest keys: "<key>/<member>/<child>" (whole) and "<key>/<member>/<child>/<entry>" (map child entry). A key
  // the digests do not hold (none computed, or not equal to the saved one) always counts as changed.
  function memberInPlaceChild(child, key, save, inPlace) {
    const { node } = child;
    const path = `'$.${child.property}'`;
    // The digest keys equal in the new and the saved digests; the saved ones are read before they are replaced.
    const unchanged = unchangedDigests(save);
    const members = filter => `SELECT member.row_id AS row_id, entry.value AS document, entry.key AS member
      FROM (${partSource}) AS holder CROSS JOIN json_each(NEW.json, ${path}) AS entry
      JOIN ${node.table} AS member ON member.parent_id = holder.row_id AND member.member_key = entry.key
      WHERE json_type(NEW.json, ${path}) = 'object'${filter ? ` AND ${filter}` : ""}`;
    const from = `FROM (${partSource}) AS source CROSS JOIN json_each(source.document, ${path}) AS entry`;
    const where = `json_type(source.document, ${path}) = 'object'`;
    const columns = ["parent_id", "member_key", "member_order"];
    const values = ["source.row_id", "entry.key", "entry.id"];
    if (node.preserveOrder) {
      columns.push("legacy_property_order");
      values.push(propertyOrder("entry.value"));
    }
    columns.push(...recordColumns(node.fields));
    values.push(writeFields(node.fields, "entry.value"));
    const assignments = upsertAssignments(columns.slice(2), node.fields, {});
    const extensions = node.extensions ? `
      DELETE FROM ${node.extensions.table} WHERE parent_id IN (SELECT row_id FROM (${members("")}));
      ${insertExtensions(node, members(""))}` : "";
    const prefix = `'${key}/' || `;
    const parts = node.children.map(sub => {
      if (inPlace.maps.includes(sub.property)) {
        const subPath = `'$.${sub.property}'`;
        const digestKey = (member, entry) => `(${prefix}${member} || '/${sub.property}/' || ${entry})`;
        return `
      DELETE FROM ${sub.node.table} WHERE parent_id IN (SELECT row_id FROM (${members("")})) AND (parent_id, member_key) NOT IN (
        SELECT kept.row_id, each.key FROM (${members("")}) AS kept CROSS JOIN json_each(kept.document, ${subPath}) AS each
        WHERE json_type(kept.document, ${subPath}) = 'object' AND ${digestKey("kept.member", "each.key")} IN ${unchanged});
      ${insertChild(sub, members(""), `NOT (${digestKey("source.member", "entry.key")} IN ${unchanged})`)}`;
      }
      const sameDigest = `(${prefix}entry.key || '/${sub.property}') IN ${unchanged}`;
      return `
      DELETE FROM ${sub.node.table} WHERE parent_id IN (SELECT row_id FROM (${members(`NOT (${sameDigest})`)}));
      ${insertChild(sub, members(`NOT (${sameDigest})`))}`;
    }).join("\n");
    return `
      DELETE FROM ${node.table} WHERE parent_id = NEW.parent_id AND (json_type(NEW.json, ${path}) IS NOT 'object'
        OR member_key NOT IN (SELECT gone.key FROM json_each(NEW.json, ${path}) AS gone));
      ${validateNode(node, "entry.value", from, where)}
      INSERT INTO ${node.table} (${columns.join(", ")})
        SELECT ${values.join(", ")} ${from} WHERE ${where}
        ON CONFLICT (parent_id, member_key) DO UPDATE SET ${assignments};
      ${extensions}
      ${parts}`;
  }

  // An unchanged JSON field keeps its stored text.
  function upsertAssignments(columns, fields, fieldChanged) {
    const kept = new Map(Object.entries(fieldChanged).map(([property, condition]) =>
      [fields.find(([name]) => name === property)[1], condition]));
    return columns.map(column => kept.has(column)
      ? `${column} = CASE WHEN ${kept.get(column)} THEN excluded.${column} ELSE ${column} END`
      : `${column} = excluded.${column}`).join(", ");
  }

  function inPlaceChild(child, plan, key, save) {
    const { node } = child;
    // The child's own value, as JSONB, so a large part is never copied or
    // rendered to text only to reach one of its fields.
    const document = "source.document";
    const from = `FROM (${partSource}) AS source`;
    const where = "json_type(source.document) = 'object'";
    const childSource = `SELECT child.row_id, NEW.json AS document FROM ${node.table} AS child
        WHERE child.parent_id = NEW.parent_id AND json_type(NEW.json) = 'object'`;
    const fieldChanged = Object.fromEntries(plan.fields.map(field => [field, save.changed(`${key}/${field}`)]));
    const columns = ["parent_id"];
    const values = ["source.row_id"];
    if (node.preserveOrder) {
      columns.push("legacy_property_order");
      values.push(propertyOrder(document));
    }
    columns.push(...recordColumns(node.fields));
    values.push(writeFields(node.fields, document, fieldChanged));
    const extensions = node.extensions ? `
      DELETE FROM ${node.extensions.table} WHERE parent_id IN (SELECT row_id FROM (${childSource}));
      ${insertExtensions(node, childSource)}` : "";
    return `
      DELETE FROM ${node.table} WHERE parent_id = NEW.parent_id AND json_type(NEW.json) IS NOT 'object';
      ${validateNode(node, document, from, where)}
      INSERT INTO ${node.table} (${columns.join(", ")})
        SELECT ${values.join(", ")} ${from} WHERE ${where}
        ON CONFLICT (parent_id) DO UPDATE SET ${upsertAssignments(columns.slice(1), node.fields, fieldChanged)};
      ${extensions}
      ${changeAwareChildren(node, plan, `${key}/`, childSource, save)}`;
  }

  const compiled = roots.map((root, index) => {
    const definitionCount = definitions.length;
    const node = compile(root.changeAware ? { ...root.node, recordsDigests: true } : root.node);
    if (index < existingRoots) {
      const replacements = definitions.splice(definitionCount).filter(sql =>
        refreshViews.some(name => sql.startsWith(`CREATE VIEW ${name} AS `)));
      definitions.push(...replacements);
    }
    const { table, fields } = node;
    const plan = root.changeAware ? digestPlan(root.node) : null;
    const incremental = root.node.incrementalChildren === true;
    if (incremental && (plan || node.extensions)) {
      throw new Error(`Unsupported incremental root: ${table}`);
    }
    // A part is unchanged when the saved digest and the new one are equal. A save
    // without digests, or over a record saved without them, rewrites every part.
    const changed = key => `COALESCE((SELECT NEW.${DIGEST_COLUMN} IS NULL OR saved.${DIGEST_COLUMN} IS NULL
      OR saved.${DIGEST_COLUMN} ->> '$."${key}"' IS NOT NEW.${DIGEST_COLUMN} ->> '$."${key}"'
      FROM ${table} AS saved WHERE saved.legacy_key = NEW.key), 1)`;
    const fieldChanged = plan ? Object.fromEntries(plan.fields.map(field => [field, changed(field)])) : {};
    const columns = recordColumns(fields);
    const document = root.fromLegacy ? root.fromLegacy("NEW.json")
      : root.valueProperty ? `json_object('${root.valueProperty}', json(NEW.json))` : "NEW.json";
    const values = [writeFields(fields, document, fieldChanged)];
    if (node.preserveOrder) {
      columns.push("legacy_property_order");
      values.push(propertyOrder(document));
    }
    const sourceSql = `SELECT row_id, ${document} AS document FROM ${table} WHERE legacy_key = NEW.key`;
    const parts = `${table}_parts`;
    const save = { table, changed, triggers: [], part: (key, { property, node: { table: name } }, parentSource, body, inPlace) => {
      save.triggers.push(`CREATE TRIGGER ${name}_write INSTEAD OF INSERT ON ${parts} WHEN NEW.part = '${key}' BEGIN${body}
    END;`);
      return `
      INSERT INTO ${parts} (key, json, ${DIGEST_COLUMN}, part, parent_id)
        SELECT NEW.key, ${inPlace ? `jsonb_extract(source.document, '$.${property}')`
          : `CASE WHEN json_type(source.document, '$.${property}') IS NULL THEN jsonb_object()
          ELSE jsonb_object('${property}', jsonb_extract(source.document, '$.${property}')) END`},
          NEW.${DIGEST_COLUMN}, '${key}', source.row_id
        FROM (${parentSource}) AS source WHERE ${changed(key)};`;
    } };
    if (plan) definitions.push(`CREATE VIEW ${parts} AS
  SELECT NULL AS key, NULL AS json, NULL AS ${DIGEST_COLUMN}, NULL AS part, NULL AS parent_id WHERE 0;`);
    // The extension fragment is rewritten only when its digest ("$ext") changed (opt-in roots); no digests / a saved row without one = rewritten.
    const extensionChanged = plan && plan.extensions ? changed("$ext") : "";
    const deleteExtensions = node.extensions ? `DELETE FROM ${node.extensions.table} WHERE parent_id =
        (SELECT row_id FROM ${table} WHERE legacy_key = NEW.key)${extensionChanged ? ` AND ${extensionChanged}` : ""};` : "";
    const onConflict = incremental ? upsertChangedRows(table, ["legacy_key"], columns)
      : `ON CONFLICT (legacy_key) DO UPDATE SET ${upsertAssignments(columns, fields, fieldChanged)}`;
    const rewrite = incremental ? reconcileChildren(node, sourceSql) : plan ? `
      ${deleteExtensions}
      ${insertExtensions(node, sourceSql, extensionChanged)}
      ${changeAwareChildren(node, plan, "", sourceSql, save)}
      UPDATE ${table} SET ${DIGEST_COLUMN} = NEW.${DIGEST_COLUMN} WHERE legacy_key = NEW.key;` : `
      ${node.children.map(child => `DELETE FROM ${child.node.table} WHERE parent_id = (SELECT row_id FROM ${table} WHERE legacy_key = NEW.key)${
        keepsLink(child) ? ` AND json_type(${document}, '$.${child.property}') IS NOT 'object'` : ""};`).join("\n")}
      ${deleteExtensions}
      ${insertExtensions(node, sourceSql)}
      ${insertChildren(node, sourceSql)}`;
    triggers.push(`CREATE TRIGGER ${table}_write INSTEAD OF INSERT ON ${view} WHEN ${root.when} BEGIN
      ${validateNode(node, document)}
      INSERT INTO ${table} (legacy_key, ${columns.join(", ")}) VALUES (NEW.key, ${values.join(", ")})
        ${onConflict};${rewrite}
    END;`);
    triggers.push(...save.triggers);
    const projection = root.toLegacy ? root.toLegacy("json")
      : root.valueProperty ? `json -> '$.${root.valueProperty}'` : "json";
    return { ...node, projection };
  });
  // The digests are an input only: reads always see NULL.
  const digestInput = roots.some(root => root.changeAware) ? `, NULL AS ${DIGEST_COLUMN}` : "";
  return `
${definitions.join("\n")}
CREATE VIEW ${view} AS ${compiled.map(({ table, projection }) =>
    `SELECT legacy_key AS key, ${projection} AS json${digestInput} FROM ${table}_legacy_rows`
  ).join(" UNION ALL ")};
${triggers.join("\n")}
CREATE TRIGGER ${view}_invalid_key INSTEAD OF INSERT ON ${view}
WHEN NOT (${roots.map(root => `COALESCE((${root.when}), 0)`).join(" OR ")}) BEGIN
  SELECT RAISE(ABORT, 'Unrecognized ${view} record key');
END;
CREATE TRIGGER ${view}_remove INSTEAD OF DELETE ON ${view} BEGIN
  ${compiled.map(({ table }) => `DELETE FROM ${table} WHERE legacy_key = OLD.key;`).join("\n  ")}
END;
`;
}

function groupedRecordRoots(group, node, valueProperty = null) {
  return [{
    when: `NEW.key = '${group}'`,
    node: { table: `${node.table}_collection`, fields: [] },
  }, {
    when: `substr(NEW.key, 1, ${group.length + 1}) = '${group}' || char(31)`,
    node,
    valueProperty,
  }];
}

function numericGroupRoots(group, keyColumn, node, valueProperty = null) {
  const key = `substr(legacy_key, ${group.length + 2})`;
  return groupedRecordRoots(group, {
    ...node,
    constraints: [
      `${keyColumn} INTEGER GENERATED ALWAYS AS (CAST(${key} AS INTEGER)) STORED UNIQUE`,
      `CHECK (${keyColumn} BETWEEN 1 AND 9007199254740991 AND ${key} = CAST(${keyColumn} AS TEXT))`,
      ...(node.constraints || []),
    ],
  }, valueProperty);
}

function scalarCollection(property, table, column, kind = "array", type = "int") {
  return { property, kind, node: { table, scalar: true, fields: [["value", column, type]] } };
}

module.exports = {
  nestedRecordSchema, groupedRecordRoots, numericGroupRoots, scalarCollection,
  digestPlan, DIGEST_COLUMN, digestColumnDefinition, elementJson,
};
