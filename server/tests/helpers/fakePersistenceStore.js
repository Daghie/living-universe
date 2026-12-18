"use strict";

// The database the split-storage engines actually ask for, faked in memory.
//
// It implements the whole of the gameStore surface those engines touch, not the
// three easy methods: `read`/`write`/`remove` address rows by slash path, and
// `getTableMutationRevision`, `suspendTableFlush` and `resumeTableFlush` are the
// three that `rootSplitStorage` reaches for behind `typeof` guards. Faking only
// the easy three is how the quarantine path came to run in no test at all -- the
// guard saw a missing method, took the other branch, and the suite stayed green
// while the branch that protects a played world's rows was never entered.
//
// `failPath` injects a write/remove failure at one row path, which is what drives
// a save into quarantine.

const clone = (value) => JSON.parse(JSON.stringify(value));

function createFakePersistenceStore(seed = {}) {
  const tables = clone(seed);
  const writes = [];
  const reads = [];
  const removals = [];
  const flushControl = [];
  const revisions = new Map();
  const suspended = new Set();

  function bumpRevision(table) {
    revisions.set(table, (revisions.get(table) || 0) + 1);
  }

  const store = {
    writes, reads, removals, flushControl, failPath: null,
    dump: () => clone(tables),
    isFlushSuspended: (table) => suspended.has(table),
    read(table, rowPath) {
      reads.push({ table, path: rowPath });
      if (!Object.hasOwn(tables, table)) return { success: false, errorMsg: "TABLE_NOT_FOUND" };
      let value = tables[table];
      for (const key of rowPath.split("/").filter(Boolean)) {
        value = value && Object.hasOwn(value, key) ? value[key] : undefined;
      }
      return value === undefined
        ? { success: false, errorMsg: "ENTRY_NOT_FOUND" }
        : { success: true, data: clone(value) };
    },
    write(table, rowPath, value, options) {
      if (store.failPath === rowPath) return { success: false, errorMsg: "INJECTED_FAILURE" };
      writes.push({ table, path: rowPath, options: options || null,
        bytes: Buffer.byteLength(JSON.stringify(value)) });
      const parts = rowPath.split("/").filter(Boolean);
      if (!parts.length) tables[table] = clone(value);
      else {
        let cursor = tables[table] ||= {};
        for (const key of parts.slice(0, -1)) cursor = cursor[key] ||= {};
        cursor[parts.at(-1)] = clone(value);
      }
      bumpRevision(table);
      return { success: true };
    },
    remove(table, rowPath) {
      if (store.failPath === rowPath) return { success: false, errorMsg: "INJECTED_FAILURE" };
      removals.push({ table, path: rowPath });
      const parts = rowPath.split("/").filter(Boolean);
      let cursor = tables[table];
      for (const key of parts.slice(0, -1)) cursor = cursor && cursor[key];
      if (!cursor || !Object.hasOwn(cursor, parts.at(-1))) return { success: false, errorMsg: "ENTRY_NOT_FOUND" };
      delete cursor[parts.at(-1)];
      bumpRevision(table);
      return { success: true };
    },
    // The real store distinguishes two saves inside one millisecond with a
    // counter, which is why readers prefer it to hashing the manifest.
    getTableMutationRevision: (table) => revisions.get(table) || 0,
    suspendTableFlush(table, reason) {
      suspended.add(table);
      flushControl.push({ action: "suspend", table, reason });
      return { success: true };
    },
    resumeTableFlush(table) {
      suspended.delete(table);
      flushControl.push({ action: "resume", table });
      return { success: true };
    },
  };
  return store;
}

module.exports = { createFakePersistenceStore };
