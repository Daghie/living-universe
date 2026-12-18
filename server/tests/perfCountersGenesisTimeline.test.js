"use strict";

// b29 perf M6 (PLAN-perf-scale-20261119 §3): every Living Universe start-up logs one
// "Genesis timing" line: wall time, JS heap and RSS after each start-up phase (including the
// population plan's own phases: territories, mint, tiers, ladder, ...) and the time spent in
// the faction allocation search. It comes after the "persistent actors" line run drivers grep.
// Measurement only.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createGenesisTimeline, formatGenesisLine, PHASE_LIMIT } =
  require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingGenesisTimeline"));
const placement = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingFactionPlacementPolicy"));

const skip = reference.available ? false : reference.reason;
const T1 = 1_700_000_000_000;
const GB = 1024 ** 3;

function fakeClock() {
  let at = 0;
  let heap = 1 * GB;
  return {
    advance(ms, heapDelta = 0) { at += ms; heap += heapDelta; },
    now: () => at,
    memory: () => ({ heapUsed: heap, rss: heap + GB }),
  };
}

test("the timeline sums each phase, skips time between resumed passes and keeps the maximum heap", () => {
  const clock = fakeClock();
  const timeline = createGenesisTimeline({ now: clock.now, memory: clock.memory });
  timeline.mark("ignored");
  assert.equal(timeline.end(), null, "nothing is recorded before begin");

  timeline.begin();
  clock.advance(100, 0.5 * GB);
  timeline.mark("routes");
  clock.advance(2_000, 1.5 * GB);
  timeline.mark("population-build");
  clock.advance(50, -1 * GB);
  timeline.mark("stock");
  // Start-up waits for a later tick: the gap is not start-up work.
  clock.advance(60_000);
  timeline.resume();
  clock.advance(30);
  timeline.mark("stock");
  timeline.note("allocation search ms", 12.4);
  const summary = timeline.end({ actors: 1_036, flights: 290 });
  assert.equal(summary.totalMs, 2_180);
  assert.deepEqual(summary.phases.map(row => [row.name, row.ms, row.runs]),
    [["routes", 100, 1], ["population-build", 2_000, 1], ["stock", 80, 2]]);
  assert.equal(summary.maximumHeapUsed, 3 * GB);
  assert.equal(summary.end.heapUsed, 2 * GB);
  assert.equal(timeline.isActive(), false);

  summary.label = "created";
  const line = formatGenesisLine(summary);
  assert.match(line, /^\[LivingUniverse\] Genesis timing \(created\): 1036 actors, 290 flights; total 2180 ms;/);
  assert.match(line, /heap 1\.00 -> 2\.00 GB \(max 3\.00\)/);
  assert.match(line, /population-build 2000ms \(heap 3\.00\)/);
  assert.match(line, /stock 80ms x2/);
  assert.match(line, /allocation search ms 12$/);
});

test("the timeline holds a bounded number of phase rows", () => {
  const clock = fakeClock();
  const timeline = createGenesisTimeline({ now: clock.now, memory: clock.memory });
  timeline.begin();
  for (let index = 0; index < PHASE_LIMIT + 10; index += 1) timeline.mark(`phase-${index}`);
  const summary = timeline.end();
  assert.equal(summary.phases.length, PHASE_LIMIT + 1);
  assert.equal(summary.phases.at(-1).name, "other");
  assert.equal(summary.phases.at(-1).runs, 10);
});

test("the allocation search time is counted once per computed target", () => {
  const before = placement.allocationSearchStats();
  // An odd target nothing else in this process asks for, so the first call computes it.
  placement.populationFactionRoleTargets(2_347);
  const after = placement.allocationSearchStats();
  placement.populationFactionRoleTargets(2_347);
  const cached = placement.allocationSearchStats();
  assert.equal(after.computations, before.computations + 1, "a fresh target is computed once");
  assert.equal(after.lastTarget, 2_347);
  assert.equal(cached.computations, after.computations, "a cache hit is not counted");
  assert.ok(cached.totalMs >= 0);
});

// The harness of livingUniverseStartupStock.test.js: a real 1,000-pilot genesis whose first
// pass stops at the stock fence and whose second pass completes it.
test("a new world logs one genesis timing line, after the persistent-actors line", { skip }, () => {
  const rows = new Map();
  let fail = true;
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger({
    repo: {
      ensureTable() {},
      read(_table, key) {
        const children = [...rows].filter(([id]) => id.startsWith(key + "/"));
        return { success: true, data: rows.has(key) ? rows.get(key) : children.length
          ? Object.fromEntries(children.map(([id, value]) => [id.slice(key.length + 1), value])) : undefined };
      },
      write: (_table, key, value) => (rows.set(key, value), { success: true }),
      remove: (_table, key) => (rows.delete(key), { success: true }),
      flushTableSync() {
        return fail ? { success: false, errorMsg: "TEST_RETURNED_FLUSH_FAILURE" } : { success: true };
      },
    },
    authorizeFactionBase: () => true,
  });
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniverseCorporationStockEnabled: true, livingUniversePopulationSize: 1000,
    xEveEnabled: false, livingConflictEnabled: false };
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const lines = [];
  const supply = {
    initialize(state) {
      const actor = Object.values(state.actors)[0];
      ledger.deployments.credit({ corporationID: actor.corporationID, stationID: actor.homeStationID,
        token: "startup-fixture-credit", items: [{ typeID: actor.shipTypeID, quantity: 1 }], nowMs: T1 });
      return { granted: 0, issued: 0, deficits: 0, rows: 0 };
    },
    canDepart: () => false, holdRecovery: () => false, resolveFit: () => null,
  };
  const seed = () => ({ success: true, data: {} });
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config, log: { info: line => lines.push(String(line)), warn() {}, error() {}, debug() {} },
    corporationStockLedger: ledger,
    deploymentSupply: supply,
    livingStateStore: store,
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
    chatRuntime: { syncSyntheticLocalMembers() {} },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: { ensurePersistedGeneratedResourceBaselines: seed, ensurePersistedAsteroidBaselines: seed,
      flushPersistedBaselines: () => ({ success: true }) },
  });
  assert.throws(() => runtime.pass.open(T1), /TEST_RETURNED_FLUSH_FAILURE/);
  assert.equal(lines.filter(line => line.includes("Genesis timing")).length, 0,
    "no timing line while start-up is unfinished");

  fail = false;
  runtime.pass.open(T1 + 1000);
  runtime.pass.open(T1 + 2000);
  const timing = lines.filter(line => line.includes("Genesis timing"));
  assert.equal(timing.length, 1, "one line per start-up");
  const created = lines.findIndex(line => /Created \d+ persistent actors/.test(line));
  assert.ok(created >= 0, "the run-driver line is unchanged");
  assert.ok(lines.indexOf(timing[0]) > created, "the timing line follows it");
  const line = timing[0];
  assert.match(line, /Genesis timing \(created\): \d+ actors, \d+ flights; total \d+ ms;/);
  assert.match(line, /heap [\d.]+ -> [\d.]+ GB \(max [\d.]+\), rss [\d.]+ -> [\d.]+ GB/);
  for (const phase of ["routes", "plan.territories", "plan.mint", "plan.tiers", "plan.ladder",
    "population-build", "population-fence", "stock", "schedule", "persist", "presence"]) {
    assert.match(line, new RegExp(`[:,] ${phase.replace(".", "\\.")} \\d+ms`), phase);
  }
  assert.match(line, /allocation search ms \d+/);
});
