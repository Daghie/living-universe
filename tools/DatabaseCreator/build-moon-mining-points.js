"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { MOON_MINING_BEACON_ID_BASE, calculateMoonMiningPointContentHash, isMinableSystem } =
  require("../../server/src/services/structure/moonMiningPointAuthority");

async function buildMoonMiningPoints(authority, clientRecords) {
  const systems = new Map(authority.solarSystems.map((system) => [system.solarSystemID, system]));
  const moons = new Map(authority.celestials.filter((moon) => moon.groupID === 8).map((moon) => [moon.itemID, moon]));
  const points = [];
  const seen = new Set();
  const project = (line) => {
    if (!line.trim()) return;
    const system = JSON.parse(line);
    const worldSystem = systems.get(system._key);
    assert.ok(worldSystem, `Client moon beacons reference missing system ${system._key}`);
    if (!isMinableSystem(worldSystem)) return;
    for (const planet of Object.values(system.planets || {})) {
      for (const [key, moon] of Object.entries(planet.moons || {})) {
        if (!moon.miningBeacon) continue;
        const moonID = Number(key);
        const worldMoon = moons.get(moonID);
        assert.ok(worldMoon && worldMoon.solarSystemID === system._key && !seen.has(moonID),
          `Client mining beacon references invalid or repeated moon ${moonID}`);
        seen.add(moonID);
        const vector = moon.miningBeacon.position;
        assert.ok(Array.isArray(vector) && vector.length === 3 && vector.every(Number.isFinite),
          `Invalid client mining beacon position for moon ${moonID}`);
        const position = Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, vector[i]]));
        const distanceFromMoon = Math.hypot(...["x", "y", "z"].map((axis) => position[axis] - worldMoon.position[axis]));
        points.push({ moonID, solarSystemID: system._key, beaconID: MOON_MINING_BEACON_ID_BASE + moonID,
          position, distanceFromMoon });
      }
    }
  };
  let pending = "";
  for await (const chunk of fs.createReadStream(path.join(clientRecords, "solarsystemcontent.jsonl"), { encoding: "utf8" })) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    lines.forEach(project);
  }
  project(pending);
  points.sort((a, b) => a.moonID - b.moonID);
  assert.ok(points.length, "No eligible moon mining beacons in the installed client records");
  const resource = JSON.parse(fs.readFileSync(path.join(clientRecords, "resources.json"), "utf8")).solarsystemcontent;
  return { schemaVersion: 1, datasetVersion: `evejs-client-moon-mining-points-${authority.sdeMeta.buildNumber}-v1`,
    sourceBuild: authority.sdeMeta.buildNumber, source: { provider: "Installed client moon mining beacons",
      resource, sourceTables: ["mapMoons.jsonl", "mapSolarSystems.jsonl"] },
    count: points.length, contentHash: calculateMoonMiningPointContentHash(points), points };
}

module.exports = { buildMoonMiningPoints };
