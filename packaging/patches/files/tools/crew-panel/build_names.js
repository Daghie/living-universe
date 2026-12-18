"use strict";

/**
 * Build the crew panel's name cache.
 *
 * Dumps every place and hull the server knows about into a compact JSON file,
 * so the panel can turn `currentSystemID` / `homeStationID` into "Jita" and
 * "Jita IV - Moon 4 - Caldari Navy Assembly Plant" without opening the SDE
 * itself. Composing station names from raw SDE JSONL would mean parsing
 * mapMoons.jsonl (213 MB) and mapPlanets.jsonl (49 MB) on every start;
 * server/src/space/worldData.js has already done that work.
 *
 * Belts and stargates are here for the bots tab, which reads a miner's
 * `miningManifest.beltID` and a gate camp's `roamingGateID` and would otherwise
 * print bare item IDs. Hull names come from types.jsonl because Living Universe
 * never resolves one: getActorShipDisplayName() builds "Amarr Constructions
 * Mining Vessel" for the client overview and the actor record carries only a
 * `shipTypeID`.
 *
 * Run once per client build. The output is regenerable and not source.
 *
 *   node build_names.js names.json
 *
 * Written to a file rather than stdout because worldData logs its load banner
 * to stdout and would corrupt a piped JSON stream.
 */

const fs = require("fs");
const path = require("path");

const TREE_ROOT = path.join(__dirname, "..", "..");
const SDE_ROOT = path.join(TREE_ROOT, "_local", "sde");

const worldData = require(path.join(TREE_ROOT, "server", "src", "space", "worldData"));

/**
 * Newest `eve-online-static-data-<build>-jsonl` directory under _local/sde,
 * matching how the server discovers the SDE (see wreckRadius.js).
 */
function resolveSdeDirectory() {
  try {
    return fs.readdirSync(SDE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^eve-online-static-data-\d+-jsonl$/i.test(entry.name))
      .map((entry) => path.join(SDE_ROOT, entry.name))
      .sort((left, right) => right.localeCompare(left))[0] || null;
  } catch (error) {
    return null;
  }
}

/**
 * `_key` -> `name.en` out of one SDE JSONL file.
 *
 * Returns an empty map when the SDE is not present. Every caller treats its
 * result as supplementary, so a missing file costs labels rather than the
 * cache.
 */
function loadJsonlNames(fileName) {
  const sdeDirectory = resolveSdeDirectory();
  if (!sdeDirectory) return {};
  const filePath = path.join(sdeDirectory, fileName);
  if (!fs.existsSync(filePath)) return {};

  const names = {};
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      const name = record && record.name && record.name.en;
      if (record && record._key && name) names[record._key] = name;
    } catch (error) {
      // A malformed line costs one name, not the cache.
    }
  }
  return names;
}

/**
 * regionID -> name, straight from mapRegions.jsonl (0.4 MB).
 *
 * worldData only exposes regionName on station records, so systems with no NPC
 * station -- all of wormhole space, much of null -- would otherwise show no
 * region at all.
 */
function loadRegionNames() {
  return loadJsonlNames("mapRegions.jsonl");
}

/**
 * typeID -> hull name, from the movement-attribute table worldData already
 * builds. Every entry in it carries a `typeName`, so this needs no SDE parsing
 * and no second name source to disagree with.
 *
 * Anything with a mass is in here, which means a few stargate and asteroid-belt
 * types come along. Harmless: the panel only ever looks up an actor's
 * `shipTypeID`. What it keeps out is the other ~40,000 types -- ammo, minerals,
 * blueprints -- that a cache loaded on every start does not need.
 */
function loadShipTypeNames() {
  const movement = worldData.ensureLoaded().movementByTypeId;
  const hulls = {};
  for (const [typeID, attributes] of movement) {
    if (attributes && attributes.typeName) hulls[typeID] = attributes.typeName;
  }
  return hulls;
}

function main() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    process.stderr.write("usage: node build_names.js <output.json>\n");
    process.exit(2);
  }

  if (typeof worldData.ensureLoaded === "function") {
    worldData.ensureLoaded();
  }

  const regionNames = loadRegionNames();
  const stations = {};
  for (const station of worldData.getStations() || []) {
    if (!station || !station.stationID) continue;
    // Station records carry regionName directly; keep it as a fallback for
    // anything mapRegions.jsonl did not supply.
    if (station.regionID && station.regionName && !regionNames[station.regionID]) {
      regionNames[station.regionID] = station.regionName;
    }
    stations[station.stationID] = {
      name: station.stationName || station.itemName || null,
      systemID: station.solarSystemID || 0,
    };
  }

  const systems = {};
  for (const system of worldData.getSolarSystems() || []) {
    if (!system || !system.solarSystemID) continue;
    systems[system.solarSystemID] = {
      name: system.solarSystemName || null,
      region: regionNames[system.regionID] || null,
      security: typeof system.security === "number"
        ? Number(system.security.toFixed(2))
        : null,
    };
  }

  // Belts and gates are flat ID -> name: the bots tab has the system from the
  // flight record already, so it needs no location back-reference.
  const belts = {};
  const gates = {};
  for (const systemID of Object.keys(systems)) {
    for (const belt of worldData.getAsteroidBeltsForSystem(Number(systemID)) || []) {
      if (belt && belt.itemID && belt.itemName) belts[belt.itemID] = belt.itemName;
    }
    for (const gate of worldData.getStargatesForSystem(Number(systemID)) || []) {
      if (gate && gate.itemID && gate.itemName) gates[gate.itemID] = gate.itemName;
    }
  }

  const hulls = loadShipTypeNames();

  const payload = {
    generatedAtMs: Date.now(),
    systems,
    stations,
    belts,
    gates,
    hulls,
  };

  fs.writeFileSync(outputPath, JSON.stringify(payload), "utf8");
  process.stderr.write(
    "wrote " + outputPath + ": " +
    Object.keys(systems).length + " systems, " +
    Object.keys(stations).length + " stations, " +
    Object.keys(belts).length + " belts, " +
    Object.keys(gates).length + " gates, " +
    Object.keys(hulls).length + " hulls\n",
  );
}

main();
