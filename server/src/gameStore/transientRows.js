"use strict";

// Transient paths and dirty rows have the same stored-row boundary. Retain only
// exclusions below that boundary; whole rows/ancestors use the owner's Set.
// This derived index follows marker mutation, including prefix removal/reset.
function createTransientRowIndex(store) {
  const tables = new Map();
  function address(table, path) {
    const segments = String(path).split("/").filter(Boolean);
    const grouped = (store.rowGroupsFor(table) || []).includes(segments[0]);
    const depth = grouped ? 2 : 1;
    if (segments.length < depth) return { key: null, segments };
    return { key: segments.slice(0, depth).join(store.ROW_KEY_SEP), segments,
      relative: segments.length > depth ? "/" + segments.slice(depth).join("/") : "" };
  }
  function add(table, path) {
    const row = address(table, path);
    if (!row.relative) return;
    let rows = tables.get(table); if (!rows) tables.set(table, rows = new Map());
    let paths = rows.get(row.key); if (!paths) rows.set(row.key, paths = new Set());
    paths.add(row.relative);
  }
  function remove(table, path) {
    const row = address(table, path), rows = tables.get(table), paths = rows?.get(row.key);
    paths?.delete(row.relative);
    if (!paths?.size) rows?.delete(row.key);
    if (!rows?.size) tables.delete(table);
  }
  function value(table, source, key, markers) {
    const segments = String(key).split(store.ROW_KEY_SEP);
    if (markers?.has("/") || segments.some((_, i) => markers?.has("/" + segments.slice(0, i + 1).join("/"))))
      return undefined;
    const original = store.rowValueForKey(table, source, key);
    const paths = tables.get(table)?.get(key);
    if (!paths?.size || original == null || typeof original !== "object") return original;
    const result = JSON.parse(JSON.stringify(original));
    for (const path of paths) {
      const parts = path.split("/").filter(Boolean);
      let parent = result;
      for (let i = 0; i < parts.length - 1 && parent != null; i++) parent = parent[parts[i]];
      if (parent != null && typeof parent === "object") delete parent[parts.at(-1)];
    }
    return result;
  }
  return { address, add, remove, value, clear: table => tables.delete(table) };
}

module.exports = { createTransientRowIndex };
