"use strict";

// b22 A1b REOPEN (bundle-end Part 2: ?verify=1 drift 1111, 4,947 of 5,715 pilots
// still "unknown" after hours). Root cause: stale refresh and cold fill shared one
// 5 ms read budget, an evidence epoch made every entry stale every 120 s, and only
// a status read advanced the memo. These rows reproduce it with a cost model of the
// live world (0.065 ms per pilot evaluation, fake clock) and prove the fix:
//   F1 the tick's warm slice converges the memo and then does nothing,
//   F2 a read reserves its budget for never-evaluated pilots,
//   F3 verify reports pending / stale / drift separately and drift means a missed hook.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const census = require(path.join(AT, "livingPopulationCensus"));
const memoModule = require(path.join(AT, "livingStatusMemo"));
const contracts = require(path.join(AT, "livingRoleWorkContracts"));
const placement = require(path.join(AT, "livingFactionPlacementPolicy"));

const NOW = 1_770_000_000_000;
const ROLES = ["hauler", "miner", "escort", "courier", "shuttle", "police"];
const FACTIONS = placement.ACTIVE_FACTION_IDS;
const PILOT_COST_MS = 0.065; // measured live cost of one role-work evaluation
const PILOTS = 5715;

function buildWorld(actorCount, flightCount) {
  const state = { actors: {}, flights: {}, retirements: {}, metrics: {} };
  for (let f = 0; f < flightCount; f += 1) {
    state.flights[`f-${f}`] = {
      flightID: `f-${f}`, phase: f % 3 ? "travelling" : "docked", materialized: false,
      family: "hauler", currentSystemID: 30000142 + (f % 10), actorIDs: [], entityIDs: [],
    };
  }
  for (let i = 0; i < actorCount; i += 1) {
    const flightID = `f-${i % flightCount}`;
    state.actors[`a-${i}`] = {
      actorID: `a-${i}`, role: ROLES[i % ROLES.length], factionID: FACTIONS[i % FACTIONS.length],
      factionName: `F${i % FACTIONS.length}`, corporationID: 1000 + (i % 40),
      corporationName: `C${i % 40}`, homeStationID: 60003760 + (i % 30), currentSystemID: 30000142,
      flightID, legal: i % 7 !== 0,
    };
    state.flights[flightID].actorIDs.push(`a-${i}`);
  }
  return state;
}

function evidenceFor(state) {
  return contracts.buildEvidenceIndex({
    livingState: state,
    economyState: {},
    authorizeActorBase: (actor) => actor.legal === true,
    operatingBlocker: (flight) => (flight && flight.phase === "docked" ? "TEST_DOCKED" : ""),
  });
}

function runCensus(state, evidence, extra = {}) {
  return census.summarizePopulation({
    state, populationTarget: 5000, nowMs: NOW, roleWorkEvidence: evidence,
    resolveActorPresence: () => ({ state: "docked_offline" }),
    buildCapabilities: () => ["haul"],
    shouldHoldReplacementFlight: () => false,
    ...extra,
  });
}

// A fake monotonic clock; every pilot evaluation costs PILOT_COST_MS of it.
function costModel() {
  const model = { ms: 0, calls: 0 };
  const original = contracts.evaluateActor;
  contracts.evaluateActor = (...args) => {
    model.ms += PILOT_COST_MS;
    model.calls += 1;
    return original(...args);
  };
  model.restore = () => { contracts.evaluateActor = original; };
  model.clock = () => model.ms;
  return model;
}

function withModel(fn) {
  const model = costModel();
  try { return fn(model); } finally { model.restore(); }
}

// One read's worth of memo state without recomputing anything the memo can reuse.
function readStats(state, evidence, memo, extra = {}) {
  return runCensus(state, evidence, { memo, ...extra }).work.statusMemo;
}

const TICK_MS = 100;
// The evidence epoch the runtime would use for this many pilots (livingUniverseRuntime
// getStatusEvidenceTtlMs): max(120 s, pilots x 0.065 ms / 3 ms/s).
const epochMsFor = (pilots) => Math.max(120_000, Math.ceil(pilots * PILOT_COST_MS / 3) * 1000);

