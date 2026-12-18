"use strict";

// Only run from the fresh install. Never copy actors or player portraits from another world.
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { assertInstall, assertOwned } = require("./isolated-paths");

async function writeFixturePopulation(database, state, plan) {
  const written = state.writeState(plan);
  if (written?.success !== true) throw new Error(`Could not stage fixture population: ${JSON.stringify(written)}`);

  // The world owner commits the initial population on its worker. Each wait in
  // flushTableDurable is bounded. Retry the same batch, without restaging rows.
  let flushed;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    flushed = await database.flushTableDurable("npcRuntimeState");
    if (flushed?.success === true) return;
    if (attempt === 3 || (flushed?.busy !== true && flushed?.timedOut !== true)) break;
    await delay(250);
  }
  throw new Error(`Could not commit fixture population: ${JSON.stringify(flushed)}`);
}

async function withFixtureStore(database, seed) {
  let fixtureError;
  try {
    await seed();
  } catch (error) {
    fixtureError = error;
    throw error;
  } finally {
    try {
      const stopped = await database.shutdown("isolated-verification-fixtures");
      if (stopped?.success !== true) {
        throw new Error(stopped?.errorMsg || "Could not close the isolated fixture store");
      }
    } catch (shutdownError) {
      if (fixtureError === undefined) throw shutdownError;
      throw new AggregateError([fixtureError, shutdownError], "Fixture setup and GameStore shutdown failed");
    }
  }
}

async function main() {
  const root = path.resolve(__dirname, "../..");
  const run = process.env.EVEJS_VERIFY_ROOT;
  assertInstall(run, root);
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
  process.env.EVEJS_GAMESTORE_REAL_WORLD_ACK = "1";
  process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
  process.env.EVEJS_SKIP_NPC_STARTUP = "1";
  const database = require(path.join(root, "server/src/gameStore"));

  assertOwned(run, database._dataDir);
  assertOwned(run, database._sqliteDbPath);

  await withFixtureStore(database, async () => {
    if (process.argv[2] === "empty-tables") {
      for (const table of database._sqliteTables) {
        const file = path.join(database._dataDir, table, "data.json");
        if (!fs.existsSync(file)) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, "{}");
        }
      }
      return;
    }
    const runtime = require(path.join(root, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"));
    const state = require(path.join(root, "server/src/space/npc/ambientTraffic/livingUniverseState"));
    const directory = require(path.join(root, "server/src/space/npc/ambientTraffic/livingUniversePilotDirectory"));
    const npcData = require(path.join(root, "server/src/space/npc/npcData"));
    const portraits = require(path.join(root, "server/src/services/character/portraitImageStore"));
    const plan = runtime.plan.buildPopulationPlan(5000, 1_700_000_000_000);
    await writeFixturePopulation(database, state, plan);
    const pilots = directory.syncActors(Object.values(plan.actors), { getProfile: npcData.getNpcProfile }).pilots;
    // These checks exercise identity routing and file precedence, not portrait art quality.
    // Use the tracked default JPEG as an explicit synthetic fixture at each expected path.
    const bytes = fs.readFileSync(portraits.DEFAULT_CHARACTER_PORTRAIT_PATH);
    for (const pilot of pilots) {
      portraits.storeCharacterPortrait(pilot.portraitSourceCharacterID, bytes, { sizes: [256] });
      portraits.storeCharacterPortrait(pilot.characterID, bytes, { sizes: [256] });
    }
    portraits.storeCharacterPortrait(140000005, bytes, { sizes: [256] });
    portraits.storeCharacterPortrait(140000006, bytes, { sizes: [64] });
    console.log(JSON.stringify({ actors: pilots.length, portraits: "synthetic copies of tracked default JPEG", epoch: 1_700_000_000_000 }));
  });
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
module.exports = { writeFixturePopulation, withFixtureStore };
