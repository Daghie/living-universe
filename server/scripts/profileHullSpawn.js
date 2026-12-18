"use strict";

/**
 * HULL SPAWN COST PROFILER (headless) -- issue 16.
 *
 * The same spawn function has been measured at ~10 ms per hull and at
 * ~1,200 ms per hull (docs/FLEET-SCALE.md § The fifth run), and the tracked
 * section (`livingUniverse.materialize.spawn`) is one number for the whole
 * call. This script drives that path outside Living Universe and prints the
 * phase breakdown npcSpawnCost records, so the two costs can be told apart:
 * a cold first-of-its-kind, a cache that stopped hitting, or per-hull work.
 *
 * IT DRIVES THE REAL SPAWN PATH. Groups are the Living Universe's own spawn
 * groups, spawned through npcService.spawnNpcGroupInSystem with the same
 * options spawnAtAnchor passes (transient, nativeAmbient, no broadcast, no
 * initial behaviour tick). Nothing here is a stub; the scene insert, the
 * dogma-derived passive state and the wreck-type warm all run.
 *
 * WHAT IT DOES NOT MEASURE: the Living Universe side of spawnAtAnchor (cargo
 * overrides, arrival reservation, adoption) -- those phases only exist inside
 * the LU runtime, and are read from the live-world log instead. The anchor is a
 * coordinate descriptor, not a real station/gate Ball.
 *
 * Usage (from server/, with the world lane env -- the bench boots the real
 * runtime):
 *   node --env-file=tests/world.env scripts/profileHullSpawn.js \
 *     [--groups living_jita_police_patrol_rookie,living_jita_hauler_standard] \
 *     [--rounds 5] [--system 30000142] [--ticks-between 0] [--clear-between 0]
 *
 * Prints one row per call (group, round, ok, hulls, total ms, top phases) and
 * a per-group summary (min/median/max total and the median of each named
 * phase). Exits 0 on a completed run, 1 when a spawn failed.
 */

const path = require("path");

// The same gate preamble the world lane uses: set before any product require.
function defaultEnv(name, value) {
  if (process.env[name] === undefined || process.env[name] === "") {
    process.env[name] = value;
  }
}
defaultEnv("EVEJS_SPACE_RUNTIME_AUTOSTART", "0");
defaultEnv("EVEJS_SKIP_NPC_STARTUP", "1");
defaultEnv("EVEJS_LIVING_UNIVERSE_ENABLED", "false");
defaultEnv("EVEJS_LIVING_ECONOMY_ENABLED", "false");
defaultEnv("EVEJS_GAMESTORE_OWNER_ROLE", "world");
defaultEnv("EVEJS_PERSISTENCE_WORKER", "0");
defaultEnv("EVEJS_KILLMAIL_WORKER_POOL", "0");
defaultEnv("EVEJS_DISABLE_NPC_COLD_SCENE_SLEEP", "1");

const DEFAULT_SYSTEM_ID = 30_000_142; // Jita
const DEFAULT_GROUP_IDS = [
  "living_jita_shuttle_civilian",
  "living_jita_police_patrol_rookie",
  "living_jita_hauler_standard",
  "living_jita_police_patrol_command",
];

function parseArgs(argv) {
  const args = {
    system: DEFAULT_SYSTEM_ID,
    groups: DEFAULT_GROUP_IDS.slice(),
    rounds: 5,
    ticksBetween: 0,
    clearBetween: false,
    anchorDistanceMeters: 50_000,
    warm: false,
    bumpRevision: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--groups") {
      args.groups = String(value || "").split(",").map((part) => part.trim()).filter(Boolean);
      index += 1;
    } else if (flag === "--rounds") {
      args.rounds = Math.max(1, Number(value) || 1);
      index += 1;
    } else if (flag === "--system") {
      args.system = Number(value) || DEFAULT_SYSTEM_ID;
      index += 1;
    } else if (flag === "--ticks-between") {
      args.ticksBetween = Math.max(0, Number(value) || 0);
      index += 1;
    } else if (flag === "--clear-between") {
      args.clearBetween = true;
    } else if (flag === "--catalog-probe") {
      args.catalogProbe = true;
    } else if (flag === "--anchor-distance") {
      args.anchorDistanceMeters = Math.max(1_000, Number(value) || 50_000);
      index += 1;
    } else if (flag === "--warm") {
      args.warm = true;
    } else if (flag === "--bump-revision") {
      // Re-register a runtime NPC row source before every round-2+ spawn: the
      // player-corporation features do this whenever a member profile changes,
      // and it is the live pattern that re-coldens the catalog indexes.
      args.bumpRevision = true;
    }
  }
  return args;
}

