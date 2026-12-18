// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const columnTypes = {
  text: "TEXT", int: "INTEGER", intOrBoolean: "INTEGER", intOrText: "ANY", bool: "INTEGER", boolWithLegacy: "INTEGER", real: "REAL", cents: "INTEGER",
  decimal: "INTEGER", decimalOrEmpty: "INTEGER", entityID: "INTEGER", instanceScopeID: "INTEGER", filetimeWithLegacy: "INTEGER",
  json: "TEXT", jsonScalar: "TEXT", scalar: "ANY", object: "TEXT", array: "TEXT",
};

const jsTrimWhitespace = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
const entityIDSentinels = ["invalid-persistent-identity", "invalid-entity-interaction-scope"];
// Keep each JSON call below the SQLite 127-argument limit and its
// independently writable presence mask within a signed SQLite integer.
const FIELDS_PER_MASK = 60;

function maskColumn(index) {
  return index === 0 ? "property_mask" : `property_mask_${index + 1}`;
}

function fieldChunks(fields) {
  return Array.from({ length: Math.max(1, Math.ceil(fields.length / FIELDS_PER_MASK)) },
    (_, index) => fields.slice(index * FIELDS_PER_MASK, (index + 1) * FIELDS_PER_MASK));
}

function recordColumns(fields) {
  return [...fieldChunks(fields).map((_, index) => maskColumn(index)), ...fields.flatMap(([, name, kind]) => {
    if (kind === "boolWithLegacy" || kind === "filetimeWithLegacy") return [name, `${name}_legacy_json`];
    if (kind === "entityID") return [name, `${name}_json_representation`];
    if (kind === "instanceScopeID") return [name, `${name}_invalid_scope`];
    if (kind === "intOrBoolean" || kind === "scalar") return [name, `${name}_is_boolean`];
    return [name];
  })];
}

function createTable(table, keys, fields, constraints = []) {
  const columns = fields.map(([, name, kind]) => {
    const check = {
      bool: ` CHECK (${name} IN (0, 1))`,
      boolWithLegacy: ` CHECK (${name} IN (0, 1)),
        ${name}_legacy_json TEXT CHECK (${name}_legacy_json IS NULL OR json_valid(${name}_legacy_json))`,
      filetimeWithLegacy: ` CHECK (${name} >= 0),
        ${name}_legacy_json TEXT CHECK (${name}_legacy_json IS NULL OR json_valid(${name}_legacy_json))`,
      json: ` CHECK (${name} IS NULL OR json_valid(${name}))`,
      jsonScalar: ` CHECK (json_type(${name}) NOT IN ('object', 'array'))`,
      int: ` CHECK (${name} BETWEEN -9007199254740991 AND 9007199254740991)`,
      intOrBoolean: ` CHECK (${name} BETWEEN -9007199254740991 AND 9007199254740991),
        ${name}_is_boolean INTEGER CHECK (${name}_is_boolean IS NULL OR (${name}_is_boolean = 1 AND ${name} IS NOT NULL AND ${name} IN (0, 1)))`,
      intOrText: ` CHECK (typeof(${name}) IN ('null', 'integer', 'text'))`,
      scalar: ` CHECK (typeof(${name}) IN ('null', 'integer', 'real', 'text')),
        ${name}_is_boolean INTEGER CHECK (${name}_is_boolean IS NULL OR (${name}_is_boolean = 1 AND typeof(${name}) = 'integer' AND ${name} IN (0, 1)))`,
      cents: ` CHECK (${name} BETWEEN -9007199254740991 AND 9007199254740991)`,
      decimalOrEmpty: ` CHECK (${name} >= -1)`,
      entityID: `, ${name}_json_representation INTEGER CHECK (${name}_json_representation BETWEEN 1 AND 3)`,
      instanceScopeID: ` CHECK (${name} BETWEEN 0 AND 9007199254740991),
        ${name}_invalid_scope INTEGER CHECK (${name}_invalid_scope IS NULL OR
          (${name}_invalid_scope IN (1, 2) AND ${name} IS NULL))`,
      object: ` CHECK (${name} IN ('object', 'null'))`,
      array: ` CHECK (${name} IN ('array', 'null'))`,
    }[kind] || "";
    return `${name} ${columnTypes[kind]}${check}`;
  });
  const masks = fieldChunks(fields).map((_, index) => `${maskColumn(index)} INTEGER NOT NULL`);
  return `CREATE TABLE ${table} (${[...keys, ...masks, ...columns, ...constraints].join(",\n")} ) STRICT;`;
}

function integerFiletime(type, value) {
  return `(CAST(${value} AS INTEGER) >= 0 AND ((${type} = 'integer' AND typeof(${value}) = 'integer') OR
    (${type} = 'text' AND CAST(CAST(${value} AS INTEGER) AS TEXT) = ${value})))`;
}

