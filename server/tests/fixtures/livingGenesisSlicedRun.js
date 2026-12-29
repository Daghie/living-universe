"use strict";
// L15 (b29 perf) fixture: one fresh 1,000-pilot world start-up through
// pass.open, and a digest of what it saved. Each run is its own process (own
// store, own module state); a later run may reuse an earlier run's store to act
// as the next boot. Used by tests/livingGenesisSlicedWorld.test.js.
//
//   EVEJS_TEST_GENESIS_SLICE_MS   0 = one-shot open (the old start-up); > 0 = a
//                                 sliced open with livingUniverseGenesisSliceMs set
//                                 to it, retried until the start-up is done
//   EVEJS_TEST_GENESIS_KILL_AT    comma list: SIGKILL this process at the first
//                                 not-ready pass whose next unit is one of these (a
//                                 kill -9 mid-genesis). Where a slice ends depends on
//                                 machine speed, so the test names every unit of a span.
//   EVEJS_TEST_GENESIS_POPULATION pilots (default 1000)
//   EVEJS_TEST_GENESIS_TIMELINE_GAPS=1  record, around the M6 genesis timeline, the ms it marked and the ms its
//                                 resume() skipped (R4 N1: a slice ending inside the mint loop must not drop mint time)
//   EVEJS_TEST_GENESIS_GC_PROBE=1  fake heap (+300 MB per reading) and a recording collector: the receipt lists the
//                                 collections a sliced start-up asked for (L15 heap: one per ~512 MB of growth)
//   EVEJS_TEST_GENESIS_PLAYER=1   with the probe: a player is in space, so no collection may run (logged once)
//   EVEJS_TEST_GENESIS_DRIVER=boot-start  gate A: drive the start-up through livingBootStart.js (slices
//                                 back to back, no pass) before the pass loop, as the server does before its listener
//   EVEJS_TEST_GENESIS_TRACE=1    measuring only: add per-unit wall ms and heap per
//                                 pass to the receipt (with a 1 ms slice, one pass ~ one unit)
//
// The sliced run moves the clock one second per pass, as a live server does; the
// one-shot run opens once at NOW. The saved worlds must still be identical.
//
// Slice boundaries follow this machine's speed on purpose: where they fall must
// not change the world, so the digest is compared, not the slice count.
const isolation = require("../helpers/testEnv")({ durableFenceQueue: true });
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const reference = require("../helpers/referenceData").linkWorldData();
if (!reference.available) {
  console.log(`SKIP ${reference.reason}`);
  process.exit(0);
}
const { finishPendingSave, waitForSave } = require("../helpers/finishPending");
const { createLivingBootStart } = require("../../src/space/npc/ambientTraffic/livingBootStart");
const root = "../../src/space/npc/ambientTraffic/";
const { NOT_READY_CODE } = require(root + "livingModuleHost");
const store = require(root + "livingUniverseState");
const { createLivingUniverseRuntime } = require(root + "livingUniverseRuntime");

// Wraps the timeline before the runtime makes its own, so the receipt can say how much start-up time resume() skipped.
const timelineGaps = process.env.EVEJS_TEST_GENESIS_TIMELINE_GAPS === "1" ? { droppedMs: 0, markedMs: 0, resumes: 0 } : null;
if (timelineGaps) {
  const timelineModule = require(root + "livingGenesisTimeline");
  const realCreate = timelineModule.createGenesisTimeline;
  timelineModule.createGenesisTimeline = (options = {}) => {
    const timeline = realCreate(options);
    let lastAt = performance.now();
    return { ...timeline,
      begin(...args) { lastAt = performance.now(); return timeline.begin(...args); },
      mark(name) { const at = performance.now(); timelineGaps.markedMs += at - lastAt; lastAt = at; return timeline.mark(name); },
      resume() { const at = performance.now(); timelineGaps.droppedMs += at - lastAt; timelineGaps.resumes += 1; lastAt = at; return timeline.resume(); } };
  };
}

const NOW = 1_800_000_000_000;
const sliceMs = Number(process.env.EVEJS_TEST_GENESIS_SLICE_MS || 0);
const killAt = String(process.env.EVEJS_TEST_GENESIS_KILL_AT || "").split(",").filter(Boolean);
// P5: the pacing row seeds a real fresh world's mining baselines and hashes the persisted rows; the
// default fixture keeps its no-op mining stubs so every existing case is unchanged.
const realMining = process.env.EVEJS_TEST_GENESIS_REAL_MINING === "1";
const miningFlushSystems = process.env.EVEJS_TEST_GENESIS_MINING_FLUSH_SYSTEMS === undefined
  ? undefined : Number(process.env.EVEJS_TEST_GENESIS_MINING_FLUSH_SYSTEMS);
