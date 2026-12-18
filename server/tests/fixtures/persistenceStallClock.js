"use strict";
// Loaded only by the isolated helper-process regression. All workers inherit
// this preload, so the authority and its keeper observe the same stalled clock.
const fs = require("node:fs");
const clockPath = process.env.EVEJS_TEST_PERSISTENCE_STALL_CLOCK;
if (!process.env.NODE_TEST_CONTEXT || !clockPath) throw Error("isolated test clock required");
// A Windows read can collide with the test's rename; keep the last good reading
// rather than throwing out of Date.now() in a production code path.
let lastClock = null;
const clock = () => {
  try { lastClock = JSON.parse(fs.readFileSync(clockPath, "utf8")); }
  catch (error) { if (!lastClock || !["EPERM", "EBUSY", "EACCES", "ENOENT"].includes(error.code)) throw error; }
  return lastClock;
};
const now = Date.now.bind(Date);
Date.now = () => now() + clock().offset;
const store = require("../../src/gameStore/sqliteStore");
for (const method of ["renewPersistenceOwner", "reclaimPersistenceOwnerIfUnclaimed"]) {
  const original = store[method];
  store[method] = (...args) => {
    if (clock().busy) throw Object.assign(Error("database is locked (injected stall)"), { code: "SQLITE_BUSY" });
    return original(...args);
  };
}
