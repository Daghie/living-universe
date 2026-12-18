"use strict";

/**
 * Build LU-Monitor's star map.
 *
 * Dumps every gated solar system's position and every stargate pair into one
 * compact JSON file, so the Map tab can draw New Eden without the SDE or the
 * game server. 5,485 systems and 6,989 jumps come out at roughly 270 KB.
 *
 * **The layout is CCP's, not ours.** `mapSolarSystems.jsonl` carries a
 * `position2D` beside the real 3D `position`, and it is the schematic layout the
 * client's own 2D star map uses: already flattened, already spread so stars do
 * not sit on top of each other. Projecting the 3D positions ourselves -- drop
 * the Y axis, which is what every third-party map did before this field existed
 * -- means reinventing that spreading badly. Measured on this SDE, `position2D`
 * puts all 5,485 systems on distinct pixels at a grid as coarse as 1000 x 1158,
 * so no jitter, no force-directed relaxation and no hand tuning is needed at any
 * zoom the panel offers.
 *
 * Three deliberate shapes in the output:
 *
 * - **Coordinates are integers in screen convention** -- X right, Y *down*,
 *   scaled so X spans 0..10000 and Y keeps the cluster's true aspect. The flip
 *   lives here rather than in the renderer because this file exists only to be
 *   drawn, and a consumer that forgets it gets a mirrored New Eden that still
 *   looks plausible. `width`/`height` say what the numbers span.
 * - **Edges index into `systems`, not systemIDs.** Two small integers per jump
 *   instead of two nine-digit ones, which is most of why the file is 270 KB.
 * - **No names.** `panel.js` already owns the one name cache, and a map that
 *   carried its own copy would be a second place for "Jita" to be spelled.
 *
 * Systems with no `position2D` are not on the map and are counted rather than
 * dropped silently: on this SDE that is 3,005 of 8,490, all of wormhole and
 * abyssal space, and they have no stargates either. They are genuinely off the
 * gate network, and a map claiming 8,490 stars would be lying about a third of
 * them.
 *
 * Run once per SDE build. The output is regenerable and not source.
 *
 *   node build_map.js map.json
 */

const fs = require("node:fs");

const { eachJsonlRecord, resolveSdeDirectory, sdeBuildNumber } = require("./sde.js");

// X span of the normalized grid. Y is scaled by the same factor, so the aspect
// survives and the renderer needs one scale rather than two.
const GRID_WIDTH = 10000;

function toInt(value, fallback = 0) {
  const number = typeof value === "number" ? Math.trunc(value) : parseInt(value, 10);
  return Number.isFinite(number) ? number : fallback;
}

/**
 * Every solar system that has a schematic position, plus a count of those that
 * do not.
 *
 * Security is rounded to two places and kept as a number, matching what
 * `build_names.js` writes, so the two caches cannot disagree about whether a
 * system is highsec.
 */
function readSystems(sdeDirectory) {
  const systems = [];
  let offNetwork = 0;
  let total = 0;

  eachJsonlRecord(sdeDirectory, "mapSolarSystems.jsonl", (record) => {
    total += 1;
    const position = record && record.position2D;
    if (!position || typeof position.x !== "number" || typeof position.y !== "number") {
      offNetwork += 1;
      return;
    }
    systems.push({
      systemID: toInt(record._key),
      x: position.x,
      y: position.y,
      security: Math.round(toInt(Math.round((record.securityStatus || 0) * 100))) / 100,
      regionID: toInt(record.regionID),
      constellationID: toInt(record.constellationID),
      // Not drawn. It is the one field the corridor authority's exclusion rules consult that
      // neither the positions nor the security status can stand in for, and without it the
      // Author tab would offer a system the server will refuse. 0 where the SDE names none.
      factionID: toInt(record.factionID),
    });
  });

  // Sorted by ID so a rebuild against the same SDE produces byte-identical
  // output: JSONL order is CCP's and has changed between builds, and a cache
  // that reshuffles for no reason makes every regeneration look like a change.
  systems.sort((left, right) => left.systemID - right.systemID);
  return { systems, offNetwork, total };
}

/**
 * One entry per gate *pair*, not per gate.
 *
 * `mapStargates.jsonl` holds both ends of every connection -- 13,978 of them
 * here -- and a map drawing each would draw every line twice, at double opacity
 * and double cost. Keyed on the sorted pair rather than the direction, the same
 * dedupe `summarizeRoutes` does for two-way gate legs.
 */
function readJumps(sdeDirectory) {
  const seen = new Set();
  const jumps = [];
  let ends = 0;

  eachJsonlRecord(sdeDirectory, "mapStargates.jsonl", (record) => {
    ends += 1;
    const from = toInt(record && record.solarSystemID);
    const to = toInt(record && record.destination && record.destination.solarSystemID);
    if (!from || !to || from === to) return;
    const key = from < to ? `${from}:${to}` : `${to}:${from}`;
    if (seen.has(key)) return;
    seen.add(key);
    jumps.push([from, to]);
  });

  return { jumps, ends };
}

