"use strict";

/**
 * The durable single-document root: one declaration instead of twenty copies.
 *
 * A dozen settlement and checkpoint tables are single documents written at "/",
 * and every one of them had grown its own `readRoot()`/`writeRoot()` pair with
 * the same body, the same unread `ROOT_VERSION`, and — the tell that the bug was
 * rediscovered rather than shared — the same warning comment:
 *
 *   Detached: gameStore.read returns the LIVE CACHE OBJECT, and write's change
 *   detection compares the incoming value against that same object. Mutating it
 *   in place makes every write look unchanged, so the table stays correct in
 *   memory and never reaches disk — a settled operation comes back from the dead
 *   on the next restart.
 *
 * That is a gameStore API hazard, and this module is where it is answered. A
 * caller declares its table, its version and which top-level keys are
 * collections; `readRoot` hands back a detached copy and `writeRoot` publishes
 * it durably (write, then `flushTableSync`, because a settlement that is only in
 * the cache is not a settlement). Nothing here decides policy: the shape and the
 * result contract are exactly what the twelve hand-written copies produced, so a
 * conversion is a deletion rather than a behaviour change.
 *
 * The backend is injectable (`options.store`) and lazily required otherwise, so
 * a test drives a whole settlement ledger without opening a database — which is
 * what none of the copies allowed.
 */

function cloneValue(value) {
  if (value === undefined || value === null) {
    return value;
  }
  // The store persists JSON, so a BigInt (marshal filetimes in notification
  // snapshots) can only survive as its decimal string.
  return JSON.parse(JSON.stringify(
    value,
    (_key, candidate) =>
      typeof candidate === "bigint" ? candidate.toString() : candidate,
  ));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

/** Accepts "byCharacter" or { key, normalize } and returns the object form. */
function normalizeCollectionSpec(spec) {
  if (typeof spec === "string") {
    return { key: spec, normalize: null };
  }
  if (spec && typeof spec === "object" && typeof spec.key === "string") {
    return {
      key: spec.key,
      normalize: typeof spec.normalize === "function" ? spec.normalize : null,
    };
  }
  throw new Error(
    "createDurableRootStore: each collection must be a key string or { key, normalize }",
  );
}

/**
 * Create the read/write pair for one single-document table. Options:
 *   - table (required): the gameStore table name.
 *   - version: written as `version` on every root (default 1). Persisted for a
 *     future migration to read; nothing reads it today, which is why it belongs
 *     in one declaration rather than twenty.
 *   - collections: top-level keys holding a `{ id: record }` map. Each is
 *     detached on read and defaults to `{}`. A `{ key, normalize }` entry runs
 *     `normalize` ON READ ONLY — migration of a stored shape is a read concern,
 *     and running it on write would let a normalizer quietly rewrite a record a
 *     caller had just built.
 *   - counters: `{ name: fallback }` scalars coerced with `toPositiveInt` on
 *     both read and write (the `nextOperationID` allocators).
 *   - preserveUnknown: keep top-level keys the declaration does not name. Off by
 *     default — the shape is the schema — and on only for a table that already
 *     round-tripped unknown keys before conversion.
 *   - store: a gameStore-shaped backend (also satisfied by a tableRepository).
 *     Lazily required otherwise, so declaring a store opens no database.
 */
function createDurableRootStore(options = {}) {
  const table = String(options.table || "").trim();
  if (!table) {
    throw new Error("createDurableRootStore requires a non-empty table name");
  }
  const version = options.version === undefined ? 1 : options.version;
  const collections = (Array.isArray(options.collections) ? options.collections : [])
    .map(normalizeCollectionSpec);
  const counters = Object.entries(
    options.counters && typeof options.counters === "object" ? options.counters : {},
  );
  const preserveUnknown = options.preserveUnknown === true;

  let backend = options.store || null;
  function store() {
    if (!backend) {
      backend = require("./index");
    }
    return backend;
  }

  function shapeRoot(source, { normalize } = {}) {
    const root = source && typeof source === "object" ? source : {};
    const shaped = preserveUnknown ? { ...cloneValue(root) } : {};
    shaped.version = version;
    for (const [key, fallback] of counters) {
      shaped[key] = toPositiveInt(root[key], fallback);
    }
    for (const collection of collections) {
      const stored = root[collection.key];
      const detached = stored && typeof stored === "object" ? cloneValue(stored) : {};
      shaped[collection.key] = normalize && collection.normalize
        ? collection.normalize(detached)
        : detached;
    }
    return shaped;
  }

  /** The stored root, detached from the gameStore cache. Never throws. */
  function readRoot() {
    store().ensureTable(table);
    const result = store().read(table, "/");
    const stored = result && result.success && result.data && typeof result.data === "object"
      ? result.data
      : {};
    return shapeRoot(stored, { normalize: true });
  }

  /**
   * Publish a root durably. Returns the gameStore write result on success, and
   * the failing result on either half — a flush failure is reported rather than
   * swallowed, because a write that reached the cache and not the disk is the
   * exact failure this table exists to avoid.
   */
  function writeRoot(root) {
    store().ensureTable(table);
    const result = store().write(table, "/", shapeRoot(root));
    if (!result || result.success !== true) {
      return result || { success: false, errorMsg: "WRITE_ERROR" };
    }
    const flushResult = store().flushTableSync(table);
    return flushResult && flushResult.success
      ? result
      : flushResult || { success: false, errorMsg: "FLUSH_ERROR" };
  }

  /** The empty root this table starts from — the old per-file `emptyRoot()`. */
  function emptyRoot() {
    return shapeRoot({});
  }

  return { table, version, readRoot, writeRoot, emptyRoot };
}

module.exports = {
  cloneValue,
  createDurableRootStore,
  toPositiveInt,
};
