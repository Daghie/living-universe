"use strict";

const path = require("path");
const { isDeepStrictEqual } = require("util");
const { createSplitStorage } = require(path.join(__dirname, "splitStorage"));

// Which bargain a store's "incremental" save actually strikes. Read the block in
// writeState for what each costs; a store says which one it is so a call site does
// not have to guess from an identical-looking interface.
const DELTA_MODE = Object.freeze({
  CALLER_MARKED: "caller-marked",
  DIFF_ON_WRITE: "diff-on-write",
});

const MANIFEST = "/_splitStorage";
const META = "/_splitMeta";
const LEGACY = "/_splitLegacy";
const missing = () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" });
const clone = (value) => JSON.parse(JSON.stringify(value));
const record = (value) => value && typeof value === "object" && !Array.isArray(value);

// Existing root tables have readers outside their owning service. Keep their
// keys, and expose their small top-level fields as a virtual split meta row.
// The split engine still owns validation, comparison, removal and manifests.
// Unlike the blob-backed adapters, this migrates in place: an incomplete
// manifest is an error, never permission to fall back to an older save.
function createRootSplitStorage({ database, tableName, collections }) {
  const specs = collections.map((spec) => ({
    ...spec, path: `/${spec.stateKey}`,
  }));
  const keys = new Set(specs.map((spec) => spec.stateKey));
  let activeRoot = null;
  let quarantined = false;

  function readRoot(detach = true) {
    const result = database.read(tableName, "/");
    if (!result || result.success !== true) {
      if (result && ["ENTRY_NOT_FOUND", "TABLE_NOT_FOUND"].includes(result.errorMsg)) return {};
      throw new Error(`${tableName}: ${result && result.errorMsg || "READ_FAILED"}`);
    }
    if (!record(result.data)) throw new Error(`${tableName}: invalid root`);
    return detach ? clone(result.data) : result.data;
  }

  function normalize(root) {
    const state = { ...root };
    delete state._splitStorage;
    for (const spec of specs) {
      let rows = state[spec.stateKey];
      if (Array.isArray(rows) && spec.legacyArray === true) {
        const keyed = {};
        for (const row of rows) {
          const id = storage.validateEntityKey(row && row[spec.idField]);
          if (Object.hasOwn(keyed, id)) throw new Error(`${tableName}: duplicate ${spec.idField} ${id}`);
          keyed[id] = row;
        }
        rows = keyed;
      }
      if (rows === undefined) rows = {};
      if (!record(rows)) throw new Error(`${tableName}: invalid ${spec.stateKey}`);
      state[spec.stateKey] = rows;
    }
    return state;
  }

  function metaOf(state) {
    return Object.fromEntries(Object.entries(state).filter(([key]) =>
      !keys.has(key) && key !== "_splitStorage"));
  }

  const port = {
    read(table, rowPath) {
      if (rowPath === LEGACY || rowPath.startsWith(`${LEGACY}/`)) return missing();
      if (rowPath === META) return { success: true, data: metaOf(activeRoot || readRoot()) };
      return database.read(table, rowPath);
    },
    write(table, rowPath, value, options) {
      if (rowPath !== META) return database.write(table, rowPath, value, options);
      const previous = metaOf(activeRoot);
      for (const key of new Set([...Object.keys(previous), ...Object.keys(value)])) {
        storage.validateEntityKey(key);
        if (isDeepStrictEqual(previous[key], value[key])) continue;
        const result = Object.hasOwn(value, key)
          ? database.write(table, `/${key}`, value[key], options)
          : database.remove(table, `/${key}`);
        if (!result || !result.success) return result;
        if (Object.hasOwn(value, key)) activeRoot[key] = clone(value[key]);
        else delete activeRoot[key];
      }
      return { success: true };
    },
    remove: (table, rowPath) => database.remove(table, rowPath),
  };
  const storage = createSplitStorage({
    database: port, tableName, label: tableName,
    errorNamespace: "ROOT_SPLIT_STORAGE", batchTokenPrefix: tableName,
    storageSchemaVersion: 1, rowKeySeparator: "\u001f",
    paths: { manifest: MANIFEST, meta: META }, collectionSpecs: specs,
    normalizeState: normalize, buildDefaultState: () => normalize({}), buildMeta: metaOf,
    deltaFastPath: true, stageManifestOnEveryWrite: true,
    requireCollectionObject: true, rowWriteOptions: { force: true },
  });

  function readState() {
    const root = readRoot();
    if (root._splitStorage && root._splitStorage.status !== "complete") {
      throw new Error(`${tableName}: incomplete split save; restore a backup`);
    }
    return normalize(root);
  }

  function writeState(input) {
    try {
      const next = normalize(input);
      // Validate the entire supplied snapshot before the first mutation,
      // including the legacy array conversion and top-level metadata keys.
      for (const spec of specs) {
        const validation = storage.validateCollection(next[spec.stateKey], spec);
        if (!validation.valid) throw validation.error || new Error(validation.reason);
      }
      for (const key of Object.keys(metaOf(next))) storage.validateEntityKey(key);
      activeRoot = readRoot(false);
      const previous = normalize(activeRoot);
      // DIFF_ON_WRITE, and the distinction matters to anyone reading a call site.
      // "Incremental persistence" names two different bargains in this tree:
      //
      //   CALLER_MARKED  the caller names the entity it touched, so the save is
      //                  O(changed) in CPU *and* disk. livingEconomyRuntime does
      //                  this via markEconomyDirty.
      //   DIFF_ON_WRITE  the caller hands over a whole snapshot and this derives
      //                  the delta by comparing it against the stored root, so
      //                  the save is O(changed) on disk but O(snapshot) in CPU.
      //
      // Both go through writeState and both write few rows, so the win looks the
      // same from the outside and is not. Converting a table to CALLER_MARKED
      // means its callers naming IDs; until then this is what it gets.
      const options = {};
      for (const spec of storage.COLLECTION_SPECS) {
        const before = previous[spec.stateKey];
        const after = next[spec.stateKey];
        options[spec.dirtyOption] = Object.keys(after).filter((id) => !isDeepStrictEqual(before[id], after[id]));
        options[spec.removedOption] = Object.keys(before).filter((id) => !Object.hasOwn(after, id));
      }
      // SQLite cannot address individual array elements as grouped rows.
      // Re-key once, then every subsequent save uses entity paths.
      for (const spec of specs) {
        if (!Array.isArray(activeRoot[spec.stateKey])) continue;
        const result = database.write(tableName, spec.path, previous[spec.stateKey], { force: true });
        if (!result || !result.success) return result;
      }
      const result = storage.writeState(next, options, LEGACY);
      if (!result.success && typeof database.suspendTableFlush === "function") {
        database.suspendTableFlush(tableName, "ROOT_SPLIT_SAVE_FAILED");
        quarantined = true;
      } else if (result.success && quarantined && typeof database.resumeTableFlush === "function") {
        database.resumeTableFlush(tableName);
        quarantined = false;
      }
      return result;
    } catch (error) {
      return { success: false, errorMsg: error.code || "ROOT_SPLIT_STORAGE_INVALID", error };
    } finally {
      activeRoot = null;
    }
  }

  // gameStore's revision also sees direct maintenance writes and distinguishes
  // two saves within one millisecond. Small injected stores can use the marker.
  function getRevision() {
    if (typeof database.getTableMutationRevision === "function") {
      return database.getTableMutationRevision(tableName);
    }
    const manifest = database.read(tableName, MANIFEST);
    const meta = database.read(tableName, "/_meta");
    return JSON.stringify([
      manifest && manifest.success ? manifest.data : null,
      meta && meta.success ? meta.data : null,
    ]);
  }

  return { readState, writeState, getRevision, deltaMode: DELTA_MODE.DIFF_ON_WRITE,
    getPersistenceStatus: storage.getPersistenceStatus };
}

module.exports = { createRootSplitStorage, DELTA_MODE };
