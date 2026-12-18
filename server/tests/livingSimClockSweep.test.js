"use strict";

// Off-grid Living Universe code reads world time from the simulation clock
// (livingSimClock.js), so a warp or /clock/advance moves every timer at once. A
// new Date.now() in these files is a timer the warp would leave behind at real
// time, which is how a warped economy starts to look short of something that
// simply was not warped. Each real-time read that remains is listed with its
// reason; so is every monotonic duration clock (performance.now / hrtime), by
// file and count, so that nothing is left behind silently.
//
// The rule (LU Logic, 30 Oct 2026):
//   - off-grid world deadlines and schedules, and the stamps stored in world
//     state            -> simNow()
//   - ON-GRID physics/scene behaviour (gate cloak, align/warp timing, module
//     cycles, the weapons timer) -> stock scene time, never the sim clock
//   - log rate limits, dedupe windows, profilers, per-tick budgets -> real time

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.join(__dirname, "..", "src");
const LU = path.join(SRC, "space", "npc", "ambientTraffic");

// file (relative to server/src) -> [line substring, reason]
const REAL_TIME = {
  "space/npc/ambientTraffic/livingModuleHost.js": [
    ["toFiniteNumber(realNowMs, Date.now())", "the host turns the caller's real time into clock time"],
    ["toFiniteNumber(nowMs, Date.now())", "fallback inside the host; callers always pass clock time"],
    ["const startedAt = Date.now()", "module duration metric"],
    ["Date.now() - startedAt", "module duration metric"],
    ["realNowMs = Date.now()", "host defaults, turned into clock time by toSimTime"],
  ],
  "space/npc/ambientTraffic/livingSimClock.js": [["() => Date.now()", "the clock's own real-time source"]],
  "space/npc/ambientTraffic/livingSimWarp.js": [["() => Date.now()", "the warp measures its own real time (autosave and progress cadence, speed)"]],
  "space/npc/ambientTraffic/livingStationCollection.js": [
    ["BigInt(Date.now())", "a FILETIME stamp players and the market daemon see"],
  ],
  "space/npc/ambientTraffic/livingDeploymentCondition.js": [["snapshotID", "a uniqueness suffix, not a time"]],
  "space/npc/ambientTraffic/livingUniverseRuntime.js": [
    ["admitsFactionPlayerTarget", "on-grid aggression admission, which npcBehaviorLoop reads on real time"],
    ["wallNow: () => Date.now()", "combat pilots' ON-GRID fight timing (1 s coalescing, 60 s quiet window, 2 s wake window): real time; its off-grid deadlines use the simNow dep next to it"],
    ["const statusWallNow = () => Date.now()", "the Monitor status hooks' log rate limit, the \"somebody is watching\" window and the evidence index age: operator-facing wall-clock durations (b22 A1b)"],
    ["const hostilityWallNow = () => Date.now()", "the faction-hostility window (15 min aggression timer) is wall clock by definition; worker warnings read it as such"],
  ],
  "space/npc/ambientTraffic/livingEconomyRuntime.js": [
    ["Math.trunc(Date.now())", "X-Eve source-epoch fallback; X-Eve stays on real time"],
    ["const wallNowMs = Date.now()", "#430b: once-per-minute WARN throttle for the pending source identity overflow (operator log rate limit), not world time"],
    ["const pendingLogWallMs = Date.now()", "b24: once-per-minute INFO throttle for pending bounded checkpoints (operator log rate limit), not world time"],
    ["const industryWallNow = () => Date.now()", "#578: operator-facing wall-clock durations of the Monitor's stale-while-revalidate industry index (its age, the 60 s cap, a WARN rate limit), not world time"],
    ["const wallMs = Date.now()", "retention-prune log rate limits (INFO 60 s, WARN 10 min): operator-facing wall clock"],
    ["const waitedMs = Math.max(0, Date.now()", "R38 (W36): the bounded total wait of a retryable economy fence for its own save ack (an operator/disk bound: a warp must not stretch or shrink it, and no world deadline reads it)"],
    ["stagedAtMs: Date.now()", "R38 (W36): stamps when the owed save receipt was taken, for that same wall-clock give-up bound"],
  ],
  "space/npc/ambientTraffic/livingFactionCheckpoint.js": [
    ["const nowMs = Date.now()", "#430b: once-per-minute WARN throttle for the pending checkpoint identity overflow (operator log rate limit), not world time"],
  ],
  "space/npc/ambientTraffic/livingFactionLogistics.js": [
    ["options.clock || Date.now", "a real-time wait for a journal write to land (setTimeout polling): a duration, and a warp must not time it out"],
  ],
  "space/npc/ambientTraffic/livingMiningHandoverDelay.js": [
    ["options.now || (() => Date.now())", "b28: the virtual mining hand-over SAVE wait, measured as the player feels it (a disk/journal duration and an operator log); a warp must not stretch or shrink it, and no world deadline reads it"],
  ],
  "space/npc/ambientTraffic/livingFactionResources.js": [
    ["scopeStartedAtMs = scope ? Date.now()", "go1q 76 write-scope age bound, real time"],
    ["Date.now() - scopeStartedAtMs", "go1q 76 write-scope age bound, real time"],
  ],
  "space/npc/ambientTraffic/livingWorldReset.js": [
    ["() => Date.now()", "operator reset tool: checks persistence-owner leases, which are wall-clock rows, and stamps audit receipts"],
  ],
  "space/npc/ambientTraffic/livingEconomyState.js": [
    ["new Date().toISOString()", "a file-name stamp for a backup copy of the economy state"],
  ],
};

