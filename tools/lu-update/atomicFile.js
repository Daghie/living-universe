"use strict";
const fs = require("node:fs");

// Windows scanners briefly hold journal/receipt files open. Retry replacement
// without ever unlinking the old durable version first.
function renameWithRetry(from, to, options = {}) {
  const rename = options.rename || fs.renameSync;
  const wait = options.wait || (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  for (let attempt = 0; ; attempt += 1) {
    try { rename(from, to); return; }
    catch (error) {
      if (attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      wait(25 * 2 ** attempt);
    }
  }
}

module.exports = { renameWithRetry };
