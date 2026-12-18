"use strict";

const { constants } = require("node:sqlite");

// Steps are reviewed synchronous code, not a JS sandbox. SQLite authorization
// nevertheless prevents an accidental COMMIT/ROLLBACK or attached-file write
// from escaping the transaction whose preservation proof and receipt we own.
function runStep(db, callback) {
  if (typeof db.setAuthorizer !== "function") throw Object.assign(new Error("This Node SQLite runtime cannot protect migration transaction boundaries. Use LU's supported Node runtime."), { code: "LU_SQLITE_AUTHORIZER_REQUIRED" });
  db.setAuthorizer((action, name, value) => {
    if ([constants.SQLITE_TRANSACTION, constants.SQLITE_ATTACH, constants.SQLITE_DETACH].includes(action) ||
        action === constants.SQLITE_PRAGMA && value !== null &&
          !["table_info", "table_xinfo", "foreign_key_list", "index_list", "index_info", "index_xinfo", "quick_check", "integrity_check"].includes(String(name).toLowerCase())) return constants.SQLITE_DENY;
    return constants.SQLITE_OK;
  });
  try {
    const result = callback();
    if (result && typeof result.then === "function") throw Object.assign(new Error("Migration steps must finish synchronously inside their supplied transaction."), { code: "LU_ASYNC_MIGRATION" });
    return result;
  } finally { db.setAuthorizer(null); }
}

module.exports = { runStep };
