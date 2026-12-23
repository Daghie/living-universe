"use strict";

const { isDeepStrictEqual } = require("node:util");
const { getSyncWaitMs } = require("../persistenceSyncBudget");

// Each transition is one row. Do not save a population snapshot to advance a
// clone or a gate leg. The records live in their own table (b22 A2) so a fence
// flushes only them, not everyone's npcRuntimeState rows. The legacy rows stay in
// npcRuntimeState for one bundle: copied once on first use, read as a fallback
// while the copy is not durable.
const TABLE = "capsuleerRecoveryState";
const LEGACY_TABLE = "npcRuntimeState";
const MARKER = "/migrationV1";
const MIGRATION_RETRY_MS = 30_000;
const GROUPS = Object.freeze({ pilots: "capsuleerPilotsV1", holds: "capsuleerHoldsV1", groups: "capsuleerGroupsV1", outcomes: "capsuleerOutcomesV1", returns: "capsuleerSafeReturnsV1" });
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));

// `fences` ({ handoffFence, handoffOrSync }, gameStore/durableHandoff) is lent by
// the owner module: secondary mods do not require the store directly. Without it
// the fence stays the synchronous flush.
function createRecoveryStorage(repository, fences = null) {
  const handoffFence = fences?.handoffFence || syncFence, handoffOrSync = fences?.handoffOrSync || syncFence;
  function waitOptions() {
    return process.env.EVEJS_LU_BOUNDED_CHECKPOINT === "0" ? undefined
      : { caller: "lu.capsuleer.storage", syncWaitMs: getSyncWaitMs() };
  }
  function syncFence(repo, table, options) {
    const result = repo.flushTableSync(table, options);
    if (result?.success === true) return { success: true, durable: true };
    return result?.pending === true ? { success: false, pending: true } : { success: false };
  }
  // A timeout leaves the staged row in the repository. While that table is
  // pending, retry its fence instead of dirtying an identical row each pass.
  // Equality only skips a write. It never grants durability.
  let checkStaged = false;
  let ready = false, migrated = false, markerWritten = false, retryAtMs = 0;
  function ensure() {
    if (!ready) {
      const result = repository.ensureTable(TABLE);
      if (result?.success === false) throw Error("CAPSULEER_STORE_UNAVAILABLE");
      ready = true;
    }
    if (!migrated && Date.now() >= retryAtMs) migrate();
  }
  // Copy legacy rows the new table does not have yet, once. Never overwrites a row
  // the new table holds. A failed fence leaves reads on the fallback and retries later.
  function migrate() {
    if (!markerWritten) {
      const marker = repository.read(TABLE, MARKER);
      if (marker?.success === true && marker.data) { migrated = true; return; }
      let copied = 0;
      if (repository.ensureTable(LEGACY_TABLE)?.success !== false) {
        for (const group of Object.values(GROUPS)) {
          const old = repository.read(LEGACY_TABLE, `/${group}`);
          if (old?.success !== true || !old.data || typeof old.data !== "object") continue;
          for (const id of Object.keys(old.data)) {
            if (/[\/\u001f]/.test(id)) continue;
            if (repository.read(TABLE, `/${group}/${id}`)?.success === true) continue;
            if (repository.write(TABLE, `/${group}/${id}`, copy(old.data[id]))?.success !== true) throw Error("CAPSULEER_STORE_UNAVAILABLE");
            copied++;
          }
        }
      }
      if (repository.write(TABLE, MARKER, { from: LEGACY_TABLE, copied, atMs: Date.now() })?.success !== true) throw Error("CAPSULEER_STORE_UNAVAILABLE");
      markerWritten = true;
    }
    // Retry the same marker after a bounded wait. Keep legacy reads until
    // the copied rows and marker have actually been acknowledged.
    if (syncFence(repository, TABLE, waitOptions()).durable === true) migrated = true;
    else retryAtMs = Date.now() + MIGRATION_RETRY_MS;
  }
  function address(collection, id = "") {
    const group = GROUPS[collection];
    if (!group || (id && /[\/\u001f]/.test(id))) throw Error("CAPSULEER_RECORD_ID_INVALID");
    return `/${group}${id ? `/${id}` : ""}`;
  }
  function readFrom(table, collection, id) {
    const result = repository.read(table, address(collection, id));
    return !result || result.success === false ? undefined : result.data;
  }
  function read(collection, id) {
    ensure();
    const found = readFrom(TABLE, collection, id);
    if (id) return copy(found ?? (migrated ? null : readFrom(LEGACY_TABLE, collection, id) ?? null));
    return copy(migrated ? found || {} : { ...(readFrom(LEGACY_TABLE, collection) || {}), ...(found || {}) });
  }
  // options.pending: the caller retries a thrown CAPSULEER_RECORD_FLUSH_FAILED
  // (capsuleerRecovery guarded()), so a busy worker is not waited for on the tick.
  // The error carries `pending: true`; the retry fences the same row again.
  function put(collection, id, row, options = {}) {
    ensure();
    if (row.id !== id) throw Error("CAPSULEER_RECORD_ID_MISMATCH");
    const key = address(collection, id), value = copy(row);
    const staged = checkStaged && options.bounded === true && repository.read(TABLE, key);
    if (!staged?.success || !isDeepStrictEqual(staged.data, value)) {
      const result = repository.write(TABLE, key, value);
      if (result?.success !== true) throw Error("CAPSULEER_RECORD_WRITE_FAILED");
    }
    // A failed flush can leave the cache ahead of disk. Every retry fences the
    // same row before its effects or presence are published.
    // Only the retrying owners opt in. A direct put still owes its caller a
    // synchronous answer even if an earlier migration exhausted the budget.
    const fenced = options.pending === true ? handoffFence(repository, TABLE, waitOptions())
      : handoffOrSync(repository, TABLE, options.bounded === true ? waitOptions() : undefined);
    if (options.bounded === true) checkStaged = fenced.pending === true;
    if (fenced.durable !== true) {
      throw Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), fenced.pending === true ? { pending: true } : {});
    }
    return copy(row);
  }
  // Re-fence rows an earlier put() already wrote (cache ahead of disk) without
  // writing them again: a retry that rewrote them would queue a new batch and
  // wait for its ack in turn, and never finish.
  function fence() {
    ensure();
    const fenced = handoffFence(repository, TABLE, waitOptions());
    if (fenced.durable !== true) {
      throw Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), fenced.pending === true ? { pending: true } : {});
    }
  }
  function* entries(collection) {
    ensure();
    const result = repository.read(TABLE, address(collection));
    // The table can exist before any row in this lazily created collection.
    // Missing groups are empty; other read failures must remain visible.
    if (result?.success === false) {
      if (result.errorMsg !== "ENTRY_NOT_FOUND") throw Error("CAPSULEER_RECORD_READ_FAILED");
    }
    // Iterate the owner's cache without cloning the whole history. Consumers
    // retain only their active indexes; mutations still use detached rows.
    for (const id in result?.data || {}) yield [id, result.data[id]];
    // Until the copy is durable the legacy rows are still the record of truth.
    if (!migrated) {
      const old = readFrom(LEGACY_TABLE, collection) || {};
      for (const id in old) if (!result?.data || !(id in result.data)) yield [id, old[id]];
    }
  }
  // Completed-row pruning (C-P1). Deletes one row and fences the delete like any
  // other row write. Returns true only when the delete is durable; while the
  // legacy copy is not yet durable the legacy rows still back the table, so
  // nothing is removed (a restart would read the legacy row back).
  // options.deferFence: delete from the cache only; the caller then fences the
  // whole batch ONCE with fence() (one handoff per pass, not one per row).
  function remove(collection, id, options = {}) {
    ensure();
    if (!migrated || !id) return false;
    const result = repository.remove(TABLE, address(collection, id));
    if (result?.success !== true && result?.errorMsg !== "ENTRY_NOT_FOUND") throw Error("CAPSULEER_RECORD_WRITE_FAILED");
    // The bounded handoff fence (never a synchronous flush on the tick); a pending fence retries next pass.
    if (options.deferFence !== true) fence();
    return true;
  }
  return { list: collection => read(collection), entries, get: read, put, fence, remove };
}

module.exports = { createRecoveryStorage, GROUPS, TABLE, LEGACY_TABLE };
