"use strict";

// Issue 16: build the NPC spawn catalogs and the native store collections once,
// while the world is starting, instead of inside the first tick that spawns a
// hull. Measured on a fresh process (profileHullSpawn bench, 8 Dec 2026): the
// first hull spawn spent 5,588 ms in `native.plan` -- the cold build of the NPC
// tables and their generated doctrine catalogs -- and 104 ms in `native.spec`
// on the first hull. Spawns after that cost 4-20 ms per hull.
//
// The build is synchronous and cannot be sliced, so it runs from the Living
// Universe start-up (prepareStartup): the population is not up yet, no player
// can be connected, and the cost is paid once per process instead of on the
// first observed flight that materialises. Idempotent; never throws (a table
// that fails to read keeps npcData's empty fallback).

const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));
const npcData = require(path.join(__dirname, "./npcData"));
const nativeNpcStore = require(path.join(__dirname, "./nativeNpcStore"));
const npcShipLivery = require(path.join(__dirname, "./npcShipLivery"));

let warmed = false;

function largestEntry(...groups) {
  let name = "";
  let ms = -1;
  for (const group of groups) {
    for (const [key, value] of Object.entries(group || {})) {
      if (value && value.ms > ms) {
        ms = value.ms;
        name = key;
      }
    }
  }
  return ms >= 0 ? `${name}=${ms} ms` : "nothing";
}

function warmNpcSpawnCatalogs() {
  if (warmed) {
    return {};
  }
  const startedAtMs = performance.now();
  let catalogs;
  let collections;
  try {
    catalogs = npcData.warmNpcCatalogTables();
    collections = nativeNpcStore.warmNativeCollections();
    // The hull livery catalog: the first native.spec otherwise paid its
    // readCatalog inside a tick (112 ms measured on a first spawn).
    const liveryStartedAtMs = performance.now();
    const liveryRows = npcShipLivery.warmLiveryMaterialSetIDs();
    collections.livery = {
      ms: Math.round((performance.now() - liveryStartedAtMs) * 10) / 10,
      rows: liveryRows,
    };
  } catch (error) {
    // Boot must never fail on a warm: the first spawn keeps the cold path it
    // has always had, and the error says so once.
    log.warn(`[LivingUniverse] NPC spawn catalog warm failed: ${error && error.message}`);
    return {};
  }
  const totalMs = Math.round((performance.now() - startedAtMs) * 10) / 10;
  warmed = true;
  log.info(
    `[LivingUniverse] NPC spawn catalogs warmed in ${totalMs} ms ` +
    `(${Object.keys(catalogs).length} tables, ${Object.keys(collections).length} collections; ` +
    `largest ${largestEntry(catalogs, collections)})`,
  );
  return { totalMs, catalogs, collections };
}

module.exports = { warmNpcSpawnCatalogs };
