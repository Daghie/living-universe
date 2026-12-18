"use strict";

// One crash-injecting commit, for the manufacturer pipeline stages that each grew their own.
//
// The pipeline's save-commit-rollback has exactly two failure modes worth testing and they are
// not the same thing:
//
//   refuse  the commit returns false. Nothing was written, and the stage must put the row back
//           exactly as it was.
//   crash   the commit writes and then throws. The checkpoint IS durable; the process is not.
//           Restart from `durable` afterwards and the stage has to pick up from there without
//           repeating the external effect it had already receipted.
//
// Four fixtures wrote this out by hand, with four spellings of the fault and four error strings,
// which is why a fifth stage copied the nearest one rather than reusing any of them.

const CRASH_AFTER_COMMIT = "CRASH_AFTER_COMMIT";

function createCrashingCommit(options = {}) {
  // What "durable" means differs by stage: most persist the row they are handed, the collection
  // runtime persists the whole economy state around it.
  const snapshot = options.snapshot || ((row) => row);
  let writes = 0;
  let fault = null;
  let durable = options.initial === undefined ? null : structuredClone(options.initial);

  function commit(row) {
    writes += 1;
    const hit = fault && writes === fault.at;
    if (hit && fault.mode === "refuse") { fault = null; return false; }
    durable = structuredClone(snapshot(row));
    if (hit) { fault = null; throw new Error(CRASH_AFTER_COMMIT); }
    return true;
  }

  return {
    commit,
    CRASH_AFTER_COMMIT,
    get writes() { return writes; },
    get durable() { return durable; },
    set durable(value) { durable = value; },
    // `mode` is "refuse" or "crash"; a falsy `at` clears any armed fault.
    fail(at, mode = "crash") { fault = at ? { at, mode } : null; },
  };
}

module.exports = { createCrashingCommit, CRASH_AFTER_COMMIT };