// Monotonic duration clocks. Never world time: a pass, a slice, a stage, a
// budget. File -> [count, reason]; a new one needs a number and a reason here.
const DURATION_CLOCKS = {
  "space/npc/ambientTraffic/livingBootStart.js": [1, "gate A's own boot step: slice sizes, the start-up and boot-save wall caps (before the listener opens), not world time"],
  "space/npc/ambientTraffic/livingConflictRuntime.js": [1, "the off-grid police dispatch pass work budget (5 ms), not an encounter deadline"],
  "space/npc/ambientTraffic/livingUniverseRuntime.js": [60, "pass, stage and per-flight slice timings and the roaming/due-loop work budgets; the Monitor status phase split and coverage/evidence slice timings (b22 A1b); the tick warm slice pass-elapsed check and slice timing (b22 A1b reopen); b29 (all durations, none stored in world state): the genesis/resize slice deadline and slice duration (L15), the stock phase and close-phase durations, the work-clock pass duration and the pass span metric (L5 tick split); the actor sweep's pacing clock (T3d: real time, so a burst of forced checkpoints or a game-clock jump cannot sweep more); P5 diag, log-only timing (f488011a2 + 2524df842, +8, all feeding the one boot seeding line and none stored in world state): flushMiningBaselineGroup's flushStartedAt and largestMs, settleMiningBaselineGroup's flushStartedAt and largestMs, pendingSinceMs (the stamp waitedMs reads), waitedMs, and the single-flush baselineFlushStartedAt and largestMs; perf18 observed-flight budget (+2, in-memory per-pass time budget, none stored in world state): the lane window start laneStartedAtMs and its elapsed check against livingUniverseObservedFlightBudgetMs"],
  "space/npc/ambientTraffic/livingFactionPlacementPolicy.js": [2, "b29 L3 (89b3b848f): the 10k/15k/20k combat formation search duration (allocationSearchStats: computations, total and maximum ms, and a log line), not world time"],
  "space/npc/ambientTraffic/livingGenesisTimeline.js": [1, "b29: the genesis timeline's default monotonic clock for phase durations and the memory sampling gaps (options.now is injectable), not world time"],
  "space/npc/ambientTraffic/livingModuleHost.js": [1, "b29 L5: the host's slice work clock (options.workClock overrides it), which spends the per-tick slice budget, not world time"],
  "space/npc/ambientTraffic/livingProtection.js": [1, "b29 T2: the protection dispatch slice clock (d.sliceClock overrides it), which spends the host's per-tick slice budget, not world time; every write of a dispatch uses the dispatch's now"],
  "space/npc/ambientTraffic/livingKnownSpaceIceExpeditions.js": [1, "b29 T2 A2: the ice/gas expedition pass slice clock (d.sliceClock overrides it), which spends the host's per-tick slice budget, not world time; every write of a pass uses the pass time"],
  "space/npc/ambientTraffic/livingLowsecExpeditions.js": [1, "b29 T2: the expedition pass slice clock (d.sliceClock overrides it), which spends the host's per-tick slice budget, not world time; every stamp the pass writes uses the pass time"],
  "space/npc/ambientTraffic/livingLowsecExpeditionRuntime.js": [4, "b30 item 1 step 0: the lowsec mine call's duration and its per-part split (measure only: the [LowsecMine] per-minute slowest-call log and the mine.* profile parts), never stored in world state, not world time"],
  "space/npc/ambientTraffic/livingModules/livingUniverse.js": [2, "b29: the per-stage cost recorded on the scheduler metrics (noteStageMs), a duration, not world time"],
  "space/npc/ambientTraffic/livingReplacementCoverageTotals.js": [1, "the coverage re-audit slice budget (3 ms per tick), not world time"],
  "space/npc/ambientTraffic/livingStatusMemo.js": [1, "the status memo's slice budget (5 ms) clock, not world time"],
  "space/npc/ambientTraffic/livingEconomyRuntime.js": [8, "route-planning and economy pulse durations, #452 orphan-sweep duration, #596 allocation reference index build duration (Monitor counter)"],
  "space/npc/ambientTraffic/livingEconomyWorkBudget.js": [10, "the economy pulse's wall-clock work budget and slice accounting; b29 T2 item D step 2: due(), the spent-slice check a long walk asks between rows"],
  "space/npc/ambientTraffic/livingFactionIndustryProjection.js": [4, "projection build and selection durations"],
  "space/npc/ambientTraffic/livingRoamingKernel.js": [2, "roaming tick work budget"],
  "space/npc/ambientTraffic/livingShipFetch.js": [2, "ship-fetch pass duration (process.hrtime)"],
  "_secondary/miningMissions/miningMissionAuthority.js": [1, "the authority's per-tick planning budget (clock = performance.now), not mission time"],
  "space/npc/ambientTraffic/livingSimWarp.js": [1, "the warp's slice and pulse-wait timer"],
  "space/npc/ambientTraffic/corp/corpFlights.js": [1, "item 87 perf (B): the corp flight pass's default perfNow (d.perfNow overrides it), which spends the per-pass hull-start budget (40 ms default), a duration, not world time; every deadline the pass stores uses now (simNow)"],
};

