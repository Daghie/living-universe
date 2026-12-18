"use strict";

// A split-writer collection kept as ordinary top-level documents of the table, "<prefix><id>",
// instead of a sqliteStore ROW_GROUPS group. The rows share the table's transaction like any
// other, and neither the stock ROW_GROUPS list nor the Monitor's mirrored copy of it changes.
// The split writer sees a virtual collection at `collectionPath`: reading the path answers every
// row, reading or writing `<collectionPath>/<id>` touches one document.
function createPrefixedDocumentRows(database, tableName, collectionPath, rowPrefix) {
  let indexedRoot = null, rows = null;
  function collection() {
    const result = database.read(tableName, "/");
    if (!result?.success) return result;
    if (indexedRoot !== result.data) {
      indexedRoot = result.data;
      rows = {};
      // Once on load or whole-table replacement. Owned writes below maintain
      // the index; entity reads never enumerate the table.
      for (const key of Object.keys(indexedRoot || {})) {
        if (key.startsWith(rowPrefix)) rows[key.slice(rowPrefix.length)] = indexedRoot[key];
      }
    }
    return { success: true, data: rows };
  }
  const entityID = rowPath => rowPath.startsWith(collectionPath + "/")
    ? rowPath.slice(collectionPath.length + 1) : null;
  return {
    ...database,
    read(table, rowPath) {
      if (table === tableName && rowPath === collectionPath) return collection();
      const id = table === tableName && typeof rowPath === "string" && entityID(rowPath);
      return database.read(table, id ? "/" + rowPrefix + id : rowPath);
    },
    write(table, rowPath, value, options) {
      const id = table === tableName && typeof rowPath === "string" && entityID(rowPath);
      const result = database.write(table, id ? "/" + rowPrefix + id : rowPath, value, options);
      if (id && result?.success && rows) rows[id] = value;
      return result;
    },
    remove(table, rowPath) {
      if (table === tableName && rowPath === collectionPath) {
        const current = collection();
        if (!current?.success) return current;
        for (const id of Object.keys(current.data)) {
          const result = database.remove(table, "/" + rowPrefix + id);
          if (!result?.success) return result;
          delete rows[id];
        }
        return { success: true };
      }
      const id = table === tableName && typeof rowPath === "string" && entityID(rowPath);
      const result = database.remove(table, id ? "/" + rowPrefix + id : rowPath);
      if (id && result?.success && rows) delete rows[id];
      return result;
    },
  };
}

module.exports = { createPrefixedDocumentRows };
