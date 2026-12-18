"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { resolveDataDir } = require("../../gameStore/storeRoot");
const {
  createLargeJsonArrayTableReader,
} = require("../_secondary/largeJsonArrayTableReader");

const SAFE_TABLE_NAME = /^[A-Za-z0-9_]+$/;

// Tables the gameStore cache already reads one row at a time (the same map as
// LARGE_JSON_ARRAY_TABLES in gameStore/index.js; staticTableShare.test.js pins that they agree).
// One JSON.parse of the 246 MB celestials file holds ~425 MB of heap; the row-by-row read of the
// identical content holds ~150 MB. Reading it here the same way matters because the two readers
// now share one parsed copy (staticTableShare.js), and the copy that gets shared must be the lean one.
const LARGE_JSON_ARRAY_TABLES = new Map([
  ["celestials", "celestials"],
]);
const largeJsonArrayTableReader = createLargeJsonArrayTableReader({ fs });

function staticJsonTablePath(tableName, options = {}) {
  const normalizedTableName = String(tableName || "").trim();
  if (!SAFE_TABLE_NAME.test(normalizedTableName)) {
    throw new TypeError(`invalid static table name: ${normalizedTableName}`);
  }
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir();
  return path.join(dataDir, normalizedTableName, "data.json");
}

function readStaticJsonTable(tableName, options = {}) {
  let filePath;
  try {
    filePath = staticJsonTablePath(tableName, options);
    const arrayKey = LARGE_JSON_ARRAY_TABLES.get(String(tableName || "").trim());
    if (arrayKey) {
      try {
        return {
          data: largeJsonArrayTableReader.read(filePath, arrayKey).data,
          filePath,
          success: true,
        };
      } catch (streamError) {
        // A file that is not the `{ ..., <arrayKey>: [objects] }` shape (a fixture, say) is still
        // valid JSON the whole-file parse below accepts, as it always did.
        if (!streamError || streamError.code !== "LARGE_JSON_ARRAY_READ_FAILED") {
          throw streamError;
        }
      }
    }
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) {
      throw new SyntaxError("Unexpected end of JSON input");
    }
    return {
      data: JSON.parse(raw),
      filePath,
      success: true,
    };
  } catch (error) {
    return {
      data: null,
      error,
      filePath: filePath || null,
      success: false,
    };
  }
}

// Authoring and audit commands need a usable generated table, not a silent
// fallback to a historical repository copy or a stateful runtime import.
function requireStaticJsonTable(tableName, options = {}) {
  const result = readStaticJsonTable(tableName, options);
  if (!result.success) {
    throw new Error(`Generated table ${tableName} is unavailable at ${result.filePath}. Run tools\\DatabaseCreator\\CreateDatabase.bat /force with matching inputs.`,
      { cause: result.error });
  }
  return result.data;
}

module.exports = {
  LARGE_JSON_ARRAY_TABLES,
  readStaticJsonTable,
  requireStaticJsonTable,
  staticJsonTablePath,
};