const SWEPT = [];
(function collect(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else if (entry.name.endsWith(".js")) SWEPT.push(full);
  }
})(LU);
// LU Mining's mission files share the clock domain with the expedition and journey
// code above (LU Mining, 30 Oct): every stored mining timestamp comes from simNow.
for (const name of fs.readdirSync(path.join(SRC, "_secondary", "miningMissions"))) {
  if (name.endsWith(".js")) SWEPT.push(path.join(SRC, "_secondary", "miningMissions", name));
}
// The refit, move-up and gas-harvest helpers read the same flight stamps (their
// default "now" is world time).
for (const name of ["multiRoleMiningRefits", "wingTacklerRefit", "haulerMoveup", "miningRefitRequests", "gasHarvesting"]) {
  SWEPT.push(path.join(SRC, "_secondary", `${name}.js`));
}
SWEPT.push(
  path.join(SRC, "services", "estate", "familyEstateProjectsRuntime.js"),
  path.join(SRC, "services", "estate", "familyEstateProjectState.js"),
);

function readText(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/)
    .map((text, index) => ({ text, line: index + 1 }))
    .filter(({ text }) => !/^\s*(\/\/|\*|\/\*)/.test(text));
}

const WALL_READ = /\bDate\.now\b|\bnew Date\(\s*\)|\bprocess\.hrtime\b/;
const DURATION_READ = /\bperformance\.now\(\)|\bprocess\.hrtime\b/;

