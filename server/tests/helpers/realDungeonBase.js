"use strict";

// The real core dungeon base payload (build-matched reference data), for tests that merge a stock
// content pack. Stock 261126.2's gas/ore/mining packs are generated-binding packs: a pack row only
// names its dungeon, and the layout, rocks and resolved name come from the base payload's
// generated pack resources at merge time. A hand-built base or a raw pack row therefore no longer
// carries what these tests assert on.
//
// Reads the static reference tables the tree links at _local/gameStore/data (never a world DB).
// `available()` is false when they are not linked, so callers skip with a reason instead of passing.

const fs = require("node:fs");
const path = require("node:path");

const DATA_DIR = path.join(__dirname, "../../../_local/gameStore/data");
const PACK_DIR = path.join(__dirname, "../../../content-packs");
let base = null;

function available() {
  return fs.existsSync(path.join(DATA_DIR, "dungeonClientContent", "data.json"));
}

function skipReason() {
  return available() ? false : "needs the linked reference data (_local/gameStore/data)";
}

function coreBase() {
  if (!base) {
    const { readCoreDungeonAuthorityPayload } = require("../../src/services/dungeon/dungeonAuthorityPayload");
    base = readCoreDungeonAuthorityPayload({ dataDir: DATA_DIR });
  }
  return structuredClone(base);
}

function readPack(fileName) {
  return JSON.parse(fs.readFileSync(path.join(PACK_DIR, fileName), "utf8"));
}

// Merge one pack into the real base: { pack, merged, templates } where `templates` holds only the
// pack's own rows as the runtime sees them (resolved, with the pack's _contentPack stamp).
function mergedPack(fileName) {
  const manager = require("../../src/contentPacks/contentPackManager");
  const pack = readPack(fileName);
  const merged = manager.applyDungeonContentPacks(coreBase(), [pack]);
  const templates = Object.fromEntries(Object.keys(pack.payload.dungeon.templatesByID)
    .map((id) => [id, merged.templatesByID[id]]));
  return { pack, merged, templates };
}

module.exports = { available, skipReason, coreBase, readPack, mergedPack };
