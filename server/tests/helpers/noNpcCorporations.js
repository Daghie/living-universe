"use strict";

// Makes corporationState see no NPC corporations, whatever `_local/sde` holds.
//
// With NPC corporation rows, `ensureCorporationsInitialized` grows the
// corporations table from the 20 corporations LU authors to ~300, and a seeded
// population plan then picks different home stations and duty systems (#327).
// A test whose expected counts come from one plan layout calls this before its
// first product require.
//
// Two sources have to be emptied, because stock moved the seed between them:
//
//   * Up to 261115.2, corporationState scanned the raw SDE JSONL roots for
//     `npcCorporations.jsonl` and took the highest build number across every
//     root, so a build directory numbered 9999999 with an empty file outranked
//     any real export. That is the `EVEJS_STATIC_JSONL_ROOT` half below.
//   * From 261126.2 (port P2c-2, `corporationState.js:586`) the rows come from
//     the generated `npcOwnerDirectory` gameStore table and nothing under
//     `server/src` reads `EVEJS_STATIC_JSONL_ROOT` any more. `linkWorldData()`
//     links that table into the scratch store, so the empty JSONL root alone
//     stopped pinning: the plan saw 283 NPC corporations again and every mining
//     wing found a belt (miningBeltSurveyWorld: 147 !== 146).
//
// So this empties both. The scratch store's table is replaced in place with a
// real directory holding an empty data.json rather than deleted: an absent table
// falls through to the same empty payload, but replacing it keeps the gameStore's
// `tableExists()` answer true and avoids a "not available" info line. Returns the
// scratch root; the caller removes it when its file is done.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function pinNoNpcCorporations() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-no-npc-corporations-"));
  const build = path.join(root, "eve-online-static-data-9999999-jsonl");
  fs.mkdirSync(build);
  fs.writeFileSync(path.join(build, "npcCorporations.jsonl"), "");
  process.env.EVEJS_STATIC_JSONL_ROOT = root;

  // 261126.2: the NPC corporation rows come from the generated table, which
  // linkWorldData() linked into the scratch store. Replace it with an empty one.
  const dataDir = process.env.EVEJS_GAMESTORE_DATA_DIR;
  if (dataDir) {
    const tableDir = path.join(dataDir, "npcOwnerDirectory");
    try {
      // The link is a junction/symlink; unlink it rather than let a recursive
      // remove consider the reference-data directory behind it.
      if (fs.lstatSync(tableDir).isSymbolicLink()) fs.unlinkSync(tableDir);
      else fs.rmSync(tableDir, { recursive: true, force: true });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    fs.mkdirSync(tableDir, { recursive: true });
    fs.writeFileSync(
      path.join(tableDir, "data.json"),
      JSON.stringify({ corporationsByID: {}, charactersByID: {} }),
    );
  }
  return root;
}

module.exports = { pinNoNpcCorporations };
