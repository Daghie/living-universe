"use strict";

// PERF24 PROBE -- window cost of mv.entityLoop in a staged NPC fleet fight.
//
// Issue #24: in a real fleet fight mv.entityLoop owns two thirds of the tick
// and swings 2.5x between consecutive 10 s windows. The live server reads that
// off the [TickProfile] log; this probe stages the same shape headlessly on a
// throwaway store and prints the same window table, so the fix can be iterated
// without booting a 10k world.
//
// The fight is the `/npctest2 N` FFA shape (real NPC controllers, real fitted
// modules cycling through entity.activeModuleEffects, real scene tick). The
// scene is ticked directly with a virtual 100 ms clock, exactly like
// npcScenarioDriver.step(), because a scene with no sessions sleeps under the
// runtime and would produce no scene ticks at all.
//
// Run:
//   node tools/with-scratch-store.js --world \
//     server/scripts/perf24EntityLoopProbe.js -- --bots 100 --ticks 1500
//
// Prints one line per window, a JSON block, and PERF24-PROBE-DONE.

// The entityLoop sub-rows are profile-gated (EVEJS_TICK_PROFILE); the runtime
// reads the switch at load, so it has to be set before any product require.
process.env.EVEJS_TICK_PROFILE = "1";

const hrtime = process.hrtime.bigint;

function parseArgs(argv) {
  const args = { bots: 100, ticks: 1500, warmup: 100, windowTicks: 100, stepMs: 100, systemID: 30000142 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--bots") { args.bots = Number(value); index += 1; }
    else if (flag === "--ticks") { args.ticks = Number(value); index += 1; }
    else if (flag === "--warmup") { args.warmup = Number(value); index += 1; }
    else if (flag === "--window") { args.windowTicks = Number(value); index += 1; }
    else if (flag === "--system") { args.systemID = Number(value); index += 1; }
  }
  return args;
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function round(value, digits = 3) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function percentile(values, fraction) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(fraction * sorted.length)));
  return sorted[index];
}

function tickStats(values) {
  return {
    n: values.length,
    p50: round(percentile(values, 0.50)),
    p90: round(percentile(values, 0.90)),
    p99: round(percentile(values, 0.99)),
    max: round(Math.max(...values)),
    over50: values.filter((value) => value >= 50).length,
    over100: values.filter((value) => value >= 100).length,
    over200: values.filter((value) => value >= 200).length,
  };
}