// Runs the tick loop: wall time advances 100 ms per tick, the epoch rolls over on
// schedule, the warm slice runs once per tick. Returns the per-tick slice costs.
function tickLoop({ state, memo, model, ticks, epochMs, startWall = NOW, hooks = null, warm = true }) {
  const costs = [];
  let wall = startWall;
  let nextEpochAt = startWall + epochMs;
  for (let t = 0; t < ticks; t += 1) {
    wall += TICK_MS;
    if (wall >= nextEpochAt) {
      memo.evidenceIndex(() => evidenceFor(state), wall, { force: true });
      nextEpochAt += epochMs;
    }
    if (hooks) hooks(t, wall);
    const before = model.ms;
    if (warm) census.warmWorkSlice({ state, memo, wallMs: wall, budgetMs: 1 });
    costs.push(model.ms - before);
  }
  return { costs, wall };
}

// Ticks until the sweep has finished once (every pilot current under the current
// epoch), at most `maxTicks`; returns { ticks, converged, wall }.
function tickUntilConverged({ state, memo, model, epochMs, maxTicks, startWall = NOW }) {
  let wall = startWall;
  let nextEpochAt = startWall + epochMs;
  for (let t = 1; t <= maxTicks; t += 1) {
    wall += TICK_MS;
    if (wall >= nextEpochAt) {
      memo.evidenceIndex(() => evidenceFor(state), wall, { force: true });
      nextEpochAt += epochMs;
    }
    census.warmWorkSlice({ state, memo, wallMs: wall, budgetMs: 1 });
    const status = memo.warmStatus();
    if (status.phase === "idle" && status.total > 0) return { ticks: t, converged: true, wall, nextEpochAt };
  }
  return { ticks: maxTicks, converged: false, wall, nextEpochAt };
}

function primedMemo(state, model, options = {}) {
  const memo = memoModule.createStatusMemo({ hrNow: model.clock, ...options });
  memo.bind(state);
  const evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
  // the first Monitor read: leaves the census context (planned legal flags) in the memo
  readStats(state, evidence, memo);
  return { memo, evidence };
}

test("F1 convergence: with the tick slice alone (no further reads) 5,715 pilots reach 0 pending / 0 stale within 2 epochs", () => withModel((model) => {
  const state = buildWorld(PILOTS, 3000);
  const { memo } = primedMemo(state, model);
  const epochMs = epochMsFor(PILOTS);
  const run = tickUntilConverged({ state, memo, model, epochMs, maxTicks: Math.ceil(2 * epochMs / TICK_MS) });
  assert.ok(run.converged, `converged within 2 epochs (${run.ticks} ticks of ${Math.ceil(2 * epochMs / TICK_MS)})`);
  const before = model.calls;
  const stats = readStats(state, memo.evidence, memo);
  assert.equal(stats.pending, 0, `pending (${JSON.stringify(stats)})`);
  assert.equal(stats.stale, 0, `stale (${JSON.stringify(stats)})`);
  assert.equal(stats.recomputed, 0, "a read after convergence re-asks nobody");
  assert.equal(model.calls, before, "no pilot evaluated by that read");
}));

test("F1 cost: slice <= 1 ms per tick (+ one evaluation), <= 3 ms per second amortised, and ZERO work once converged", () => withModel((model) => {
  const state = buildWorld(PILOTS, 3000);
  const { memo } = primedMemo(state, model);
  const epochMs = epochMsFor(PILOTS);
  const busyTicks = Math.ceil(1.5 * epochMs / TICK_MS);
  const { costs, wall } = tickLoop({ state, memo, model, ticks: busyTicks, epochMs });
  const worst = Math.max(...costs);
  assert.ok(worst <= 1 + PILOT_COST_MS * 4 + 1e-9, `worst tick ${worst.toFixed(3)} ms`);
  // amortised: any 10 s window (100 ticks) spends <= 30 ms (+ one tick of overshoot)
  let worstWindow = 0;
  for (let i = 0; i + 100 <= costs.length; i += 25) {
    worstWindow = Math.max(worstWindow, costs.slice(i, i + 100).reduce((a, b) => a + b, 0));
  }
  assert.ok(worstWindow <= 30 + 2 + 0.5, `worst 10 s window ${worstWindow.toFixed(2)} ms (bar 30 + 1 tick)`);
  // converge, then run 300 more ticks inside the same epoch -> nothing evaluated
  const done = tickUntilConverged({ state, memo, model, epochMs, maxTicks: 4000, startWall: wall });
  assert.ok(done.converged);
  const calls = model.calls;
  const visited = memo.warmStatus().rowsVisited;
  const sweeps = memo.warmStatus().sweeps;
  const idleEpoch = epochMs * 1000; // no epoch roll in this window
  tickLoop({ state, memo, model, ticks: 300, epochMs: idleEpoch, startWall: done.wall });
  assert.equal(model.calls, calls, "0 evaluations once nothing is cold, stale or touched");
  assert.equal(memo.warmStatus().rowsVisited, visited, "and not one row even looked at (the slice stops)");
  assert.equal(memo.warmStatus().sweeps, sweeps, "no new sweep starts");
}));