const success = () => ({ success: true, data: {} });
// EVEJS_TEST_GENESIS_DRIVER=start-state: the first N seedings are refused, to make N start-up passes fail in a row.
let miningFails = Number(process.env.EVEJS_TEST_GENESIS_MINING_FAILS || 0);
const mining = () => (miningFails-- > 0 ? { success: false, errorMsg: "TEST_REFUSED" } : success());
const lines = [];
const gcProbe = process.env.EVEJS_TEST_GENESIS_GC_PROBE === "1" ? { calls: [], readings: 0 } : null;
const runtime = createLivingUniverseRuntime({
  ...(gcProbe ? { playerInSpace: () => process.env.EVEJS_TEST_GENESIS_PLAYER === "1", heapUsedBytes: () => 1_000_000_000 + 300_000_000 * (gcProbe.readings += 1),
    collectGarbage: (label) => { gcProbe.calls.push(label); gcProbe.readings = 0; return null; } } : {}),
  config: { ...require("../../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: Number(process.env.EVEJS_TEST_GENESIS_POPULATION || 1000), xEveEnabled: false, livingConflictEnabled: false,
    livingUniverseGenesisSliceMs: sliceMs,
    ...(miningFlushSystems === undefined ? {} : { livingUniverseMiningBaselineFlushSystems: miningFlushSystems }) },
  log: { info: (line) => lines.push(String(line)), warn() {}, error() {}, debug() {} },
  spaceRuntime: { scenes: new Map() }, chatRuntime: { syncSyntheticLocalMembers() {} },
  miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
  ...(realMining ? {} : { miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: mining,
    ensurePersistedAsteroidBaselines: mining, flushPersistedBaselines: success } }),
});

