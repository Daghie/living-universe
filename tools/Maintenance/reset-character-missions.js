#!/usr/bin/env node
"use strict";

/**
 * reset-character-missions.js  (offline maintenance command)
 *
 * Wipe ALL characters' agent-mission runtime state (offered + accepted missions, storyline/epic-arc
 * progress) so every character returns to a clean mission slate. Run this while the server is stopped
 * (the server reads the persisted mission state on boot). Safe to run repeatedly.
 *
 * With --character <id> --agent <id> it clears only that character's offered or accepted mission
 * with that agent, and the mission's journal bookmarks, so the agent offers it again. Everything
 * else, Epic Arc progress included, is kept. Use it for one mission saved in a broken state, for
 * example a Tevis Jak mission (agent 3019369) offered before 2026-11-09.
 *
 * Direct native usage: node tools/Maintenance/reset-character-missions.js
 *   [--active-only | --character <characterID> --agent <agentID>]
 * Recommended usage: run ResetMissions.bat in this directory.
 */

const fs = require("node:fs");
const path = require("path");
const { isDeepStrictEqual } = require("node:util");
const { resolveStoreRoot } = require("../../server/src/gameStore/storeRoot");

const missionTable = "missionRuntimeState";

// Called by main() only, so loading this file changes no environment.
function prepareEnvironment() {
  // Mission state persists in the gameStore-backed missionRuntimeState table; honour the same data
  // dir the server uses so the reset writes where the server will read it.
  if (!process.env.EVEJS_GAMESTORE_DATA_DIR) {
    process.env.EVEJS_GAMESTORE_DATA_DIR = path.join(
      __dirname,
      "..",
      "..",
      "_local",
      "gameStore",
      "data",
    );
  }
  // This script is an explicit offline writer. Set the role before the mission
  // service can import GameStore transitively.
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "maintenance";
}

function requireSuccess(result, operation) {
  if (!result || result.success !== true) {
    const error = new Error(
      `${operation} failed: ${result && (
        result.errorMsg || result.code
      ) || "unknown error"}`,
    );
    error.code = result && (result.code || result.errorMsg) ||
      "GAMESTORE_MAINTENANCE_OPERATION_FAILED";
    throw error;
  }
  return result;
}

function clearActiveMissions(state) {
  let clearedCount = 0;
  for (const character of Object.values(state.charactersByID || {})) {
    const missions = character?.missionsByAgentID;
    const storylineOffers = character?.storylineProgress?.pendingOffersByAgentID;
    let changed = false;
    for (const [agentID, mission] of Object.entries(missions || {})) {
      if (!mission) continue;
      const status = String(mission.runtimeStatus ?? mission.status ?? "offered")
        .trim().toLowerCase();
      if (status === "offered" || status === "accepted") {
        delete missions[agentID];
        changed = true;
      }
    }
    if (Object.keys(storylineOffers || {}).length > 0) {
      character.storylineProgress.pendingOffersByAgentID = {};
      changed = true;
    }
    if (changed) clearedCount++;
  }
  return clearedCount;
}

async function resetMissions(database, activeOnly) {
  // Work on durable rows so this command needs no static mission data and
  // cannot rewrite historical records through runtime normalization.
  const result = database.readPersisted(missionTable, "/");
  const state = result.errorMsg === "SQLITE_TABLE_NOT_FOUND"
    ? {}
    : requireSuccess(result, "read mission runtime state").data;
  let clearedCount;
  if (activeOnly) {
    clearedCount = clearActiveMissions(state);
    if (clearedCount === 0) return 0;
  } else {
    clearedCount = Object.keys(state.charactersByID || {}).length;
    state.version = 1;
    state.charactersByID = {};
    state.nextMissionSequence = 1;
  }

  requireSuccess(database.write(missionTable, "/", state), "reset mission runtime state");
  requireSuccess(await database.flushDurable(), "save mission runtime state");
  const persisted = requireSuccess(
    database.readPersisted(missionTable, "/"),
    "verify mission runtime state",
  ).data;
  if (!isDeepStrictEqual(persisted, state)) {
    const error = new Error(
      "durable mission runtime state did not match the requested reset",
    );
    error.code = "GAMESTORE_DURABLE_VERIFICATION_FAILED";
    throw error;
  }
  return clearedCount;
}