function validateField(field, document) {
  const [property, , kind] = field;
  const type = `json_type(${document}, '$.${property}')`;
  const value = `json_extract(${document}, '$.${property}')`;
  const accepted = {
    text: `${type} = 'text'`,
    int: `${type} = 'integer' AND typeof(${value}) = 'integer'`,
    intOrBoolean: `${type} IN ('true', 'false') OR (${type} = 'integer' AND typeof(${value}) = 'integer')`,
    intOrText: `${type} = 'text' OR (${type} = 'integer' AND typeof(${value}) = 'integer')`,
    bool: `${type} IN ('true', 'false')`,
    boolWithLegacy: "1",
    real: `${type} IN ('integer', 'real') AND abs(${value}) <= 1.7976931348623157e308`,
    cents: `${type} IN ('integer', 'real') AND ROUND(${value} * 100) / 100.0 = ${value}`,
    decimal: `${type} = 'text' AND CAST(CAST(${value} AS INTEGER) AS TEXT) = ${value}`,
    decimalOrEmpty: `${type} = 'text' AND (${value} = '' OR CAST(${value} AS INTEGER) >= 0 AND CAST(CAST(${value} AS INTEGER) AS TEXT) = ${value})`,
    entityID: `(${type} = 'integer' AND typeof(${value}) = 'integer') OR
      (${type} = 'text' AND (${value} IN ('${entityIDSentinels.join("', '")}') OR CAST(CAST(${value} AS INTEGER) AS TEXT) = ${value}))`,
    instanceScopeID: `(${type} = 'integer' AND typeof(${value}) = 'integer') OR
      (${type} = 'text' AND ${value} IN ('${entityIDSentinels.join("', '")}'))`,
    filetimeWithLegacy: kind === "filetimeWithLegacy" ? `${integerFiletime(type, value)} OR
      (${type} = 'object' AND COALESCE(${integerFiletime(
        `json_type(${document}, '$.${property}.value')`,
        `json_extract(${document}, '$.${property}.value')`)}, 0))` : "",
    json: "1",
    jsonScalar: `${type} NOT IN ('object', 'array')`,
    scalar: `${type} IN ('true', 'false', 'text') OR (${type} = 'integer' AND typeof(${value}) = 'integer')
      OR (${type} = 'real' AND abs(${value}) <= 1.7976931348623157e308)`,
    object: `${type} = 'object'`,
    array: `${type} = 'array'`,
  }[kind];
  return `(${type} IS NULL OR ${type} = 'null' OR (${accepted}))`;
}

function invalidRecord(fields, document, extraKeys = [], allowUnknown = false) {
  const properties = [...fields.map(([property]) => property), ...extraKeys].map(property => `'${property}'`).join(", ");
  const invalidKeys = allowUnknown ? " GROUP BY key HAVING count(*) > 1"
    : properties ? ` GROUP BY key HAVING key NOT IN (${properties}) OR count(*) > 1` : "";
  return `json_type(${document}) IS NOT 'object' OR
    EXISTS (SELECT 1 FROM json_each(${document})${invalidKeys})
    OR NOT (${fields.map(field => validateField(field, document)).join(" AND ") || "1"})`;
}

function validateRecord(fields, document, label, from = "", where = "", extraKeys = [], allowUnknown = false) {
  return `SELECT RAISE(ABORT, 'Invalid ${label} field or shape') ${from} WHERE ${where ? `${where} AND ` : ""}(${invalidRecord(fields, document, extraKeys, allowUnknown)});`;
}