async function main() {
  if (process.env.EVEJS_TEST_GENESIS_DRIVER === "start-state") {
    const failed = [];
    let built = 0, otherMaximum = 0, end = null;
    for (let slice = 0; slice < 100_000 && !(end && end.up); slice += 1) {
      let thrown = null;
      try { runtime.startUpSlice(NOW); } catch (error) { thrown = error; }
      end = runtime.getBootStartState();
      if (thrown && /MINING_PENDING/.test(thrown.message) && thrown.waitingForWorker !== true) failed.push(end);
      else { otherMaximum = Math.max(otherMaximum, end.failedInRow); if (thrown) built += 1; }
      if (thrown) await new Promise((resolve) => setTimeout(resolve, thrown.waitingForWorker === true ? 25 : 0));
    }
    process.stdout.write(`${JSON.stringify({ failed, built, otherMaximum, end, storeRoot: isolation.storeRoot })}\n`);
    return;
  }
  let notReadyPasses = 0;
  let opened = null;
  let whileBuilding = null;
  // Why each pass of the pass loop did not finish the start-up, in order (the thrown reason, unfiltered).
  const startupWaits = [];
  const trace = process.env.EVEJS_TEST_GENESIS_TRACE === "1" ? { units: {}, heapMaxMB: 0 } : null;
  let unit = "start";
  const startedAt = performance.now();
  const mb = () => Math.round(process.memoryUsage().heapUsed / 1048576);
  const heapBeforeMB = mb();
  let openMs = 0; // per pass: the synchronous open() calls only, not the save waits around them
  const note = (next) => {
    if (!trace) return;
    const row = trace.units[unit] || (trace.units[unit] = { passes: 0, ms: 0, maxMs: 0 });
    row.passes += 1; row.ms += openMs; row.maxMs = Math.max(row.maxMs, openMs);
    trace.heapMaxMB = Math.max(trace.heapMaxMB, mb());
    unit = next;
  };
  // Gate A: the start-up driven by livingBootStart.js before any pass (the server's boot, at NOW); the
  // pass loop below then opens a world that is already up (0 not-ready passes) or finishes a fallen-back one.
  const bootStart = process.env.EVEJS_TEST_GENESIS_DRIVER === "boot-start" ? {} : null;
  if (bootStart) {
    const bootLines = [];
    bootStart.result = await createLivingBootStart({
      skipReason: () => null, getRuntime: () => ({ startUpSlice: () => runtime.startUpSlice(NOW) }),
      notReadyCode: NOT_READY_CODE, wait: () => waitForSave(), settleSaves: () => waitForSave(),
      log: { info: (line) => { lines.push(String(line)); bootLines.push(String(line)); },
        warn: (line) => { lines.push(String(line)); bootLines.push(String(line)); } },
    }).beforeListen();
    bootStart.lines = bootLines;
    // F1 (R7): where the end of completeStartup and the boot start's done line fall in the one log.
    const at = (pattern) => lines.findIndex((line) => pattern.test(line));
    bootStart.order = { actors: at(/(Created|Recovered) \d+ persistent actors/), genesis: at(/Genesis timing/),
      done: at(/AI pilots started before logins opened/), lines: lines.length };
  }
  while (!opened) {
    openMs = 0;
    try {
      opened = await finishPendingSave(() => {
        const openedAt = performance.now();
        try {
          const result = runtime.pass.open(NOW + notReadyPasses * 1_000, { sliced: sliceMs > 0 });
          if (!(result && result.livingState)) startupWaits.push("NOT_ACCEPTED");
          return result;
        }
        catch (error) { startupWaits.push(String(error.message)); throw error; }
        finally { openMs += performance.now() - openedAt; }
      }, {
        pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING",
          "LIVING_UNIVERSE_STARTUP_RETURNS_PENDING", "LIVING_UNIVERSE_STARTUP_MINING_PENDING"],
        accept: (result) => Boolean(result && result.livingState),
      });
    } catch (error) {
      if (error.code !== NOT_READY_CODE) throw error;
      notReadyPasses += 1;
      note(/next (\S+)/.exec(String(error.message))?.[1] || "?");
      if (notReadyPasses === 1) {
        // Player commands between two passes answer "starting up" and do not
        // finish the start-up in their call (Reviewer 3 point 2); status says so (4).
        whileBuilding = {
          battle: runtime.startBattleForSession({ solarsystemid: 30000142, solarsystemid2: 30000142 }),
          depart: runtime.departNow(),
          status: runtime.formatStatus(),
          progress: runtime.getStartupProgress(),
        };
      }
      const next = /next (\S+)/.exec(String(error.message))?.[1];
      if (killAt.includes(next)) {
        fs.writeSync(1, `INTERRUPT mid-genesis [${next}]\n`);
        process.kill(process.pid, "SIGKILL");
      }
      if (notReadyPasses > 5_000) throw new Error("start-up never finished");
    }
  }
  note("done");
  await finishPendingSave(() => true);
  if (trace) {
    for (const row of Object.values(trace.units)) { row.ms = Math.round(row.ms); row.maxMs = Math.round(row.maxMs); }
    Object.assign(trace, { totalMs: Math.round(performance.now() - startedAt), heapBeforeMB, heapAfterMB: mb() });
  }
  const saved = store.readState();
  const digest = crypto.createHash("sha256").update(JSON.stringify(saved)).digest("hex");
  // P5: the persisted mining baselines (systems sorted, so flush order cannot matter).
  // miningDigest strips exactly updatedAtMs (proof above); miningDigestFull keeps every
  // byte and is diagnostic only -- it differs between two boots on the moon-belt
  // deposit baselines' wall-clock stamps, which is expected, not a failure.
  let miningDigest = null;
  let miningDigestFull = null;
  let miningRowsBreakdown = null;
  if (realMining) {
    const database = require("../../src/gameStore");
    const table = require("../../src/services/mining/miningRuntimeState").MINING_RUNTIME_TABLE;
    database.flushTableSync(table);
    const systems = database.read(table, "/systems");
    const rows = (systems.success && systems.data) || {};
    const canonical = Object.keys(rows).sort().map((key) => [key, rows[key]]);
    // W31 row-6 strip, per the coord rule with the dump as proof (wslot-p5diag2.log at
    // 22500342f): of 17 row fields ONLY updatedAtMs differs between the paced and single
    // children -- on exactly the 20 moon-belt deposit baselines (10 moon-belt duty systems
    // x 2 rocks, 6663 - 6643 loop-seeded = 20), which are seeded OUTSIDE the paced baseline
    // loop at REAL WALL CLOCK (moonBeltDeposits.js:130 write(target, d.baseline(rock)) ->
    // moonBeltRuntime.js:34 updatedAtMs: d.nowMs() -> Date.now wired at
    // miningRuntimeState.js:2221; first reconcile runs during the genesis belt survey,
    // livingUniverseRuntime.js:4316-4321). Moon-belt renewal counts real time by design
    // (moonBeltDeposits.js:56-59), the boot keep rule already ignores this field
    // (BELT_KEEP_IGNORED_FIELDS, miningRuntimeState.js:2397), and W5's accepted design
    // caveat says the same (DESIGN-P5-boot-mining-flush-20261130.md sec 4: across boots
    // compare persisted rows EXCLUDING updatedAtMs, "the only field that differs by boot").
    // So the asserted digest strips EXACTLY updatedAtMs; every other byte of every row stays
    // compared. The full-byte digest is kept as a diagnostic only, never asserted.
    const stripUpdatedAtMs = (value) => {
      if (Array.isArray(value)) return value.map(stripUpdatedAtMs);
      if (!value || typeof value !== "object") return value;
      const out = {};
      for (const field of Object.keys(value)) {
        if (field === "updatedAtMs") continue;
        out[field] = stripUpdatedAtMs(value[field]);
      }
      return out;
    };
    const canonicalStripped = canonical.map(([key, record]) => [key, stripUpdatedAtMs(record)]);
    miningDigest = crypto.createHash("sha256").update(JSON.stringify(canonicalStripped)).digest("hex");
    miningDigestFull = crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
    // W31 row-6 diagnosis: if the STRIPPED digests ever disagree, name WHICH fields differ
    // instead of leaving two shas. The paced loop's own rows are boot-constant (their
    // updatedAtMs is the fixed first-pass start-up nowMs, livingUniverseRuntime.js:15257/
    // :15273 -> :15671/:15675 -> miningRuntimeState.js:1941/:2154); the wall-clock stamped
    // rows are the moon-belt deposit baselines named above. The breakdown digests each
    // field across all rows (a matching field digest means the field is byte-equal
    // everywhere) and lists the distinct updatedAtMs stamps; the exact hashed array is
    // written next to the throwaway store for the parent's per-entity diff.
    const storeRoot = (isolation && isolation.storeRoot) || process.env.EVEJS_TEST_STORE_ROOT || null;
    if (storeRoot) {
      const fieldValues = new Map();
      const updatedAtMsStamps = new Set();
      let entityCount = 0;
      for (const [, record] of canonical) {
        const recordEntities = record && typeof record === "object" &&
          record.entities && typeof record.entities === "object" ? record.entities : {};
        for (const entityID of Object.keys(recordEntities)) {
          const row = recordEntities[entityID] || {};
          entityCount += 1;
          for (const field of Object.keys(row)) {
            if (!fieldValues.has(field)) fieldValues.set(field, []);
            fieldValues.get(field).push(`${entityID}:${JSON.stringify(row[field])}`);
            if (field === "updatedAtMs") updatedAtMsStamps.add(JSON.stringify(row[field]));
          }
        }
      }
      const digestOfValues = (values) =>
        crypto.createHash("sha256").update(values.join("\u0000")).digest("hex");
      miningRowsBreakdown = {
        systems: canonical.length,
        entities: entityCount,
        updatedAtMsDistinct: [...updatedAtMsStamps].sort().slice(0, 16),
        updatedAtMsDistinctCount: updatedAtMsStamps.size,
        fieldDigests: Object.fromEntries([...fieldValues.keys()].sort()
          .map((field) => [field, digestOfValues(fieldValues.get(field))])),
      };
      try {
        const dumpPath = path.join(storeRoot, "miningRowsDump.json");
        fs.writeFileSync(dumpPath, JSON.stringify(canonical));
        miningRowsBreakdown.dumpPath = dumpPath;
      } catch (error) {
        miningRowsBreakdown.dumpError = String((error && error.message) || error);
      }
    }
  }
  console.log(JSON.stringify({
    sliceMs, notReadyPasses, startupWaits, digest, whileBuilding, trace, gcCalls: gcProbe && gcProbe.calls, bootStart,
    gcSkipLines: lines.filter((line) => /garbage collection skipped: player in space/.test(line)),
    timelineGaps: timelineGaps && { droppedMs: Math.round(timelineGaps.droppedMs), markedMs: Math.round(timelineGaps.markedMs),
      resumes: timelineGaps.resumes },
    genesisLine: lines.find((line) => /Genesis timing/.test(line)) || null,
    actors: Object.keys(saved.actors || {}).length,
    flights: Object.keys(saved.flights || {}).length,
    created: lines.some((line) => /Created \d+ persistent actors/.test(line)),
    recovered: lines.some((line) => /Recovered \d+ persistent actors/.test(line)),
    spreadLine: lines.find((line) => /Start-up took \d+ passes/.test(line)) || null,
    replanLine: lines.find((line) => /Saved world re-planned, not recovered as is/.test(line)) || null,
    reconciled: lines.some((line) => /population reconciled/.test(line)),
    miningDigest,
    miningDigestFull,
    miningRowsBreakdown,
    miningLine: lines.find((line) => /mining baselines seeded:/.test(line)) || null,
    storeRoot: isolation && isolation.storeRoot || process.env.EVEJS_TEST_STORE_ROOT,
    dataDir: process.env.EVEJS_GAMESTORE_DATA_DIR,
  }));
}

main().then(() => process.exit(0), (error) => {
  console.error(error && error.stack || String(error));
  process.exit(1);
});
