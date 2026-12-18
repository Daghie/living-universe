"use strict";
// Loaded only by b31SchedulerOwnerUnreachable628.test.js, into the scheduler
// helper process. It makes scheduledJobs writes and saves refuse the way the
// store does while the owner lease is expired and the reclaim meets a busy
// database (#628): the call THROWS PERSISTENCE_OWNER_UNREACHABLE (retryable,
// cause SQLITE_BUSY) instead of answering FLUSH_ERROR.
//
// Control file (a new token re-arms):
//   { token, skipWrites, failWrites }  let skipWrites writes through, refuse the next failWrites
//   { token, failFlushes }             refuse the next failFlushes saves
//   { token, failUntilMs }             refuse every write and save until that wall-clock time
// Status file: { failedWrites, failedFlushes, writes, warns } (warns: the helper's WARN lines)
const fs = require("node:fs");
const { isMainThread } = require("node:worker_threads");
const controlPath = process.env.EVEJS_TEST_SCHEDULER_UNREACHABLE_CONTROL;
const statusPath = process.env.EVEJS_TEST_SCHEDULER_UNREACHABLE_STATUS;
if (!process.env.NODE_TEST_CONTEXT || !controlPath || !statusPath) {
  throw Error("isolated scheduler unreachable test required");
}
if (isMainThread) {
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "scheduler";
  const store = require("../../src/gameStore");
  const { write } = store;
  const flushTableDurable = store.flushTableDurable;
  const status = { failedWrites: 0, failedFlushes: 0, writes: 0, warns: [] };
  let token = null, skipWrites = 0, failWrites = 0, failFlushes = 0, failUntilMs = 0;
  const report = () => fs.writeFileSync(statusPath, JSON.stringify(status));
  const logger = require("../../src/utils/logger");
  const warn = logger.warn;
  logger.warn = (line, ...rest) => {
    if (String(line).includes("[DurableScheduler]")) { status.warns.push(String(line)); report(); }
    return warn.call(logger, line, ...rest);
  };
  const refresh = () => {
    let control = null;
    try { control = JSON.parse(fs.readFileSync(controlPath, "utf8")); } catch { return; }
    if (!control || control.token === token) return;
    token = control.token;
    skipWrites = Number(control.skipWrites) || 0;
    failWrites = Number(control.failWrites) || 0;
    failFlushes = Number(control.failFlushes) || 0;
    failUntilMs = Number(control.failUntilMs) || 0;
  };
  const refusal = () => {
    const cause = Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" });
    return Object.assign(
      Error("persistence owner scheduler lease expired; owner row unreachable (database is locked)"),
      { code: "PERSISTENCE_OWNER_UNREACHABLE", retryable: true, busy: true, cause },
    );
  };
  store.write = (table, ...rest) => {
    if (table !== "scheduledJobs") return write(table, ...rest);
    refresh();
    status.writes += 1;
    if (Date.now() < failUntilMs) { status.failedWrites += 1; report(); throw refusal(); }
    if (skipWrites > 0) { skipWrites -= 1; report(); return write(table, ...rest); }
    if (failWrites > 0) { failWrites -= 1; status.failedWrites += 1; report(); throw refusal(); }
    report();
    return write(table, ...rest);
  };
  store.flushTableDurable = async (table, options) => {
    if (table !== "scheduledJobs") return flushTableDurable(table, options);
    refresh();
    if (Date.now() < failUntilMs) { status.failedFlushes += 1; report(); throw refusal(); }
    if (failFlushes > 0) { failFlushes -= 1; status.failedFlushes += 1; report(); throw refusal(); }
    return flushTableDurable(table, options);
  };
}