test("off-grid Living Universe code reads world time from the simulation clock", () => {
  const offenders = [];
  const unusedAllowances = [];
  for (const file of SWEPT) {
    const relative = path.relative(SRC, file).split(path.sep).join("/");
    const allowed = REAL_TIME[relative] || [];
    const used = new Set();
    for (const read of readText(file).filter(({ text }) => WALL_READ.test(text))) {
      // hrtime is a duration clock, accounted for below.
      if (/\bprocess\.hrtime\b/.test(read.text) && !/\bDate\.now\b/.test(read.text)) continue;
      const match = allowed.find(([needle]) => read.text.includes(needle));
      if (match) used.add(match[0]);
      else offenders.push(`${relative}:${read.line}: ${read.text.trim()}`);
    }
    for (const [needle] of allowed) {
      if (!used.has(needle)) unusedAllowances.push(`${relative}: ${needle}`);
    }
  }
  assert.deepEqual(offenders, [], "world time belongs on simNow(); a real-time read needs a reason in REAL_TIME");
  assert.deepEqual(unusedAllowances, [], "a REAL_TIME entry no line needs any more");
});

test("every monotonic duration clock in the swept files is counted and has a reason", () => {
  const found = {};
  for (const file of SWEPT) {
    const relative = path.relative(SRC, file).split(path.sep).join("/");
    const count = readText(file).filter(({ text }) => DURATION_READ.test(text)).length;
    if (count > 0) found[relative] = count;
  }
  const expected = Object.fromEntries(Object.entries(DURATION_CLOCKS).map(([file, [count]]) => [file, count]));
  assert.deepEqual(found, expected,
    "a duration clock was added or removed: update DURATION_CLOCKS with its count and reason");
  for (const [file, [, reason]] of Object.entries(DURATION_CLOCKS)) {
    assert.ok(reason && reason.length > 10, `${file} needs a reason`);
  }
});

test("every swept file that reads world time requires the clock", () => {
  const missing = SWEPT.filter((file) => {
    const text = fs.readFileSync(file, "utf8");
    return /\bsimNow\(\)/.test(text) && !/const \{ simNow \} = require\(|const simNow = \(\) => require\("(\.\.\/)+modApi"\)/.test(text) &&
      !file.endsWith("livingSimClock.js");
  }).map((file) => path.relative(SRC, file));
  assert.deepEqual(missing, []);
});

test("swept code that is handed no time takes the clock's: a kill credit recorded and consumed on a warped world", () => {
  const { createLivingSimClock, setDefaultLivingSimClock } = require("../src/space/npc/ambientTraffic/livingSimClock");
  const ledger = require("../src/space/npc/ambientTraffic/livingKillCreditLedger");
  const rows = { livingSimClock: { e2eWorld: true, offsetMs: 0 } };
  const store = {
    read: (table, pth) => {
      const key = pth.replace(/^\//, "");
      return key in rows ? { success: true, data: rows[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write: (table, pth, value) => { rows[pth.replace(/^\//, "")] = value; return { success: true }; },
  };
  const clock = createLivingSimClock({ store });
  setDefaultLivingSimClock(clock);
  try {
    const day = 24 * 3_600_000;
    clock.advance(day);
    // Recorded and consumed with no time given: both on the clock, a day ahead
    // of the wall, so the credit is fresh. Stamped at real time it would be a
    // day old and expired.
    assert.equal(ledger.recordPlayerKillCredit("probe-actor-1", 910002), true);
    assert.equal(ledger.consumeKillCredit("probe-actor-1"), 910002);
    // A pass hands the module host's clock time; the same ledger accepts it.
    assert.equal(ledger.recordPlayerKillCredit("probe-actor-2", 910003), true);
    assert.equal(ledger.consumeKillCredit("probe-actor-2", clock.now() + 1_000), 910003);
  } finally {
    setDefaultLivingSimClock(null);
  }
});
