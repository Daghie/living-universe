"use strict";
// Test-only injected COMMIT latency on the real persistence worker connection.
// Pause after its transaction body, while SQLite still holds the writer lock.
const { isMainThread, workerData } = require("node:worker_threads");
if (!isMainThread && workerData?.sharedBuffer && workerData?.dbPath && process.env.SAVEFIX_COMMIT_ARM) {
  const fs = require("node:fs");
  const Database = require("better-sqlite3");
  const original = Database.prototype.transaction;
  let sequence = 0;
  // Port 261126.2: stock's row set-aside runs each apply in a NESTED better-sqlite3 transaction (a savepoint).
  // Only the OUTERMOST transaction commits, so only it may hold "the COMMIT"; counting nested ones made the second
  // armed hold fire inside the first batch's own apply (the kill then landed before the next batch was journaled).
  let depth = 0;
  Database.prototype.transaction = function (callback) {
    return original.call(this, function (...args) {
      depth += 1;
      let value;
      try { value = callback.apply(this, args); } finally { depth -= 1; }
      const arm = process.env.SAVEFIX_COMMIT_ARM;
      const remaining = depth === 0 && fs.existsSync(arm) ? Number(fs.readFileSync(arm, "utf8")) : 0;
      if (remaining > 0) {
        fs.writeFileSync(arm, String(remaining - 1));
        fs.writeFileSync(process.env.SAVEFIX_COMMIT_SIGNAL + "." + (++sequence), "holding");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.SAVEFIX_COMMIT_MS || 500));
      }
      return value;
    });
  };
}
