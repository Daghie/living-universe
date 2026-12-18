"use strict";
// Derived geography only. Reads the immutable target SDE; never writes a game store.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const EMPIRES = new Set([500001, 500002, 500003, 500004]);
function build(directory) {
  const hashes = {};
  function read(name) {
    const bytes = fs.readFileSync(path.join(directory, `${name}.jsonl`));
    hashes[name] = crypto.createHash("sha256").update(bytes).digest("hex");
    return bytes.toString("utf8").trim().split(/\r?\n/).map(JSON.parse);
  }
  if (!read("_sde").some(r => r.buildNumber === 3396210)) throw new Error("Expected build 3396210 SDE");
  const regions = new Map(read("mapRegions").map(r => [r._key, r]));
  const constellations = new Map(read("mapConstellations").map(r => [r._key, r]));
  const systems = [], excluded = [], counts = {};
  for (const system of read("mapSolarSystems").sort((a, b) => a._key - b._key)) {
    const region = regions.get(system.regionID) || {};
    const constellation = constellations.get(system.constellationID) || {};
    const factionID = system.factionID ?? constellation.factionID ?? region.factionID ?? 0;
    if (!EMPIRES.has(factionID)) continue;
    const inheritedFrom = system.factionID != null ? "system" : constellation.factionID != null ? "constellation" : "region";
    // SDE also uses wormholeClassID 7/8/9 for ordinary high/low/null space.
    const spaceClass = system.wormholeClassID ?? constellation.wormholeClassID ?? region.wormholeClassID;
    const special = system.regionID >= 10001000 || (spaceClass != null && ![7, 8, 9].includes(spaceClass)) ||
      [10000004, 10000017, 10000019].includes(system.regionID);
    if (special) {
      excluded.push({ solarSystemID: system._key, name: system.name.en, regionID: system.regionID,
        regionName: region.name?.en, factionID, reason: "Special space excluded" });
      continue;
    }
    systems.push([system._key, factionID, system.regionID, inheritedFrom]);
    counts[factionID] = (counts[factionID] || 0) + 1;
  }
  return { build: 3396210, revision: 1, columns: ["solarSystemID", "factionID", "regionID", "inheritedFrom"],
    sourceHashes: hashes, counts, excluded, systems };
}
if (require.main === module) {
  const data = build(process.argv[2]);
  const output = process.argv[3] || path.join(__dirname, "../server/src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
  // One tuple per line keeps a regenerated map reviewable.
  const tuples = data.systems;
  delete data.systems;
  fs.writeFileSync(output, JSON.stringify(data, null, 2).slice(0, -2) + ',\n  "systems": [\n' +
    tuples.map(row => `    ${JSON.stringify(row)}`).join(',\n') + '\n  ]\n}\n');
  console.log(JSON.stringify({ output, counts: data.counts, excluded: data.excluded.length }));
}
module.exports = { build };
