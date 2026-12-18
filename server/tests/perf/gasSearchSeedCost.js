"use strict";

// #577 cost measure (not a lane test): what one gas crew's whole search costs the
// world. A search surveys each system within 5 jumps of home, one per survey (about
// 40 s each, at most industrialHirelingsMaxJobsPerPass crews stepped per 5 s pass),
// and each survey wakes the system's universe sites as a pilot's entry would
// (ensureSystemUniversePersistentSites). This walks every system of the biggest
// 5-jump highsec area on the real map, wakes each once (a first search from a quiet
// region) and once more (a crew ordered again re-surveys), and reports per-wake time,
// instances created, and bytes added on disk after a flush.
//
// Run: node --test server/tests/perf/gasSearchSeedCost.js   (needs linked world data)

const isolation = require("../helpers/testEnv")();
const reference = require("../helpers/referenceData");
const linked = reference.linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const MAX_JUMPS = 5;

function dirBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(file);
    else if (entry.isFile()) total += fs.statSync(file).size;
  }
  return total;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0;
}

test("gas search: wake cost of every system in the biggest 5-jump highsec area", {
  skip: linked.available ? false : linked.reason,
}, (t) => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
  require("../../src/contentPacks/contentPackManager").installContentPack(
    path.join(__dirname, "../../../content-packs/evejs-gas-sites-1.2.1.json"), { engineVersion: "0.12.9" });
  const worldData = require("../../src/space/worldData");
  const bands = require("../../src/space/securityBands");
  const dungeon = require("../../src/services/dungeon/dungeonRuntime");
  const universe = require("../../src/services/dungeon/dungeonUniverseRuntime");
  const gasSites = require("../../src/_secondary/gasSites");
  const gameStore = require("../../src/gameStore");

  const highsec = new Set(worldData.getSolarSystems()
    .filter((system) => bands.classifySystem(system) === "highsec").map((system) => system.solarSystemID));
  const neighbours = (id) => (worldData.getStargatesForSystem(id) || [])
    .map((gate) => Number(gate.destinationSolarSystemID)).filter((next) => highsec.has(next));
  function area(home) {
    const seen = new Set([home]);
    let ring = [home];
    for (let jump = 0; jump < MAX_JUMPS; jump += 1) {
      const next = [];
      for (const id of ring) for (const n of neighbours(id)) if (!seen.has(n)) { seen.add(n); next.push(n); }
      ring = next;
    }
    return [...seen];
  }
  let home = 0;
  let systems = [];
  for (const id of highsec) {
    const reach = area(id);
    if (reach.length > systems.length) { home = id; systems = reach; }
  }
  assert.ok(systems.length > 50, "a large highsec area");

  gameStore.flushAllSync();
  const bytesBefore = dirBytes(isolation.storeRoot);
  const instancesBefore = systems.reduce((sum, id) => sum + dungeon.listInstancesBySystem(id).length, 0);
  function walk(label, nowMs) {
    const wakeMs = [];
    const findMs = [];
    let gasFound = 0;
    for (const id of systems) {
      const t0 = process.hrtime.bigint();
      universe.ensureSystemUniversePersistentSites(id, { nowMs, reason: "hireling-gas-survey" });
      const t1 = process.hrtime.bigint();
      gasFound += (gasSites.findGasSites(id) || []).length;
      const t2 = process.hrtime.bigint();
      wakeMs.push(Number(t1 - t0) / 1e6);
      findMs.push(Number(t2 - t1) / 1e6);
    }
    const sum = (list) => list.reduce((a, b) => a + b, 0);
    const row = {
      label, systems: systems.length,
      wakeMs: { total: +sum(wakeMs).toFixed(1), p50: +percentile(wakeMs, 0.5).toFixed(2),
        p95: +percentile(wakeMs, 0.95).toFixed(2), max: +Math.max(...wakeMs).toFixed(2),
        // The first wake also loads the site templates once per process.
        first: +wakeMs[0].toFixed(2), maxAfterFirst: +Math.max(...wakeMs.slice(1)).toFixed(2),
        over50ms: wakeMs.filter((value) => value > 50).length },
      findMs: { total: +sum(findMs).toFixed(1), max: +Math.max(...findMs).toFixed(2) },
      gasSitesSeen: gasFound,
    };
    t.diagnostic(JSON.stringify(row));
    return row;
  }
  const now = Date.now();
  const first = walk("first search (quiet region)", now);
  const instancesAfter = systems.reduce((sum, id) => sum + dungeon.listInstancesBySystem(id).length, 0);
  const t0 = process.hrtime.bigint();
  gameStore.flushAllSync();
  const flushMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const bytesAfter = dirBytes(isolation.storeRoot);
  const again = walk("second search (re-survey, 10 min later)", now + 600_000);
  const instancesAgain = systems.reduce((sum, id) => sum + dungeon.listInstancesBySystem(id).length, 0);
  const summary = {
    home, systems: systems.length,
    instancesCreated: instancesAfter - instancesBefore,
    instancesPerSystem: +((instancesAfter - instancesBefore) / systems.length).toFixed(1),
    bytesAddedAfterFlush: bytesAfter - bytesBefore,
    flushMs: +flushMs.toFixed(1),
    reSurveyInstancesCreated: instancesAgain - instancesAfter,
    worstPassMs: +(4 * first.wakeMs.maxAfterFirst + 4 * first.findMs.max).toFixed(1),
  };
  t.diagnostic(JSON.stringify(summary));
  assert.ok(first.systems === again.systems);
});
