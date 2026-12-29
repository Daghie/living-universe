"use strict";

// No program of this release may change a world of LU 1.0.2 (world-data level 1) before `lu-update.js migrate` has
// backed it up and raised its level: 1.0.2 would still take the changed save, and the backup would hold the change.
// Every writer passes sqliteStore.init(); startupSharedStore.js asks the same for the start, Setup and CreateDatabase.
//
// Only an upgrade that is still to come is refused. The sign of it is a medal table without the pending-award table,
// which this release adds at the first open. These open as before: a store without a level (new, plain stock, older
// format), a store made here (it has the table from the start), and a world this release has already opened.
const fs = require("node:fs");
const path = require("node:path");

const STORE_LEVEL = 2; // the level of tools/lu-update/migrations/0002-evejs-261223-store.js
const MESSAGE = "This saved world comes from an older LU version and must be migrated before anything else. " +
  "Stop the game and market servers, then run 'node tools/lu-update.js migrate' " +
  "(Docker: 'docker compose --profile tools run --rm --no-deps lu-maintenance migrate --yes'). " +
  "It makes a full backup first. Run Setup, CreateDatabase or this program again after that. The save was not changed.";

// `migrate` and `update` work on <install>/_local/gameStore only. StartServer.bat plays the folder named by the first
// line of _local/gameStore.root, and a server started by hand the one named by two variables.
const INSTALL = path.resolve(__dirname, "../../..");
const WORLD = "gamestore.sqlite";
const SIDECARS = ["-wal", "-shm", "-journal"];
const BESIDE = `${WORLD}-wal, ${WORLD}-shm and ${WORLD}-journal`;
const POINTER = "_local/gameStore.root";
const ownFolder = root => path.join(root, "_local", "gameStore");

// One file or folder, whatever path leads to it: Docker mounts one volume twice, Windows ignores upper and lower case.
function sameEntry(a, b) {
  if (path.relative(a, b) === "") return true;
  const [one, two] = [a, b].map(entry => {
    try { return fs.statSync(entry, { bigint: true }); } catch { return null; }
  });
  return Boolean(one && two && one.dev === two.dev && one.ino === two.ino);
}

// The pointer or the variables go last: until then no launcher starts on, and no command takes, the wrong world.
const moveSteps = (from, own, again) => "(1) Stop the game and market servers and start nothing before the last step. " +
  `(2) Move any ${WORLD}, ${BESIDE} that are already in "${own}" to a new folder outside this install. Do not delete them. ` +
  `(3) Move ${WORLD} from "${from}" into "${own}", then every ${BESIDE} that lies beside it, then images and content-packs ` +
  `if "${own}" has none. (4) Delete ${POINTER} if it exists, and unset EVEJS_GAMESTORE_DATA_DIR and EVEJS_DATA_ROOT ` +
  `wherever you set them. (5) ${again}`;

// The refusal { code, message, next } for a world kept outside <root>/_local/gameStore, or null. `override` holds the
// variables that are set. `again` is the sentence that names the command to run at the end.
function worldElsewhere(root, override, again) {
  const own = ownFolder(root);
  const isOwn = folder => sameEntry(folder, own) || sameEntry(path.join(folder, WORLD), path.join(own, WORLD));
  const has = (folder, suffixes) => suffixes.some(suffix => fs.existsSync(path.join(folder, WORLD + suffix)));
  // A relative name counts from the folder of the server, which runs in server/, or from that of the launcher.
  const find = (...parts) => {
    const folders = [path.resolve(root, "server", ...parts), path.resolve(root, ...parts)];
    const others = folders.filter(folder => !isOwn(folder));
    return others.find(folder => has(folder, [""])) || others.find(folder => has(folder, SIDECARS)) ||
      (isOwn(folders[1]) ? null : folders[1]);
  };
  const refuse = (code, folder, by, drop) => {
    if (has(folder, [""])) return { code, message: `The world is kept in "${folder}" (${by}), but this command only works on "${own}" and would take another world.`,
      next: moveSteps(folder, own, again) };
    if (has(folder, SIDECARS)) return { code, message: `"${folder}" (${by}) still holds a part of a saved world, but no ${WORLD}. Its move is not finished.`,
      next: `Start nothing. If its ${WORLD} is now in "${own}", move every ${BESIDE} from "${folder}" there too, ${drop}, then: ${again} ` +
        `If not, put its ${WORLD} back first.` };
    return { code, message: `"${folder}" (${by}) holds no ${WORLD}.`,
      next: `If that drive is not connected, connect it first. If its world is already in "${own}", ${drop}, then: ${again}` };
  };

  const line = pointerLine(root);
  const pointed = line && find(line);
  if (pointed) return refuse("WORLD_ELSEWHERE", pointed, `named by ${POINTER}`, `delete ${POINTER}`);

  const names = Object.keys(override || {});
  if (!names.length) return null;
  const list = names.join(" and "), code = "DATA_ROOT_OVERRIDE";
  // The server reads the first one first (gameStore/storeRoot.js).
  const folder = override.EVEJS_GAMESTORE_DATA_DIR ? find(override.EVEJS_GAMESTORE_DATA_DIR, "..") : find(override.EVEJS_DATA_ROOT || ".", "gameStore");
  if (!folder) return { code, message: `${list} is set, though the world is in this install's own folder.`, next: `Unset ${list}, then: ${again}` };
  const found = refuse(code, folder, `named by ${list}`, `unset ${list}`);
  if (override.EVEJS_DATA_ROOT) found.next += " EVEJS_DATA_ROOT also holds certs and skinr: move those into _local as well if it has none.";
  return found;
}

// What StartServer.bat reads: the first line only. An empty file or first line leaves it at the install's own folder.
function pointerLine(root) {
  let text;
  try { text = fs.readFileSync(path.join(root, POINTER), "utf8"); } catch (error) {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) return "";
    throw error;
  }
  return text.replace(/^\uFEFF/, "").split(/[\r\n]/, 1)[0].trim().replace(/^"(.*)"$/, "$1").trim();
}

function elsewhereSentence(file, root) {
  const own = ownFolder(root);
  if (sameEntry(file, path.join(own, WORLD))) return "";
  return ` This world is "${file}", but 'migrate' only works on "${own}". Move it there first: ` +
    moveSteps(path.dirname(file), own, "Run 'migrate' as said above.");
}

function assertWorldLevelBeforeUpgrade(db, root = INSTALL) {
  const has = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (!has("_lu_world_level") || !has("corp_runtime_medal_books") || has("corp_runtime_pending_medal_awards")) return;
  if (db.prepare("SELECT level FROM _lu_world_level WHERE id = 1").get()?.level >= STORE_LEVEL) return;
  throw Object.assign(new Error(MESSAGE + elsewhereSentence(path.resolve(db.name), root)), { code: "LU_WORLD_MIGRATION_REQUIRED" });
}

// `node luWorldLevelGate.js <gamestore.sqlite>`: exit 1 when this world waits for migrate, else 0. Prints nothing.
// docker/entrypoint.sh asks, after the refusal was printed, whether its own advice (upgrade-save) still applies.
function waitsForMigrate(file) {
  let db;
  try {
    db = new (require("better-sqlite3"))(file, { readonly: true, fileMustExist: true });
    assertWorldLevelBeforeUpgrade(db);
  } catch (error) {
    return error.code === "LU_WORLD_MIGRATION_REQUIRED";
  } finally { db?.close(); }
  return false;
}

if (require.main === module) process.exitCode = waitsForMigrate(process.argv[2]) ? 1 : 0;

module.exports = { assertWorldLevelBeforeUpgrade, worldElsewhere };
