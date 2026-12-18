"use strict";

// A repo with LU gameStore's write rules (server/src/gameStore read/write):
// read() hands out the cached object itself, not a copy; a write of a value
// deep-equal to the cached one, and not that same object, changes nothing
// and marks nothing dirty (isSameValue); a write of the cached object itself
// (edited in place) does. `dirty` lists the paths a write marked, as the
// store would flush them; `disk` is what those writes put there (a copy).

const { isDeepStrictEqual } = require("node:util");

function gameStoreRepo() {
  const cache = new Map(); // `${table}${path}` -> value
  const disk = new Map();
  const dirty = [];
  const keyOf = (table, path) => `${table}${path}`;
  return {
    cache,
    disk,
    dirty,
    seed(table, path, value) {
      cache.set(keyOf(table, path), value);
      disk.set(keyOf(table, path), JSON.parse(JSON.stringify(value)));
    },
    read(table, path) {
      const key = keyOf(table, path);
      return cache.has(key) ? { success: true, errorMsg: null, data: cache.get(key) } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, path, value) {
      const key = keyOf(table, path);
      const sameReference = value !== null && typeof value === "object" && cache.get(key) === value;
      if (!sameReference && cache.has(key) && isDeepStrictEqual(cache.get(key), value)) return { success: true, errorMsg: null };
      cache.set(key, value);
      dirty.push(path);
      disk.set(key, JSON.parse(JSON.stringify(value)));
      return { success: true, errorMsg: null };
    },
    remove(table, path) {
      const key = keyOf(table, path);
      cache.delete(key);
      disk.delete(key);
      dirty.push(`remove ${path}`);
      return { success: true, errorMsg: null };
    },
  };
}

module.exports = { gameStoreRepo };