function summarize(name, windowValues) {
  const med = median(windowValues);
  const max = Math.max(...windowValues);
  const min = Math.min(...windowValues);
  return {
    row: name,
    windows: windowValues.length,
    minMsPerTick: round(min),
    medianMsPerTick: round(med),
    maxMsPerTick: round(max),
    swingMaxOverMedian: med > 0 ? round(max / med, 2) : null,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const space = require("../src/space/runtime");
  const service = require("../src/space/npc/npcTestService");
  const tickProfiler = require("../src/space/tickProfiler");
  const weaponSnapshot = require("../src/space/runtime/weaponSnapshot");
  const cacheBefore = weaponSnapshot.getWeaponSnapshotCacheStats();

  const scene = space.ensureScene(args.systemID);
  const catalog = service.__testing.buildNpcTestCombatCatalog();
  const entry = catalog.find((candidate) => !candidate.isMissile &&
    candidate.engagementRangeMeters > 7000);
  if (!entry) throw new Error("no fitted turret NPC in the test catalog");

  const anchor = {
    itemID: 0,
    position: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
  };
  const staged = service.stageNpcFight(scene, anchor, {
    mode: "ffa",
    amount: args.bots,
    entries: Array(args.bots).fill(entry),
    catalog: [entry],
    prime: false,
    clearExisting: false,
  });
  if (!staged.success) throw new Error(staged.errorMsg || "staging failed");

  // Virtual clock, same contract as npcScenarioDriver.step().
  let wallNowMs = Number(scene.lastWallclockTickAt) || Date.now();
  const realWallclock = scene.getCurrentWallclockMs;
  scene.getCurrentWallclockMs = () => wallNowMs;

  const WANTED = (label) => label === "mv.entityLoop" || label === "npc" ||
    label.startsWith("mv.entityLoop.");
  const windowValues = { total: [], maxTick: [] };
  const labelWindows = new Map(); // label -> per-window ms/tick list
  const diagWindows = []; // { scannedPerTick, duePerTick, dueShare }
  let current = { total: 0, max: 0, n: 0, labels: new Map(), scanned: 0, due: 0 };
  const tickRows = [];
  const tickSeries = { total: [], entityLoop: [] };
  const totalTicks = args.warmup + args.ticks;
  const startedAt = Date.now();

  try {
    for (let index = 0; index < totalTicks; index += 1) {
      wallNowMs += args.stepMs;
      tickProfiler.tickBoundary();
      const start = hrtime();
      scene.tick(wallNowMs);
      const elapsedMs = Number(hrtime() - start) / 1e6;
      const breakdown = tickProfiler.takeTickBreakdown(elapsedMs);
      if (index < args.warmup) continue;
      const rows = breakdown.subsystemMs || {};
      current.total += elapsedMs;
      if (elapsedMs > current.max) current.max = elapsedMs;
      current.n += 1;
      const diag = scene._entityEffectDiag;
      if (diag) {
        current.scanned += diag.scanned;
        current.due += diag.due;
      }
      for (const [label, ms] of Object.entries(rows)) {
        if (!WANTED(label)) continue;
        current.labels.set(label, (current.labels.get(label) || 0) + ms);
      }
      tickSeries.total.push(elapsedMs);
      tickSeries.entityLoop.push(rows["mv.entityLoop"] || 0);
      tickRows.push({
        i: index,
        totalMs: round(elapsedMs),
        rows: Object.fromEntries(Object.entries(rows)
          .filter(([label]) => WANTED(label))
          .map(([label, ms]) => [label, round(ms)])),
      });
      if (current.n >= args.windowTicks) {
        windowValues.total.push(current.total / current.n);
        windowValues.maxTick.push(current.max);
        for (const label of new Set([...current.labels.keys(), ...labelWindows.keys()])) {
          if (!labelWindows.has(label)) labelWindows.set(label, []);
          labelWindows.get(label).push((current.labels.get(label) || 0) / current.n);
        }
        diagWindows.push({
          scannedPerTick: current.scanned / current.n,
          duePerTick: current.due / current.n,
          dueShare: current.scanned > 0 ? current.due / current.scanned : 0,
        });
        current = { total: 0, max: 0, n: 0, labels: new Map(), scanned: 0, due: 0 };
      }
    }
  } finally {
    scene.getCurrentWallclockMs = realWallclock;
    staged.data.scenario.dispose();
  }

  const cacheAfter = weaponSnapshot.getWeaponSnapshotCacheStats();
  const snapshotCache = Object.fromEntries(Object.keys(cacheAfter).map((key) =>
    [key, cacheAfter[key] - cacheBefore[key]]));
  console.log(`snapshot cache delta ${JSON.stringify(snapshotCache)}`);
  const summary = [
    summarize("total", windowValues.total),
    summarize("maxTick", windowValues.maxTick),
  ];
  const labels = [...labelWindows.keys()].sort();
  for (const label of labels) summary.push(summarize(label, labelWindows.get(label)));
  for (const row of summary) {
    const swing = row.swingMaxOverMedian === null ? "n/a" : `${row.swingMaxOverMedian}x`;
    console.log(
      `window ${row.row.padEnd(26)} min ${String(row.minMsPerTick).padStart(8)}  ` +
      `median ${String(row.medianMsPerTick).padStart(8)}  max ${String(row.maxMsPerTick).padStart(8)} ms/tick  ` +
      `swing(max/median) ${swing}  windows ${row.windows}`,
    );
  }
  console.log(JSON.stringify({
    probe: "perf24EntityLoopProbe",
    bots: args.bots,
    ticks: args.ticks,
    warmup: args.warmup,
    windowTicks: args.windowTicks,
    stageMs: Date.now() - startedAt,
    summary,
    tickStats: {
      total: tickStats(tickSeries.total),
      entityLoop: tickStats(tickSeries.entityLoop),
    },
    effectDiag: diagWindows,
    snapshotCache,
    windowMs: {
      total: windowValues.total.map((value) => round(value)),
      labels: Object.fromEntries(labels.map((label) =>
        [label, labelWindows.get(label).map((value) => round(value))])),
    },
    hottestTicks: [...tickRows].sort((left, right) => right.totalMs - left.totalMs).slice(0, 12),
  }, null, 1));
  console.log("PERF24-PROBE-DONE");
  process.exit(0);
}

main();
