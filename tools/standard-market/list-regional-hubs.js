#!/usr/bin/env node
"use strict";

// Writes the LU economy catalog's regional hubs (one per economy region, catalog.REGIONAL_HUBS) into a
// Standard Market data file's "stations" list, so the owner-approved "all regional hubs" is a reviewed,
// fixed list rather than something computed at install time.
//
//   node tools/standard-market/list-regional-hubs.js tools/standard-market/v2-citadel-cores.json [--write]
//
// It reads only the static reference data (_local/gameStore/data, DatabaseCreator output) through a
// throwaway scratch store - the same isolation the test lanes use - so no world or market database is
// opened. Without --write it prints the list.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");

function regionalHubs() {
  process.env.EVEJS_TEST_WORLD = "1";
  require(path.join(ROOT, "server/tests/helpers/isolatedGameStore"));
  const reference = require(path.join(ROOT, "server/tests/helpers/referenceData")).linkWorldData();
  if (!reference.available) throw Error(`no static reference data: ${reference.reason}`);
  const catalog = require(path.join(ROOT, "server/src/space/npc/ambientTraffic/livingEconomyCatalog"));
  return catalog.REGIONAL_HUBS.map(hub => ({ stationID: Number(hub.stationID), name: String(hub.name || hub.stationName || ""),
    regionID: Number(hub.regionID), regionName: String(hub.regionName || "") }));
}

function main(argv) {
  const file = argv.find(arg => !arg.startsWith("--"));
  if (!file) { console.error("usage: node tools/standard-market/list-regional-hubs.js <lines.json> [--write]"); return 2; }
  const hubs = regionalHubs();
  for (const hub of hubs) console.log(`${hub.stationID}  ${hub.regionName}  ${hub.name}`);
  console.log(`${hubs.length} regional hub(s)`);
  if (argv.includes("--write")) {
    const spec = JSON.parse(fs.readFileSync(file, "utf8"));
    spec.stations = hubs;
    fs.writeFileSync(file, JSON.stringify(spec, null, 2) + "\n");
    console.log(`written: ${file}`);
  }
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
  // The scratch store cleans itself up on exit.
}

module.exports = { regionalHubs };
