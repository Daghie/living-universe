#!/usr/bin/env node
"use strict";

// A volume view for LU's existing native backend, not a second migration engine.
// Image replacement belongs to Compose. Never modify code in this ephemeral layer.
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { composeLockPath, COMPOSE_LOCK_SCOPE } = require("../tools/lu-update/backup");
const INSTALL_ROOT = path.resolve(__dirname, "..");
const COMMANDS = Object.freeze({ migrate: "migrate", check: "migrate", status: "status", list: "list",
  backup: "backup", verify: "verify", restore: "restore", recover: "recover", "undo-migration": "undo-migration",
  confirm: "confirm-update", "confirm-update": "confirm-update" });
const HELP = "LU container data maintenance: migrate, check (dry run), status, list, backup, verify, restore, recover, undo-migration, confirm.\n" +
  "Stop server and market before writes. Recovery finishes an interrupted data operation.\n" +
  "Restore changes data only and requires a matching image/version. Image rollback is separate; update/install/undo-update/build-market are refused.\n";

function assertLayout(root) {
  for (const rel of ["_local", "_backup"]) {
    const entry = fs.lstatSync(path.join(root, rel));
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`${rel} must be the configured volume directory`);
  }
  // The same data volume is mounted twice. A backup mount below _local would
  // evade the backend's top-level _backup exclusion and inventory itself.
  const nested = path.join(root, "_local/_backup");
  let entry;
  try { entry = fs.lstatSync(nested); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (entry && (!entry.isDirectory() || entry.isSymbolicLink() || fs.readdirSync(nested).length)) {
    throw new Error("_local/_backup contains data or a redirected mount. Preserve it and fix the volume layout; never mount LU backups there.");
  }
  if (entry) {
    const outer = fs.statSync(path.join(root, "_backup"));
    if (entry.dev === outer.dev && entry.ino === outer.ino) throw new Error("The backup volume is mounted recursively below _local");
  }
}

function runChild(args, options) {
  return new Promise((resolve) => {
    // The child inherits the same open file description on fd 3. If this
    // wrapper dies, the lock remains held for as long as the CLI is alive.
    const stdio = options.lockFd === undefined ? "inherit" : ["inherit", "inherit", "inherit", options.lockFd];
    const child = spawn(process.execPath, args, { cwd: options.cwd, env: options.env, stdio, windowsHide: true });
    child.once("error", error => { options.write(`${error.message}\n`); resolve(1); });
    child.once("close", code => resolve(Number.isInteger(code) ? code : 1));
  });
}

function acquireComposeLock(root) {
  const file = composeLockPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { O_RDWR, O_CREAT, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDWR | O_CREAT | O_NOFOLLOW, 0o600);
  try {
    const result = spawnSync("flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8",
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr?.trim() || "Another container maintenance command holds the lock");
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// Stock Setup has its own recovery marker. Use the same volume lock as LU
// before the child can inspect or replace the shared save under its own lock.
async function runStockSaveUpgrade(storeRoot, options = {}) {
  const root = options.installRoot || INSTALL_ROOT;
  const write = options.write || (text => process.stderr.write(text));
  let lockFd;
  try {
    require("./lu-image-identity").assertImageIdentity(root);
    assertLayout(root);
    const dataRoot = path.join(root, "_local");
    const mappedStore = path.join(dataRoot, "gameStore");
    const stockView = fs.statSync(path.dirname(path.resolve(storeRoot)), { bigint: true });
    const luView = fs.statSync(dataRoot, { bigint: true });
    if (path.basename(storeRoot) !== "gameStore" || !stockView.isDirectory() ||
        !luView.ino || stockView.dev !== luView.dev || stockView.ino !== luView.ino) {
      throw new Error("The stock GameStore and LU _local must use the same configured data volume.");
    }
    const directoryOptions = { bigint: true, throwIfNoEntry: false };
    const stock = fs.lstatSync(storeRoot, directoryOptions);
    const mapped = fs.lstatSync(mappedStore, directoryOptions);
    if (Boolean(stock) !== Boolean(mapped) || (stock &&
        (!stock.isDirectory() || !mapped.isDirectory() || !mapped.ino || stock.dev !== mapped.dev || stock.ino !== mapped.ino))) {
      throw new Error("The stock and LU GameStore paths must resolve to the same ordinary directory.");
    }

    lockFd = (options.acquireLock || acquireComposeLock)(root);
    require("../server/src/_secondary/luWriterStartGuard").assertLuWriterStartAllowed({
      installRoot: root, dbPath: path.join(mappedStore, "gamestore.sqlite"),
    });
    const args = [path.join(root, "tools/Maintenance/upgrade-legacy-save.js"), "--store-root", mappedStore];
    const env = { ...(options.env || process.env), EVEJS_LU_LOCK_SCOPE: COMPOSE_LOCK_SCOPE };
    return await (options.runChild || runChild)(args, { cwd: root, write, lockFd, env });
  } catch (error) { write(`Stock save upgrade refused: ${error.message}\n`); return 2; }
  finally { if (lockFd !== undefined) fs.closeSync(lockFd); }
}

async function run(argv, options = {}) {
  const write = options.write || (text => process.stderr.write(text));
  const command = argv[0] || "help";
  if (["help", "--help", "-h"].includes(command)) { write(HELP); return 0; }
  if (!Object.hasOwn(COMMANDS, command)) { write(`Refused container command '${command}'. ${HELP}`); return 2; }
  if (argv.slice(1).some(arg => arg === "--install" || arg.startsWith("--install="))) {
    write("The container maintenance view targets its own fixed /app installation. --install is not accepted.\n"); return 2;
  }
  if (command === "restore" && (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(argv[1] || "") || [".", ".."].includes(argv[1]))) {
    write("Restore needs a backup name from 'list', within the shared backup volume. Absolute/external backup paths are not accepted.\n"); return 2;
  }
  let lockFd;
  try {
    const root = options.installRoot || INSTALL_ROOT;
    require("./lu-image-identity").assertImageIdentity(root);
    assertLayout(root);
    lockFd = (options.acquireLock || acquireComposeLock)(root);
    if (command === "restore" && require("../tools/lu-update/update").getUpdateStatus(root).awaitingConfirm) {
      throw new Error("A world migration still awaits confirmation. Run confirm or undo-migration before restoring an ordinary backup.");
    }
    const args = [path.join(root, "tools/lu-update.js"), COMMANDS[command], ...argv.slice(1),
      ...(command === "check" ? ["--dry-run"] : []), "--install", root];
    const env = { ...(options.env || process.env), EVEJS_DATA_ROOT: "", EVEJS_GAMESTORE_DATA_DIR: "" };
    if (lockFd !== undefined) env.EVEJS_LU_LOCK_SCOPE = COMPOSE_LOCK_SCOPE;
    else delete env.EVEJS_LU_LOCK_SCOPE;
    return await (options.runChild || runChild)(args, { cwd: root, write, lockFd, env });
  } catch (error) { write(`LU container maintenance refused: ${error.message}\n`); return 2; }
  finally { if (lockFd !== undefined) fs.closeSync(lockFd); }
}

if (require.main === module) run(process.argv.slice(2)).then(code => { process.exitCode = code; });
module.exports = { run, runStockSaveUpgrade, assertLayout, acquireComposeLock, COMMANDS };
