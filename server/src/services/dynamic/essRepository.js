"use strict";

// ESS owns banks and settlement intents; wallet and item receipts stay with
// their respective authorities. Always read detached state across an await.
const { createTableRepository } = require("../../gameStore/tableRepository");
const repository = createTableRepository("service:dynamic");
const TABLE_NAME = "dynamicResourceRuntime";
function check(result) {
  if (!result?.success) throw new Error(result?.errorMsg || "ESS_STORE_FAILED");
  return result.data;
}
function read() {
  repository.ensureTable(TABLE_NAME);
  return { version: 1, systems: {}, funding: {}, settlements: {}, unlocks: {}, losses: {}, ...structuredClone(check(repository.read(TABLE_NAME, "/")) || {}) };
}
// Reads one subtree and clones only that subtree, not the whole root with its
// funding rows. Each segment is coerced with String(), so an undefined id reads
// the key "undefined" and misses, as indexing the cloned root does. An empty
// segment or one holding a slash would collapse to the parent collection in the
// store's path parser, so it answers undefined instead. So does a segment that
// only exists as an inherited key ("constructor", "__proto__"), which the store
// would resolve to a function or Object.prototype. A missing leaf is undefined;
// a missing top-level collection is {}. With no segments it clones the whole
// root, so a caller wanting one subtree must pass segments.
function readPath(...segments) {
  repository.ensureTable(TABLE_NAME);
  const keys = segments.map(String);
  if (keys.some((key) => key === "" || key.includes("/") || key in Object.prototype)) return undefined;
  const result = repository.read(TABLE_NAME, `/${keys.join("/")}`);
  if (!result?.success && result?.errorMsg === "ENTRY_NOT_FOUND") {
    return keys.length === 1 ? {} : undefined;
  }
  const found = check(result);
  return found === undefined || typeof found === "function" ? undefined : structuredClone(found);
}
// LU: options = its bounded save wait; see _secondary/essSaveFence.js.
function write(next, options = {}) {
  const previous = read();
  check(repository.write(TABLE_NAME, "/", next));
  return require("../../_secondary/essSaveFence")
    .saveOrRestore({ repository, table: TABLE_NAME, check, previous, options });
}
function mutate(callback, options = {}) {
  const next = read();
  const result = callback(next);
  write(next, options);
  return result;
}
module.exports = { TABLE_NAME, read, readPath, write, mutate, check };