function percentile(values, fraction) {
  if (!Array.isArray(values) || values.length === 0) {
    return 0;
  }
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

function median(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return 0;
  }
  const sorted = values.slice().sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function formatMs(ms) {
  return (Math.round(Number(ms) * 10) / 10).toFixed(1);
}

// Only the phases a reader needs to compare across calls; everything else is
// kept in the raw metrics but not printed.
const PHASE_ORDER = [
  "native.context", "native.plan", "native.profiles", "native.normalize",
  "native.entity", "native.validate", "native.spawnState", "native.identity",
  "native.record.entity", "native.record.modules", "native.record.cargo",
  "native.record.controller", "native.materialize", "native.spec",
  "native.scene", "native.present", "native.wreckWarm", "native.broadcast",
  "native.behaviorTick", "native.hull.max",
];

function formatPhases(breakdown) {
  const parts = [];
  for (const name of PHASE_ORDER) {
    const ms = breakdown && breakdown[name];
    if (ms !== undefined) {
      parts.push(`${name.replace(/^native\./, "")}=${formatMs(ms)}`);
    }
  }
  return parts.join(" ");
}

function residentMemoryAvailableMb() {
  try {
    const text = require("fs").readFileSync("/proc/meminfo", "utf8");
    const match = text.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    return match ? Math.floor(Number(match[1]) / 1024) : 0;
  } catch (error) {
    return 0;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const availableMb = residentMemoryAvailableMb();
  // Owner rule J1: never start a world job below 9.3 GB free for other software.
  // The slot runner enforces this too; this is the bench's own copy so a manual
  // run cannot skip it.
  if (availableMb > 0 && availableMb < 9_520) {
    console.error(`[hullspawn] refusing to start: MemAvailable ${availableMb} MB < 9520 MB`);
    process.exit(2);
  }

  console.log(`[hullspawn] system=${args.system} groups=${args.groups.join(",")} ` +
    `rounds=${args.rounds} ticksBetween=${args.ticksBetween} clearBetween=${args.clearBetween}`);

  const runtime = require(path.join(__dirname, "../src/space/runtime"));
  const npcService = require(path.join(__dirname, "../src/space/npc/npcService"));
  const npcSpawnCost = require(path.join(__dirname, "../src/space/npc/npcSpawnCost"));

  if (runtime._tickHandle) {
    clearInterval(runtime._tickHandle);
    runtime._tickHandle = null;
    console.log("[hullspawn] cleared the autostarted tick interval");
  }
  const scene = runtime.ensureScene(args.system);
  if (!scene) {
    console.error(`[hullspawn] could not ensure a scene for system ${args.system}`);
    process.exit(1);
  }
  // A headless scene never holds a session, and the runtime unloads an empty
  // scene 60 s after it emptied; keep the scene alive for the whole run.
  const collectionSchedule = runtime._emptySolarSystemCollectionSchedule;
  if (collectionSchedule) {
    collectionSchedule.nextSweepAtMs = Infinity;
  }
  console.log(`[hullspawn] scene ready: ${scene.dynamicEntities.size} dynamic entities`);

  // Which cold catalog build owns the first-spawn plan cost. Each list call is
  // the same path a spawn takes to that table; the first one to touch the
  // generated catalogs pays their build.
  if (args.catalogProbe) {
    const npcData = require(path.join(__dirname, "../src/space/npc/npcData"));
    const probe = (name, fn) => {
      const startedAtMs = performance.now();
      const rows = fn();
      console.log(`[hullspawn] catalog-probe ${name}: ${(performance.now() - startedAtMs).toFixed(1)} ms ` +
        `rows=${Array.isArray(rows) ? rows.length : "?"}`);
    };
    probe("profiles", () => npcData.listNpcProfiles());
    probe("loadouts", () => npcData.listNpcLoadouts());
    probe("behaviorProfiles", () => npcData.listNpcBehaviorProfiles());
    probe("spawnGroups", () => npcData.listNpcSpawnGroups());
    probe("lootTables", () => npcData.listNpcLootTables());
  }

  // The product's own boot warm, called here because this bench does not boot
  // the Living Universe module: it is the fix under measurement.
  if (args.warm) {
    const startedAtMs = performance.now();
    const warmed = require(path.join(__dirname, "../src/space/npc/npcSpawnCatalogWarm"))
      .warmNpcSpawnCatalogs();
    console.log(`[hullspawn] warm: total=${warmed.totalMs} ms ` +
      `(${(performance.now() - startedAtMs).toFixed(1)} ms wall)`);
  }
  const anchorDescriptor = {
    kind: "coordinates",
    name: "HullSpawnProfilerAnchor",
    position: { x: args.anchorDistanceMeters, y: 0, z: 0 },
  };
  const rows = [];
  let failed = 0;
  for (let round = 1; round <= args.rounds; round += 1) {
    for (const groupID of args.groups) {
      if (args.clearBetween) {
        // Simulate the cold-cache hypothesis: drop the parsed dogma table and
        // the dogma static-data memo before the call, as a skill refresh does.
        require(path.join(__dirname, "../src/services/_shared/referenceData"))
          .clearReferenceCache();
        require(path.join(__dirname, "../src/services/dogma/evaluator/staticData"))
          .clearRuntimeDogmaStaticData();
      }
      if (args.bumpRevision && round > 1) {
        const registry = require(path.join(__dirname, "../src/space/npc/governance/npcCatalogRegistry"));
        const bumped = registry.registerRuntimeNpcRowSource({ key: "perf16-bump", getRows: () => [] });
        console.log(`[hullspawn] revision bump before round=${round}: ${JSON.stringify(bumped)}`);
      }
      const startedAtMs = performance.now();
      const result = npcService.spawnNpcGroupInSystem(args.system, {
        spawnGroupQuery: groupID,
        entityType: "npc",
        transient: true,
        runtimeKind: "nativeAmbient",
        anchorDescriptor,
        distanceFromSurfaceMeters: 8_000,
        spreadMeters: 1_200,
        formationSpacingMeters: 1_500,
        broadcast: false,
        skipInitialBehaviorTick: true,
      });
      const wallMs = performance.now() - startedAtMs;
      const metrics = npcSpawnCost.getMetrics();
      const breakdown = metrics.lastBreakdown || {};
      const hulls = result && result.success && result.data && Array.isArray(result.data.spawned)
        ? result.data.spawned.length
        : 0;
      if (!result || result.success !== true) {
        failed += 1;
      }
      rows.push({ groupID, round, ok: Boolean(result && result.success), hulls, wallMs, breakdown });
      console.log(
        `[hullspawn] round=${round} group=${groupID} ok=${Boolean(result && result.success)} ` +
        `hulls=${hulls} wall=${formatMs(wallMs)} ms ` +
        `${result && result.success !== true ? `error=${result && result.errorMsg || "unknown"} ` : ""}` +
        `| ${formatPhases(breakdown)}`,
      );
      if (args.ticksBetween > 0) {
        for (let tick = 0; tick < args.ticksBetween; tick += 1) {
          runtime.tick();
        }
      }
    }
  }

  console.log("[hullspawn] summary (median of this run's calls; max is the slow class if any)");
  for (const groupID of args.groups) {
    const groupRows = rows.filter((row) => row.groupID === groupID);
    if (groupRows.length === 0) {
      continue;
    }
    const totals = groupRows.map((row) => row.wallMs);
    console.log(
      `[hullspawn] group=${groupID} calls=${groupRows.length} ` +
      `min=${formatMs(Math.min(...totals))} median=${formatMs(median(totals))} ` +
      `p95=${formatMs(percentile(totals, 0.95))} max=${formatMs(Math.max(...totals))} ms`,
    );
    const phaseNames = new Set();
    for (const row of groupRows) {
      for (const name of Object.keys(row.breakdown)) {
        phaseNames.add(name);
      }
    }
    const lines = [];
    for (const name of PHASE_ORDER) {
      if (!phaseNames.has(name)) {
        continue;
      }
      const values = groupRows.map((row) => row.breakdown[name] || 0);
      lines.push(`${name}=${formatMs(median(values))}`);
    }
    console.log(`[hullspawn]   median phases: ${lines.join(" ")}`);
  }
  console.log(`[hullspawn] HULLSPAWN-DONE failed=${failed} calls=${rows.length}`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
