"use strict";

// Mistake guard for trusted verification code. Node 24's permission model disables
// fsync even on allowed files, which makes the persistence verifiers unusable.
// Check write paths here instead, and check native SQLite constructors separately.
const fs = require("node:fs");
const { fileURLToPath } = require("node:url");
const { assertOwned } = require("./isolated-paths");
const root = process.env.EVEJS_VERIFY_ROOT;
if (!root) throw new Error("Isolated filesystem requires an owned root");
function check(value) {
  if (typeof value === "number" || (value && typeof value.write === "function")) return;
  const target = value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : value;
  assertOwned(root, target);
}
function writing(flags = "r") {
  return typeof flags === "number"
    ? Boolean(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))
    : /[wa+]/.test(flags);
}
function wrap(object, name, indexes, predicate = () => true) {
  const original = object[name];
  if (!original) return;
  object[name] = function (...args) {
    if (predicate(args)) for (const index of indexes) check(args[index]);
    return original.apply(this, args);
  };
}
for (const suffix of ["", "Sync"]) {
  for (const name of ["writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "truncate", "chmod", "chown", "utimes", "lchown", "lutimes"]) wrap(fs, name + suffix, [0]);
  for (const name of ["rename", "link", "symlink"]) wrap(fs, name + suffix, [0, 1]);
  for (const name of ["copyFile", "cp"]) wrap(fs, name + suffix, [1]);
  wrap(fs, "open" + suffix, [0], (args) => writing(args[1]));
}
wrap(fs, "createWriteStream", [0]);
for (const name of ["writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "truncate", "chmod", "chown", "utimes", "lchown", "lutimes"]) wrap(fs.promises, name, [0]);
for (const name of ["rename", "link", "symlink"]) wrap(fs.promises, name, [0, 1]);
for (const name of ["copyFile", "cp"]) wrap(fs.promises, name, [1]);
wrap(fs.promises, "open", [0], (args) => writing(args[1]));
