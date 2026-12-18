#!/usr/bin/env node
"use strict";

/**
 * One-time legacy migration: the data layer used to be named "newDatabase".
 * This script renames the old on-disk artifacts to the gameStore naming so an
 * existing install carries its data forward instead of regenerating from
 * scratch. It is the only place the old name intentionally remains.
 *
 * It does two things, both idempotent and safe to re-run:
 *   1. Move  _local/newDatabase  ->  _local/gameStore   (data + manifest + DB)
 *   2. Rename newdatabase.sqlite* ->  gamestore.sqlite*  inside the data root
 *
 * Run with Eve.js stopped. This only renames the files. Legacy schemas still
 * require the shared SQLite converter before the server can use them.
 */

const fs = require("fs");
const path = require("path");
const { resolveStoreRoot } = require("./storeRoot");

const repoRoot = path.resolve(__dirname, "../../..");
const legacyRoot = path.join(repoRoot, "_local", "newDatabase");
const gameStoreRoot = path.join(repoRoot, "_local", "gameStore");

let acted = false;

// 1. Move the whole legacy data directory to the new location.
function moveLegacyDataDir() {
  if (fs.existsSync(legacyRoot) && !fs.existsSync(gameStoreRoot)) {
    fs.mkdirSync(path.dirname(gameStoreRoot), { recursive: true });
    fs.renameSync(legacyRoot, gameStoreRoot);
    console.log("  moved _local/newDatabase -> _local/gameStore");
    acted = true;
  }
}

// 2. Rename the SQLite file (and its WAL/SHM sidecars) inside a data root.
function renameLegacySqliteIn(rootDir) {
  const oldBase = path.join(rootDir, "newdatabase.sqlite");
  const newBase = path.join(rootDir, "gamestore.sqlite");
  const suffixes = ["-wal", "-shm", "-journal", ""];
  const present = suffixes.filter(suffix => fs.existsSync(oldBase + suffix));
  if (present.length === 0) return;
  if (!present.includes("")) {
    throw new Error(`Found sidecars without "${oldBase}". Restore the original database and its sidecars together.`);
  }
  if (suffixes.some(suffix => fs.existsSync(newBase + suffix))) {
    throw new Error(`Both SQLite file families exist at "${rootDir}". Keep each database with its own sidecars in separate directories before renaming either one.`);
  }
  const moved = [];
  try {
    for (const suffix of present) {
      fs.renameSync(oldBase + suffix, newBase + suffix);
      moved.push(suffix);
    }
  } catch (error) {
    for (const suffix of moved.reverse()) fs.renameSync(newBase + suffix, oldBase + suffix);
    throw error;
  }
  console.log("  renamed newdatabase.sqlite and its sidecars to gamestore.sqlite");
  acted = true;
}

function main() {
  const root = resolveStoreRoot();
  if (root === gameStoreRoot) moveLegacyDataDir();
  renameLegacySqliteIn(root);

  console.log(
    acted
      ? "Legacy newDatabase migration complete."
      : "No legacy newDatabase artifacts found; nothing to migrate.",
  );
}

try {
  main();
} catch (error) {
  console.error(`[GameStore] ${error.message}`);
  process.exitCode = 1;
}
