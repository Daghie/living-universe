"use strict";

// One answer to "is this a real world file, and may it live there".
//
// There used to be three, deciding independently. `createSqliteCatalog` and
// `rehearseRestore` each asked SQLite which tables a handle holds, in their own
// words; `ResetNPCWorld.bat`'s :ASK_BACKUP asked the filesystem, in cmd, with
// `findstr /I /B` doing the containment check and a comment above it warning
// that an unescaped parenthesis would close the if-block early. The batch half
// ran only on Windows and nothing tested any of it.
//
// The two questions are genuinely different and both live here:
//
//   * validWorldFile  -- may this path be used, before anything opens it;
//   * tableNamesIn    -- what does an open handle actually hold.
//
// Keeping them in one module is what makes "the tool and the wizard agree"
// true by construction rather than by two people remembering.

const fs = require("fs");
const path = require("path");

// Every way a candidate path can be refused. The codes are the contract the
// tests assert against -- the messages are for the person at the keyboard and
// are expected to be reworded.
const WORLD_FILE_REFUSALS = Object.freeze({
  NOT_GIVEN: "NOT_GIVEN",
  IS_LIVE_WORLD: "IS_LIVE_WORLD",
  IS_DIRECTORY: "IS_DIRECTORY",
  MISSING: "MISSING",
  INSIDE_TREE: "INSIDE_TREE",
});

// Windows paths differ in case and in separator without differing in meaning,
// and the live-world check is a safety gate -- "compared unequal because one
// side had a forward slash" is not a failure mode worth having.
function comparablePath(candidate) {
  const resolved = path.resolve(String(candidate));
  return process.platform === "win32"
    ? resolved.replace(/\\/g, "/").toLowerCase()
    : resolved;
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

/**
 * Decide whether `candidate` may be used as a backup of `databasePath`.
 *
 * Path policy only. Whether the file is a backup of *this* world is
 * rehearseRestore's question, asked later and against the file's contents,
 * because it needs to open it.
 *
 * Returns `{ ok: true, path }` or `{ ok: false, code, message }`.
 */
function validWorldFile(candidate, context = {}) {
  const { databasePath, backupDir, repoRoot } = context;

  // Pressing Enter at a cmd prompt leaves the variable undefined; a piped empty
  // line leaves it defined and empty. Both mean the same thing to the person at
  // the keyboard, and so do they here.
  const typed = String(candidate == null ? "" : candidate).trim();
  if (typed === "") {
    return {
      ok: false,
      code: WORLD_FILE_REFUSALS.NOT_GIVEN,
      message: "No path was typed.",
    };
  }

  const resolved = path.resolve(typed);

  if (databasePath && comparablePath(resolved) === comparablePath(databasePath)) {
    return {
      ok: false,
      code: WORLD_FILE_REFUSALS.IS_LIVE_WORLD,
      message: "That is the live save file, not a backup of it.",
    };
  }

  let stat = null;
  try {
    stat = fs.statSync(resolved);
  } catch (_error) {
    stat = null;
  }

  // Checked before "missing", because a folder does exist -- and pointing at
  // the backups folder rather than at a backup inside it is the mistake this
  // message was written for.
  if (stat && stat.isDirectory()) {
    return {
      ok: false,
      code: WORLD_FILE_REFUSALS.IS_DIRECTORY,
      message:
        `That is a folder:\n  ${resolved}\n` +
        "Type the full path to the backup file inside it, for example " +
        `${path.join(resolved, "world-2026-01-01_120000.sqlite")}`,
    };
  }

  if (!stat || !stat.isFile()) {
    return {
      ok: false,
      code: WORLD_FILE_REFUSALS.MISSING,
      message:
        `There is no file at:\n  ${resolved}\n` +
        "Make the backup with the servers closed, then try again.",
    };
  }

  // lu-backups is the one place inside the game folder meant to hold backups,
  // and git is told to leave it alone. Anywhere else in the tree is refused,
  // because updating or rebuilding the game would take the backup with it.
  if (repoRoot && isInside(path.resolve(repoRoot), resolved)) {
    const inBackupDir =
      backupDir && isInside(path.resolve(backupDir), resolved);
    if (!inBackupDir) {
      return {
        ok: false,
        code: WORLD_FILE_REFUSALS.INSIDE_TREE,
        message:
          "Keep the backup out of the game folder, or in\n  " +
          `${backupDir || path.join(repoRoot, "lu-backups")}`,
      };
    }
  }

  return { ok: true, path: resolved };
}

// The other half of the old three-way split. Both the catalog and the restore
// rehearsal want the same sentence -- "which tables does this handle hold" --
// and had written it out separately.
function tableNamesIn(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name)),
  );
}

module.exports = {
  WORLD_FILE_REFUSALS,
  tableNamesIn,
  validWorldFile,
};