test("F1 touched pilots: a hooked change is re-evaluated by the tick, then the slice goes idle again", () => withModel((model) => {
  const state = buildWorld(1200, 700);
  const { memo } = primedMemo(state, model);
  const epochMs = epochMsFor(1200);
  let { wall } = tickLoop({ state, memo, model, ticks: 400, epochMs: epochMs * 1000 });
  assert.equal(memo.warmStatus().phase, "idle");
  const actor = state.actors["a-5"];
  actor.legal = !actor.legal;
  memo.touchActor(actor.actorID, actor.flightID);
  const calls = model.calls;
  ({ wall } = tickLoop({ state, memo, model, ticks: 20, epochMs: epochMs * 1000, startWall: wall }));
  assert.ok(model.calls > calls, "the touched pilot was re-asked by the tick");
  assert.ok(model.calls - calls <= 20, `only the touched pilot's crew (${model.calls - calls})`);
  const after = model.calls;
  tickLoop({ state, memo, model, ticks: 100, epochMs: epochMs * 1000, startWall: wall });
  assert.equal(model.calls, after, "idle again");
}));

test("F2 read-only convergence: reads alone (no tick slice) fill the cold tail even while every epoch turns the rest stale", () => withModel((model) => {
  const state = buildWorld(PILOTS, 3000);
  const memo = memoModule.createStatusMemo({ hrNow: model.clock });
  memo.bind(state);
  let evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
  let last = null;
  // one read per 6 s; the evidence epoch (120 s) rolls every 20 reads: the live pattern
  for (let read = 1; read <= 400; read += 1) {
    if (read % 20 === 0) evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + read * 6000, { force: true });
    last = readStats(state, evidence, memo);
    if (last.pending === 0) break;
  }
  assert.equal(last.pending, 0, `pending after the reads (${JSON.stringify(last)}); live run stayed at 4947 of 5715`);
}));

function verifyReads(state, memo, evidenceHolder) {
  return (mode) => {
    const evidence = evidenceHolder.evidence;
    if (mode === "served") return { populationCensus: runCensus(state, evidence, { memo }) };
    if (mode === "drained") return { populationCensus: runCensus(state, evidence, { memo, memoDrainMs: 2000 }) };
    return { populationCensus: runCensus(state, evidence, { memo, memoFull: true }) };
  };
}

test("F3 verify: pending and stale are reported separately and are NOT drift; an honest memo has drift 0", () => withModel((model) => {
  const state = buildWorld(2000, 1200);
  const memo = memoModule.createStatusMemo({ hrNow: model.clock });
  memo.bind(state);
  const holder = { evidence: memo.evidenceIndex(() => evidenceFor(state), NOW) };
  readStats(state, holder.evidence, memo); // cold read: most pilots pending
  holder.evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + 1e6, { force: true }); // and a new epoch
  const result = memoModule.runVerify(verifyReads(state, memo, holder));
  assert.ok(result.pending > 0, `served status had pending pilots (${result.pending})`);
  assert.equal(result.drift, 0, `no hook missed: drift 0 (${JSON.stringify(result.differences)})`);
  assert.equal(result.drain.pendingAfter, 0);
  assert.equal(result.complete, true);
  holder.evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + 2e6, { force: true });
  const stale = memoModule.runVerify(verifyReads(state, memo, holder));
  assert.ok(stale.stale > 0, `a new epoch shows as stale (${stale.stale}), reported not failed`);
  assert.equal(stale.drift, 0);
}));

