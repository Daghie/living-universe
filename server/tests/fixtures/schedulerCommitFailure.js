"use strict";
// Loaded only by durableSchedulerCommitRetry.test.js, into the scheduler helper
// process. It makes the next N saves of scheduledJobs fail the way a locked
// disk does: flushTableDurable answers FLUSH_ERROR and the table stays unsaved.
//
// The test writes { fail: N, token } to the control file; a new token arms N
// more failures. This process reports what happened in the status file, so the
// two never write the same file.
const fs = require("node:fs");
const { isMainThread } = require("node:worker_threads");
const controlPath = process.env.EVEJS_TEST_SCHEDULER_COMMIT_CONTROL;
const statusPath = process.env.EVEJS_TEST_SCHEDULER_COMMIT_STATUS;
if (!process.env.NODE_TEST_CONTEXT || !controlPath || !statusPath) {
  throw Error("isolated scheduler commit test required");
}
// The helper's own persistence threads inherit this preload and must not open a store.
if (isMainThread) {
  // The helper sets this on its first line; the store reads it when it loads.
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "scheduler";
  const store = require("../../src/gameStore");
  const flushTableDurable = store.flushTableDurable;
  const status = { failed: 0, savedAfterFailure: 0 };
  let token = null;
  let remaining = 0;
  const report = () => fs.writeFileSync(statusPath, JSON.stringify(status));
  const readControl = () => {
    try { return JSON.parse(fs.readFileSync(controlPath, "utf8")); }
    catch { return null; }
  };
  store.flushTableDurable = async (table, options) => {
    if (table !== "scheduledJobs") return flushTableDurable(table, options);
    const control = readControl();
    if (control && control.token !== token) {
      token = control.token;
      remaining = Number(control.fail) || 0;
    }
    if (remaining > 0) {
      remaining -= 1;
      status.failed += 1;
      report();
      return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true };
    }
    const result = await flushTableDurable(table, options);
    if (status.failed > 0 && result && result.success === true) {
      status.savedAfterFailure += 1;
      report();
    }
    return result;
  };
}