// Clears one character's mission with one agent and returns the bookmark IDs
// it held, or null when there was nothing to clear.
async function resetAgentMission(database, characterID, agentID) {
  const result = database.readPersisted(missionTable, "/");
  if (result.errorMsg === "SQLITE_TABLE_NOT_FOUND") return null;
  const state = requireSuccess(result, "read mission runtime state").data;
  const character = state.charactersByID && state.charactersByID[String(characterID)];
  const missions = character && character.missionsByAgentID;
  const mission = missions && missions[String(agentID)];
  const pendingOffers = character && character.storylineProgress &&
    character.storylineProgress.pendingOffersByAgentID;
  const hasPendingOffer = Boolean(pendingOffers && pendingOffers[String(agentID)]);
  if (!mission && !hasPendingOffer) return null;
  const bookmarkIDs = Object.values(mission && mission.bookmarkIDsByRole || {})
    .map(Number)
    .filter((bookmarkID) => Number.isSafeInteger(bookmarkID) && bookmarkID > 0);
  if (mission) delete missions[String(agentID)];
  if (hasPendingOffer) delete pendingOffers[String(agentID)];

  requireSuccess(database.write(missionTable, "/", state), "reset agent mission");
  requireSuccess(await database.flushDurable(), "save mission runtime state");
  const persisted = requireSuccess(
    database.readPersisted(missionTable, "/"),
    "verify mission runtime state",
  ).data;
  if (!isDeepStrictEqual(persisted, state)) {
    const error = new Error("durable mission runtime state did not match the requested reset");
    error.code = "GAMESTORE_DURABLE_VERIFICATION_FAILED";
    throw error;
  }

  // The journal bookmarks the mission made would otherwise stay in the
  // player's agent folder after the mission is gone.
  const bookmarkRuntime = require(path.join(
    __dirname, "..", "..", "server", "src", "services", "bookmark", "bookmarkRuntimeState",
  ));
  for (const bookmarkID of bookmarkIDs) {
    const bookmarkInfo = bookmarkRuntime.getBookmarkForCharacter(characterID, bookmarkID);
    if (bookmarkInfo && bookmarkInfo.folder) {
      bookmarkRuntime.deleteBookmarks(characterID, bookmarkInfo.folder.folderID, [bookmarkID]);
    }
  }
  return { bookmarkIDs };
}

function parseArgs(args) {
  const usage = "Usage: node reset-character-missions.js " +
    "[--active-only | --character <characterID> --agent <agentID>]";
  if (args.length === 0) return { mode: "all" };
  if (args.length === 1 && args[0] === "--active-only") return { mode: "active" };
  if (args.length === 4) {
    const options = {};
    for (let index = 0; index < 4; index += 2) options[args[index]] = Number(args[index + 1]);
    const characterID = options["--character"];
    const agentID = options["--agent"];
    if (Number.isSafeInteger(characterID) && characterID > 0 &&
        Number.isSafeInteger(agentID) && agentID > 0) {
      return { mode: "agent", characterID, agentID };
    }
  }
  throw new Error(usage);
}

async function main(args) {
  const options = parseArgs(args);
  prepareEnvironment();
  const activeOnly = options.mode === "active";
  const sqlitePath = path.join(resolveStoreRoot(), "gamestore.sqlite");
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`No game database to reset at ${sqlitePath}. Finish server setup first.`);
  }
  let database = null;
  let failure = null;
  let clearedCount = 0;
  let agentResult = null;
  try {
    database = require(path.join(
      __dirname,
      "..",
      "..",
      "server",
      "src",
      "gameStore",
    ));
    database.acquirePersistenceOwnerLease({ recover: true });
    if (options.mode === "agent") {
      agentResult = await resetAgentMission(database, options.characterID, options.agentID);
    } else {
      clearedCount = await resetMissions(database, activeOnly);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (database) {
      try {
        requireSuccess(
          await database.shutdown("reset-character-missions"),
          "GameStore shutdown",
        );
      } catch (shutdownError) {
        if (failure) {
          const combined = new Error(
            `${failure.message}; GameStore shutdown also failed: ${shutdownError.message}`,
            { cause: failure },
          );
          combined.code = failure.code || shutdownError.code;
          combined.shutdownError = shutdownError;
          failure = combined;
        } else {
          failure = shutdownError;
        }
      }
    }
  }
  if (failure) throw failure;

  if (options.mode === "agent") {
    process.stdout.write(agentResult
      ? `Reset character ${options.characterID}'s mission with agent ${options.agentID}` +
        ` and removed ${agentResult.bookmarkIDs.length} mission bookmark(s).\n`
      : `Character ${options.characterID} has no offered or accepted mission with agent ` +
        `${options.agentID}; nothing changed.\n`);
    return;
  }
  const scope = activeOnly ? "active agent-mission state" : "agent-mission state";
  process.stdout.write(`Reset ${scope} for ${clearedCount} character(s).\n`);
}

function runFromCommandLine(args = process.argv.slice(2)) {
  return main(args).catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}

// Run only from the command line. Loading this file (a test, a REPL) must
// never reset anything; launchers call runFromCommandLine themselves.
if (require.main === module) {
  runFromCommandLine();
}

module.exports = { parseArgs, resetAgentMission, runFromCommandLine };
