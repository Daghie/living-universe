"use strict";

// One parsed copy of each large, read-only static table per process.
//
// `referenceData.readStaticTable` and the gameStore table cache both read the same generated
// `<data dir>/<table>/data.json` files, and each used to parse its own copy: 15 tables of
// 1.6 MB to 246 MB, about 400 MB of file, held twice (perf-heapholders, 31 Oct 2026: identity
// false for every shared name). Whichever side reads a table first publishes the parsed object
// here, keyed by the resolved file path, and the other side reuses it.
// The map lives in this module, so it is per process and per worker thread: a child process or a
// worker thread that requires referenceData or gameStore parses its own copy.
//
// **Only tables on SHARED_STATIC_TABLES may be shared, and sharing is a promise that nothing
// mutates them.** Both sides now hand out the same object, so an in-place edit through one is
// visible through the other. The list is explicit rather than "every static table" for the same
// reason helpers/referenceData.js keeps its link list explicit: adding a name is a statement
// that no caller writes it. server/tests/staticTableShare.test.js checks each name against
// tableOwnership (static tier) and against the raw-mutation scan.
//
// Left out on purpose:
//   typeDogma             referenceData normalizes it into a different object (and gameStore
//                         keeps the raw one), so there is nothing identical to share.
//   dungeonAuthority,     services/dungeon/dungeonAuthority.js edits its payload in place
//   dungeonClientContent  (template ids, site-family policy, content-pack ownership).
//   structureTypes        services/structure/structureState.js writes it through gameStore.
//   every table under 1 MB  the saving does not pay for the audit.

const path = require("node:path");

const SHARED_STATIC_TABLES = Object.freeze([
  "celestials",
  "moonMiningPoints",
  "asteroidBelts",
  "itemTypes",
  "missionAuthority",
  "shipSkinStoreAuthority",
  "agentAuthority",
  "stations",
  "explorationAuthority",
  "explorationWormholeStatic",
  "stargates",
  "sovereigntyStatic",
  "solarSystems",
  "shipDogmaAttributes",
  "clientEntityStandings",
]);
const SHARED = new Set(SHARED_STATIC_TABLES);

// resolved data.json path -> parsed table
const parsedByPath = new Map();

function keyFor(filePath) {
  return path.resolve(String(filePath));
}

function isSharedStaticTable(tableName) {
  return SHARED.has(tableName);
}

// The parsed object another reader already published for this file, or undefined.
function takeSharedStaticTable(tableName, filePath) {
  if (!SHARED.has(tableName) || !filePath) {
    return undefined;
  }
  return parsedByPath.get(keyFor(filePath));
}

// Publish a freshly parsed table. A reader that parsed because it found nothing to reuse owns
// the entry; a reader that re-parsed on purpose (after forgetSharedStaticTable) replaces it.
function offerSharedStaticTable(tableName, filePath, data) {
  if (!SHARED.has(tableName) || !filePath || !data || typeof data !== "object") {
    return data;
  }
  parsedByPath.set(keyFor(filePath), data);
  return data;
}

// A caller that wants the file read again (a test that rewrote it, clearReferenceCache) must also
// drop the shared object, or the next reader would be handed the stale parse.
function forgetSharedStaticTable(tableName, filePath) {
  if (!SHARED.has(tableName) || !filePath) {
    return;
  }
  parsedByPath.delete(keyFor(filePath));
}

module.exports = {
  SHARED_STATIC_TABLES,
  isSharedStaticTable,
  offerSharedStaticTable,
  takeSharedStaticTable,
  forgetSharedStaticTable,
};