/**
 * Normalize to the integer grid, in screen convention.
 *
 * The bounding box is computed over the systems that *are* on the map, so the
 * empty space wormhole systems would have occupied costs no margin.
 */
function project(systems) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const system of systems) {
    minX = Math.min(minX, system.x);
    maxX = Math.max(maxX, system.x);
    minY = Math.min(minY, system.y);
    maxY = Math.max(maxY, system.y);
  }

  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const scale = GRID_WIDTH / spanX;
  const height = Math.round(spanY * scale);

  for (const system of systems) {
    system.gridX = Math.round((system.x - minX) * scale);
    // Y is flipped: the SDE's Y grows upward, a canvas's grows downward.
    system.gridY = height - Math.round((system.y - minY) * scale);
  }

  return { width: GRID_WIDTH, height };
}

/**
 * Region and constellation label anchors, as the centroid of their members.
 *
 * `mapRegions.jsonl` and `mapConstellations.jsonl` carry a 3D `position` and no
 * `position2D`, so their own coordinates cannot be mixed with the systems' --
 * a label placed from the 3D centroid lands somewhere the schematic layout never
 * put that region. The mean of the members is in the right space by
 * construction.
 */
function groupCentroids(systems, key) {
  const sums = new Map();
  for (const system of systems) {
    const id = system[key];
    if (!id) continue;
    const sum = sums.get(id) || { x: 0, y: 0, count: 0 };
    sum.x += system.gridX;
    sum.y += system.gridY;
    sum.count += 1;
    sums.set(id, sum);
  }
  return Array.from(sums.entries())
    .sort((left, right) => left[0] - right[0])
    .map(([id, sum]) => [
      id,
      Math.round(sum.x / sum.count),
      Math.round(sum.y / sum.count),
      sum.count,
    ]);
}

/**
 * The whole payload. Exported so `map.test.js` can build one from a fixture SDE
 * rather than the 8.5 MB real thing.
 */
function buildMap(sdeDirectory) {
  const { systems, offNetwork, total } = readSystems(sdeDirectory);
  const { jumps, ends } = readJumps(sdeDirectory);
  const { width, height } = project(systems);

  const indexBySystemID = new Map(systems.map((system, index) => [system.systemID, index]));
  const edges = [];
  let danglingJumps = 0;
  for (const [from, to] of jumps) {
    const left = indexBySystemID.get(from);
    const right = indexBySystemID.get(to);
    // A gate naming a system with no schematic position cannot be drawn. There
    // are none on this SDE; counting them means a future build that introduces
    // one says so instead of quietly dropping a connection.
    if (left === undefined || right === undefined) {
      danglingJumps += 1;
      continue;
    }
    edges.push([left, right]);
  }

  return {
    generatedAtMs: Date.now(),
    sdeBuild: sdeBuildNumber(sdeDirectory),
    width,
    height,
    // [systemID, x, y, security, regionID, constellationID, factionID], indexed by `edges`.
    // factionID was appended rather than inserted: a map.json built before it existed is still
    // a map.json, and every reader treats an absent seventh field as "no faction recorded".
    systems: systems.map((system) => [
      system.systemID,
      system.gridX,
      system.gridY,
      system.security,
      system.regionID,
      system.constellationID,
      system.factionID,
    ]),
    edges,
    regions: groupCentroids(systems, "regionID"),
    constellations: groupCentroids(systems, "constellationID"),
    counts: {
      systemsOnMap: systems.length,
      systemsInSde: total,
      offNetwork,
      stargateEnds: ends,
      jumps: edges.length,
      danglingJumps,
    },
  };
}

function main() {
  const outputPath = process.argv[2];
  if (!outputPath) {
    process.stderr.write("usage: node build_map.js <output.json>\n");
    process.exit(2);
  }

  const sdeDirectory = resolveSdeDirectory();
  if (!sdeDirectory) {
    process.stderr.write(
      "no SDE under _local/sde. The map is built from CCP's static data export; " +
      "see docs/SHIP-DOCTRINES.md for how to generate it.\n",
    );
    process.exit(1);
  }

  const payload = buildMap(sdeDirectory);
  if (!payload.counts.systemsOnMap) {
    process.stderr.write(
      `no solar systems with a position2D in ${sdeDirectory}. This SDE build is ` +
      "either incomplete or predates the field; the map cannot be built from it.\n",
    );
    process.exit(1);
  }

  fs.writeFileSync(outputPath, JSON.stringify(payload), "utf8");
  const counts = payload.counts;
  process.stderr.write(
    `wrote ${outputPath} from SDE ${payload.sdeBuild}: ` +
    `${counts.systemsOnMap} systems, ${counts.jumps} jumps, ` +
    `${payload.regions.length} regions, ` +
    `${counts.offNetwork} systems off the gate network\n`,
  );
  if (counts.danglingJumps) {
    process.stderr.write(
      `warning: ${counts.danglingJumps} jumps name a system with no position2D ` +
      "and are not drawn\n",
    );
  }
}

if (require.main === module) main();

module.exports = { GRID_WIDTH, buildMap, groupCentroids, project, readJumps, readSystems };
