// Preload shim for running Living Universe's verify scripts on Windows.
//
// Several scripts run their whole verification inside a unique fs.mkdtempSync() directory and
// tear it down in a `finally` with fs.rmSync(root, {recursive:true, force:true}). On Windows that
// throws EPERM: even after gameStore._closeSqliteForTests(), a handle on the SQLite file (or its
// -wal / -shm siblings) can outlive the close, and Windows refuses to unlink an open file where
// POSIX allows it. `force: true` does not help - it suppresses ENOENT, not EPERM.
//
// The damage is not the leaked temp directory, it is that **a throw from `finally` replaces the
// exception from `try`**. So a real assertion failure inside the verification is silently
// rewritten into an unrelated EPERM stack, and a clean pass is reported as a failure. Either way
// the script's actual result is destroyed.
//
// This makes rmSync tolerant of exactly that case and nothing else. The directory is unique per
// run and lives under the OS temp dir, so leaving it is harmless.
//
//   node --require <this file> scripts/verifyXEveCore.js
'use strict';

if (process.platform === 'win32') {
  const fs = require('fs');
  const realRmSync = fs.rmSync;
  let leaked = 0;
  fs.rmSync = function rmSync(target, options) {
    try {
      return realRmSync.call(fs, target, options);
    } catch (error) {
      if (error && error.code === 'EPERM') {
        leaked += 1;
        return undefined;
      }
      throw error;
    }
  };
  process.on('exit', () => {
    if (leaked) {
      process.stderr.write('[xeve-port] left ' + leaked +
        ' temp dir(s) behind: Windows EPERM on rmSync (see win-temp-cleanup-shim.js)\n');
    }
  });
}
