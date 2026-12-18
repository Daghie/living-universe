"use strict";

// LU seam (port 261126.2): runtime store for a legacyArray collection (structures) when SQLite serves the
// table through the typed shared schema (v35). Stock structureSchema.js stores `structures` as ONE array root
// ({_meta, structures: [...]}); LU's rootSplitStorage re-keys the array to {id: record} and writes one row per
// entity, a shape the typed view refuses ("Invalid structure_collection field or shape"). Here the caller still
// sees the keyed object, and the store reads/writes the stock whole-root array (what stock structureState.js
// does). Structures are few (tens), so the whole-root write is not a hot path.

const { DELTA_MODE } = require("./rootSplitStorage");

const record = (value) => value && typeof value === "object" && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));

function createTypedArrayRootStore({ database, tableName, collections }) {
  if (!collections.length || !collections.every((spec) => spec.legacyArray === true)) {
    throw new Error(`${tableName}: typed array store needs legacyArray collections only`);
  }

  function keyed(spec, rows) {
    if (rows === undefined) return {};
    if (!Array.isArray(rows)) {
      if (!record(rows)) throw new Error(`${tableName}: invalid ${spec.stateKey}`);
      return rows;
    }
    const out = {};
    for (const row of rows) {
      const id = String(row && row[spec.idField] == null ? "" : row[spec.idField]);
      if (!id || Object.hasOwn(out, id)) throw new Error(`${tableName}: missing or duplicate ${spec.idField} ${id}`);
      out[id] = row;
    }
    return out;
  }

  function readState() {
    const result = database.read(tableName, "/");
    let root = {};
    if (!result || result.success !== true) {
      if (!result || !["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result.errorMsg)) {
        throw new Error(`${tableName}: ${(result && result.errorMsg) || "READ_FAILED"}`);
      }
    } else if (!record(result.data)) {
      throw new Error(`${tableName}: invalid root`);
    } else {
      root = clone(result.data);
    }
    // Same refusal as rootSplitStorage.readState: an incomplete manifest is never read as a world.
    if (root._splitStorage && root._splitStorage.status !== "complete") {
      throw new Error(`${tableName}: incomplete split save; restore a backup`);
    }
    const state = { ...root };
    for (const spec of collections) state[spec.stateKey] = keyed(spec, state[spec.stateKey]);
    return state;
  }

  function writeState(input) {
    try {
      const state = { ...clone(input) };
      for (const spec of collections) state[spec.stateKey] = Object.values(keyed(spec, state[spec.stateKey]));
      return database.write(tableName, "/", state, { force: true });
    } catch (error) {
      return { success: false, errorMsg: error.code || "TYPED_ARRAY_STORE_INVALID", error };
    }
  }

  function getRevision() {
    return typeof database.getTableMutationRevision === "function"
      ? database.getTableMutationRevision(tableName)
      : JSON.stringify(readState());
  }

  return { readState, writeState, getRevision, deltaMode: DELTA_MODE.DIFF_ON_WRITE, getPersistenceStatus: () => ({ typed: true }) };
}

module.exports = { createTypedArrayRootStore };
