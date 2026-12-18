"use strict";
// Child for tests/beltGenerationHandoffWorld.test.js. BELTGEN_RUN=first: a live scene loads 12 new belts
// (optionally one cargo debit on belt 1), reports the generated ore types, then kills itself with
// SIGKILL at BELTGEN_STOP_AT ("before-handoff" | "after-handoff", the latter before any ack).
// BELTGEN_RUN=restart: report which generations survived, load the scene again, report types.
require("../helpers/testEnv")({ durableFenceQueue: true });
const fs = require("node:fs");
require("../helpers/referenceData").linkWorldData();
const database = require("../../src/gameStore");
// A file, written synchronously, so the kill can follow at once (no IPC callback = no extra tick).
const report = row => fs.writeFileSync(process.env.BELTGEN_OUT, JSON.stringify(row));
const mining = require("../../src/services/mining/miningRuntimeState");
const asteroids = require("../../src/space/asteroids/asteroidService");
const SYSTEM = 30002187;
const TABLE = mining.MINING_RUNTIME_TABLE;
function scene() {
  const entities = [];
  return { systemID: SYSTEM, staticEntities: entities, addStaticEntity(entity) { entities.push(entity); return true; } };
}
const belts = require("../../src/space/asteroids/asteroidData").getBeltsForSystem(SYSTEM).slice(0, 12);
function load() {
  const live = scene(), types = {};
  for (const belt of belts) {
    const spawned = asteroids._testing.populateBeltField(live, belt);
    // The belt's ordinary rocks come first (LU moon-belt deposits follow, with their own clock).
    const typeIDs = mining.readPersistedBeltGeneration(SYSTEM, belt.itemID).typeIDs;
    types[belt.itemID] = spawned.slice(0, typeIDs.length).map(entity => `${entity.itemID}:${entity.miningYieldTypeID}`);
    if (spawned.slice(0, typeIDs.length).some((entity, index) => entity.miningYieldTypeID !== typeIDs[index])) {
      throw new Error(`BELTGEN rocks differ from the generation on belt ${belt.itemID}`);
    }
  }
  return { live, types };
}
database.ensureTable(TABLE);
(async () => {
  if (process.env.BELTGEN_RUN === "restart") {
    const survived = belts.filter(belt => mining.readPersistedBeltGeneration(SYSTEM, belt.itemID)).map(belt => belt.itemID);
    const rocks = database.read(TABLE, `/systems/${SYSTEM}/entities`).data || {};
    const { types } = load();
    await new Promise(resolve => setImmediate(resolve));
    const flushed = database.flushTableSync(TABLE);
    report({ phase: "restart", survived, rocks, types, flushed: flushed.success,
      generations: belts.map(belt => Boolean(mining.readPersistedBeltGeneration(SYSTEM, belt.itemID))) });
    process.exit(0);
  }
  const { live, types } = load();
  let debit = null;
  if (process.env.BELTGEN_DEBIT === "1") {
    // A fresh rock (no row yet) at full quantity; the debit is the commit path's own sync fence.
    const rock = live.staticEntities.find(entity => Number(entity.beltID) === Number(belts[0].itemID) && entity.miningYieldTypeID);
    const QUANTITY = 1000;
    const before = { remainingQuantity: QUANTITY, originalQuantity: QUANTITY, yieldTypeID: rock.miningYieldTypeID };
    const state = { entityID: rock.itemID, beltID: belts[0].itemID, visualTypeID: rock.typeID,
      yieldTypeID: rock.miningYieldTypeID, yieldKind: "ore", unitVolume: 0.1,
      originalQuantity: QUANTITY, remainingQuantity: QUANTITY - 10,
      lastCargoCommit: "beltgen-debit" };
    debit = { rockID: rock.itemID, result: mining.commitCargoDepletion
      ? mining.commitCargoDepletion({ systemID: SYSTEM, resourceID: rock.itemID, commandID: "beltgen-debit", state, previousState: before })
      : null };
  }
  const stats = mining.getBeltGenerationHandoffStats();
  const stopAt = process.env.BELTGEN_STOP_AT;
  if (stopAt === "after-handoff") await new Promise(resolve => setImmediate(resolve));
  report({ phase: "first", types, debit, stats, after: mining.getBeltGenerationHandoffStats() });
  fs.writeSync(1, `INTERRUPT belt-generation ${stopAt}\n`);
  process.kill(process.pid, "SIGKILL");
})();