// `changed` maps a JSON field's property to a condition. The field's text is only
// rendered when the condition holds; otherwise the value is NULL and the caller
// keeps the stored column.
function writeFields(fields, document, changed = {}) {
  const masks = fieldChunks(fields).map(chunk => chunk.map(([property], index) =>
    `(CASE WHEN json_type(${document}, '$.${property}') IS NULL THEN 0 ELSE ${1n << BigInt(index)} END)`
  ).join(" + ") || "0");
  const values = fields.map(([property, , kind]) => {
    const value = `json_extract(${document}, '$.${property}')`;
    if (kind === "json" && changed[property]) return `CASE WHEN ${changed[property]} THEN ${document} -> '$.${property}' END`;
    if (kind === "json" || kind === "jsonScalar") return `${document} -> '$.${property}'`;
    if (kind === "intOrBoolean" || kind === "scalar") return `${value}, CASE WHEN json_type(${document}, '$.${property}') IN ('true', 'false') THEN 1 END`;
    if (kind === "boolWithLegacy") {
      const type = `json_type(${document}, '$.${property}')`;
      return `CASE ${type}
        WHEN 'true' THEN 1 WHEN 'false' THEN 0
        WHEN 'integer' THEN ${value} = 1 WHEN 'real' THEN ${value} = 1
        WHEN 'text' THEN lower(trim(${value}, ${jsTrimWhitespace})) IN ('1', 'true')
        WHEN 'object' THEN 0 WHEN 'array' THEN 0 ELSE NULL END,
        CASE WHEN ${type} NOT IN ('true', 'false', 'null') THEN ${document} -> '$.${property}' END`;
    }
    if (kind === "decimal") return `CAST(${value} AS INTEGER)`;
    if (kind === "decimalOrEmpty") return `CASE WHEN ${value} = '' THEN -1 ELSE CAST(${value} AS INTEGER) END`;
    if (kind === "filetimeWithLegacy") {
      const type = `json_type(${document}, '$.${property}')`;
      return `CAST(CASE WHEN ${type} = 'object' THEN json_extract(${document}, '$.${property}.value') ELSE ${value} END AS INTEGER),
        CASE WHEN ${type} IN ('object', 'integer') THEN ${document} -> '$.${property}' END`;
    }
    if (kind === "entityID") {
      // Entity snapshots can carry numeric IDs, decimal strings, or an
      // invalid-scope marker. Keep the ID indexable and round-trip its shape.
      const type = `json_type(${document}, '$.${property}')`;
      return `CASE WHEN ${value} NOT IN ('${entityIDSentinels.join("', '")}') THEN CAST(${value} AS INTEGER) END,
        CASE WHEN ${type} = 'text' THEN CASE ${value}
          WHEN '${entityIDSentinels[0]}' THEN 2 WHEN '${entityIDSentinels[1]}' THEN 3 ELSE 1 END END`;
    }
    if (kind === "instanceScopeID") {
      return `CASE WHEN json_type(${document}, '$.${property}') = 'integer' THEN ${value} END,
        CASE ${value} WHEN '${entityIDSentinels[0]}' THEN 1 WHEN '${entityIDSentinels[1]}' THEN 2 END`;
    }
    if (kind === "cents") return `CAST(ROUND(${value} * 100) AS INTEGER)`;
    if (kind === "object" || kind === "array") return `json_type(${document}, '$.${property}')`;
    return value;
  });
  return [...masks, ...values].join(",\n");
}

function project(fields, substitutions = {}) {
  if (!fields.length) return "json_object()";
  function projectionFor([property, name, kind]) {
    // Render cents from their integer quotient and remainder so large balances
    // keep exactly two decimal places in the legacy JSON projection.
    const projection = substitutions[property] || {
      bool: `json(CASE ${name} WHEN 0 THEN 'false' WHEN 1 THEN 'true' END)`,
      intOrBoolean: `json(CASE WHEN ${name}_is_boolean = 1 THEN CASE ${name} WHEN 0 THEN 'false' WHEN 1 THEN 'true' END
        ELSE CAST(${name} AS TEXT) END)`,
      scalar: `json(CASE WHEN ${name}_is_boolean = 1 THEN CASE ${name} WHEN 0 THEN 'false' WHEN 1 THEN 'true' END
        ELSE json_quote(${name}) END)`,
      boolWithLegacy: `json(COALESCE(${name}_legacy_json, CASE ${name} WHEN 0 THEN 'false' WHEN 1 THEN 'true' END))`,
      cents: `json(CASE WHEN ${name} IS NOT NULL THEN printf('%s%d.%02d',
        CASE WHEN ${name} < 0 THEN '-' ELSE '' END, abs(${name}) / 100, abs(${name}) % 100) END)`,
      decimal: `CAST(${name} AS TEXT)`,
      decimalOrEmpty: `CASE WHEN ${name} = -1 THEN '' ELSE CAST(${name} AS TEXT) END`,
      filetimeWithLegacy: `json(COALESCE(${name}_legacy_json, json_quote(CAST(${name} AS TEXT))))`,
      entityID: `CASE ${name}_json_representation WHEN 1 THEN CAST(${name} AS TEXT)
        WHEN 2 THEN '${entityIDSentinels[0]}' WHEN 3 THEN '${entityIDSentinels[1]}' ELSE ${name} END`,
      instanceScopeID: `CASE ${name}_invalid_scope WHEN 1 THEN '${entityIDSentinels[0]}'
        WHEN 2 THEN '${entityIDSentinels[1]}' ELSE ${name} END`,
      json: `json(${name})`,
      jsonScalar: `json(${name})`,
    }[kind] || name;
    return projection;
  }
  return fieldChunks(fields).reduce((document, chunk, maskIndex) => {
    const assignments = chunk.map(field =>
      `'${document ? "$." : ""}${field[0]}', ${projectionFor(field)}`);
    const value = document ? `json_set(${document}, ${assignments.join(",\n")})`
      : `json_object(${assignments.join(",\n")})`;
    const removePaths = chunk.map(([property], index) =>
      `CASE WHEN (${maskColumn(maskIndex)} & ${1n << BigInt(index)}) = 0 THEN '$.${property}' ELSE '$.__absent__' END`);
    return `json_remove(${value}, ${removePaths.join(",\n")})`;
  }, "");
}

module.exports = { createTable, recordColumns, invalidRecord, validateRecord, writeFields, project };