test("F3 verify still detects a missed hook: a current-epoch pilot changed with its hook muted is drift", () => withModel((model) => {
  const state = buildWorld(1200, 700);
  const memo = memoModule.createStatusMemo({ hrNow: model.clock });
  memo.bind(state);
  const holder = { evidence: memo.evidenceIndex(() => evidenceFor(state), NOW) };
  memoModule.runVerify(verifyReads(state, memo, holder)); // brings everything current
  // `legal` feeds the authorise-base evidence through the stand-in only, not the fingerprint
  for (const id of ["a-3", "a-10", "a-17"]) state.actors[id].legal = !state.actors[id].legal; // no hook
  const result = memoModule.runVerify(verifyReads(state, memo, holder));
  assert.ok(result.drift > 0, "muted hook shows as drift");
  const control = memoModule.runVerify(verifyReads(state, memo, holder));
  assert.equal(control.drift, 0, "after the full walk the memo agrees");
}));

test("restart rows: a new state object (reload) and a new process (kill -9 stand-in) both converge by the tick slice within 2 epochs and verify drift 0", () => withModel((model) => {
  const original = buildWorld(PILOTS, 3000);
  const { memo: first } = primedMemo(original, model);
  const epochMs = epochMsFor(PILOTS);
  assert.ok(tickUntilConverged({ state: original, memo: first, model, epochMs, maxTicks: 3000 }).converged);
  // kill -9: the persisted state is read back into a NEW process, with an empty memo
  const reloaded = JSON.parse(JSON.stringify(original));
  const { memo, evidence } = primedMemo(reloaded, model);
  assert.ok(readStats(reloaded, evidence, memo).pending > 0, "the fresh memo starts cold");
  const run = tickUntilConverged({ state: reloaded, memo, model, epochMs, maxTicks: Math.ceil(2 * epochMs / TICK_MS) });
  assert.ok(run.converged, `converged again within 2 epochs (${run.ticks} ticks)`);
  const result = memoModule.runVerify(verifyReads(reloaded, memo, { evidence: memo.evidence }));
  assert.equal(result.pending, 0, JSON.stringify(result));
  assert.equal(result.stale, 0, JSON.stringify(result));
  assert.equal(result.drift, 0, JSON.stringify(result.differences));
  // and a different state object handed to the SAME memo (reload in process) empties it
  const swapped = JSON.parse(JSON.stringify(original));
  memo.bind(swapped);
  assert.equal(memo.size, 0, "state swap empties the memo");
}));

test("control: honest 1,000-step run with hooks firing; tick slice + verify drift 0 throughout", () => withModel((model) => {
  const state = buildWorld(1500, 900);
  const { memo } = primedMemo(state, model);
  const epochMs = epochMsFor(1500);
  let s = 12345;
  const random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const ids = Object.keys(state.actors);
  tickLoop({
    state, memo, model, ticks: 1000, epochMs,
    hooks: () => {
      const actor = state.actors[ids[Math.floor(random() * ids.length)]];
      actor.legal = !actor.legal;
      memo.touchActor(actor.actorID, actor.flightID);
    },
  });
  const result = memoModule.runVerify(verifyReads(state, memo, { evidence: memo.evidence }));
  assert.equal(result.drift, 0, JSON.stringify(result.differences));
}));

test("C4 epoch scaling: epoch = max(configured, pilots x 0.065 ms / 3 ms/s); 20k pilots keeps the slice at <= 3 ms/s", () => {
  assert.equal(memoModule.evidenceEpochMs(120_000, 5715), 124_000);
  assert.equal(memoModule.evidenceEpochMs(120_000, 1000), 120_000, "small worlds keep the configured epoch");
  const epoch20k = memoModule.evidenceEpochMs(120_000, 20_000);
  assert.ok(epoch20k >= 433_000 && epoch20k <= 435_000, `20k pilots: ${epoch20k} ms`);
  assert.ok(20_000 * PILOT_COST_MS / (epoch20k / 1000) <= 3.001, "refresh cost per second at 20k pilots");
  assert.ok(5715 * PILOT_COST_MS / (memoModule.evidenceEpochMs(120_000, 5715) / 1000) <= 3.001);
});

test("C3 over-budget tick: a tick that already used more than half of its 100 ms gets no warm slice", () => {
  assert.equal(memoModule.shouldWarmTick(10), true);
  assert.equal(memoModule.shouldWarmTick(50), true);
  assert.equal(memoModule.shouldWarmTick(51), false);
});
