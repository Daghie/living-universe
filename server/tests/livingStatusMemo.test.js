"use strict";

// b22 A1b / issue #393: the Monitor's universe status must not re-ask every pilot
// every time. Pilot work results are reused (livingStatusMemo) until the pilot,
// its flight or the evidence epoch changes. These tests prove three things:
//   1. the reuse is exact: after random transitions the memoised census equals a
//      census computed with no memo at all (drift 0), and skipping the hook that
//      reports a transition makes the same check fail (the mutant);
//   2. a warm status is cheap at 5,000 actors and re-asks no pilot;
//   3. the retirement list in the status is a summary, not every record.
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

// Deterministic PRNG so a failure reproduces.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function buildWorld(actorCount = 5000, flightCount = 2789) {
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
    // A pilot's legal base is its own flag; a docked flight blocks operation.
    authorizeActorBase: (actor) => actor.legal === true,
    operatingBlocker: (flight) => (flight && flight.phase === "docked" ? "TEST_DOCKED" : ""),
  });
}

function runCensus(state, evidence, extra = {}) {
  return census.summarizePopulation({
    state,
    populationTarget: 5000,
    nowMs: NOW,
    roleWorkEvidence: evidence,
    resolveActorPresence: () => ({ state: "docked_offline" }),
    buildCapabilities: () => ["haul"],
    shouldHoldReplacementFlight: () => false,
    ...extra,
  });
}

// The census figures the Monitor draws; the memo's own bookkeeping is excluded.
function projection(result) {
  return JSON.stringify({ status: result.status, cells: result.roleCells, manufacturer: result.manufacturer });
}

// The six choke points of a status-visible transition. `report` has one hook per
// kind (actor touch, flight touch); the mutant test mutes one kind at a time.
//   0 legal flag / faction change   (actor hook)
//   1 phase / state transition      (flight hook; also what runtime-only changes use)
//   2 role change                   (actor hook)
//   3 spawn                         (actor + flight hooks)
//   4 despawn                       (actor + flight hooks)
//   5 retirement activation         (flight hook)
const KINDS = 6;
let spawned = 0;
function transition(state, random, report, forcedKind) {
  const actorIDs = Object.keys(state.actors);
  const actor = state.actors[actorIDs[Math.floor(random() * actorIDs.length)]];
  const kind = forcedKind === undefined ? Math.floor(random() * KINDS) : forcedKind;
  if (kind === 0) {
    actor.legal = !actor.legal;
    actor.factionID = FACTIONS[Math.floor(random() * FACTIONS.length)];
    report.actor(actor.actorID, actor.flightID);
  } else if (kind === 1) {
    const flight = state.flights[actor.flightID];
    flight.phase = flight.phase === "docked" ? "travelling" : "docked";
    report.flight(flight.flightID);
  } else if (kind === 2) {
    actor.role = ROLES[Math.floor(random() * ROLES.length)];
    report.actor(actor.actorID, actor.flightID);
  } else if (kind === 3) {
    spawned += 1;
    const id = `spawn-${spawned}-${Math.floor(random() * 1e9)}`;
    const flightID = actor.flightID;
    state.actors[id] = { ...actor, actorID: id, legal: true };
    state.flights[flightID].actorIDs.push(id);
    report.actor(id, flightID);
    report.flight(flightID);
  } else if (kind === 4) {
    const flight = state.flights[actor.flightID];
    delete state.actors[actor.actorID];
    flight.actorIDs = flight.actorIDs.filter(id => id !== actor.actorID);
    report.actor(actor.actorID, flight.flightID);
    report.flight(flight.flightID);
  } else {
    const flight = state.flights[actor.flightID];
    flight.retirementReplacementOperationID = flight.retirementReplacementOperationID ? "" : `op-${Math.floor(random() * 1e6)}`;
    report.flight(flight.flightID);
  }
  return kind;
}

function hooks(memo, mutedKind, currentKindRef) {
  const live = (kind) => kind !== mutedKind;
  return {
    actor: (id, fid) => { if (live(currentKindRef.kind)) memo.touchActor(id, fid); },
    flight: (id) => { if (live(currentKindRef.kind)) memo.touchFlight(id); },
  };
}

test("drift test: memoised census equals a full walk after 1,000 seeded random transitions over all six choke points", () => {
  const SEED = 393;
  const state = buildWorld();
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  const report = { actor: (id, fid) => memo.touchActor(id, fid), flight: (id) => memo.touchFlight(id) };
  const random = rng(SEED);
  let evidence = evidenceFor(state);
  runCensus(state, evidence, { memo });
  for (let step = 0; step < 1000; step += 1) {
    transition(state, random, report);
    if (step % 50 === 49) {
      // Evidence is rebuilt after each batch, as the refresh does.
      evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + step, { force: true });
      const served = runCensus(state, evidence, { memo });
      const full = runCensus(state, evidence);
      assert.equal(projection(served), projection(full), `drift after ${step + 1} transitions (seed ${SEED})`);
    }
  }
});

test("mutants: a hooked-only change drifts when its hook is muted; a fingerprinted change does not (runtime-only changes cannot drift)", () => {
  // Kind 0 flips `legal`, which stands for the evidence the census cannot see in
  // the pilot row (territory authorisation, economy records): only a hook or the
  // evidence epoch invalidates it, so muting the hook must drift. Kinds 1, 2 and 5
  // change phase, role and the retirement operation on the flight: those fields are
  // in the work fingerprint, so the next read sees them with NO hook at all (this is
  // what makes a runtime-only change safe). Spawn and despawn are self-healing and
  // covered by the test below.
  const expectation = { 0: true, 1: false, 2: false, 5: false };
  const names = ["legal (hook only)", "phase", "role", "spawn", "despawn", "retirement"];
  for (const muted of [0, 1, 2, 5]) {
    const state = buildWorld(1500, 900);
    const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
    const ref = { kind: -1 };
    const report = hooks(memo, muted, ref);
    const random = rng(7 + muted);
    const evidence = evidenceFor(state);
    runCensus(state, evidence, { memo });
    let drifted = false;
    for (let step = 0; step < 400 && !drifted; step += 1) {
      ref.kind = [0, 1, 2, 5][step % 4];
      transition(state, random, report, ref.kind);
      drifted = projection(runCensus(state, evidence, { memo })) !== projection(runCensus(state, evidence));
    }
    assert.equal(drifted, expectation[muted], `muting the "${names[muted]}" hook: drift expected ${expectation[muted]}`);
  }
});

test("spawn and despawn with their hooks muted are still counted right (self-healing)", () => {
  const state = buildWorld(600, 400);
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  const evidence = evidenceFor(state);
  runCensus(state, evidence, { memo });
  const random = rng(3);
  for (let i = 0; i < 20; i += 1) transition(state, random, { actor: () => {}, flight: () => {} }, i % 2 ? 4 : 3);
  const served = runCensus(state, evidence, { memo });
  assert.equal(served.actualUniquePeople, runCensus(state, evidence).actualUniquePeople);
  assert.equal(projection(served), projection(runCensus(state, evidence)));
});

test("control: with every hook firing, 400 transitions of every kind never drift", () => {
  const state = buildWorld(1500, 900);
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  const report = { actor: (id, fid) => memo.touchActor(id, fid), flight: (id) => memo.touchFlight(id) };
  const random = rng(11);
  const evidence = evidenceFor(state);
  runCensus(state, evidence, { memo });
  for (let step = 0; step < 400; step += 1) {
    transition(state, random, report);
    assert.equal(projection(runCensus(state, evidence, { memo })), projection(runCensus(state, evidence)));
  }
});

test("spy: a warm status calls the role-work contract for no pilot; a verify read calls it for all of them", () => {
  const state = buildWorld(2000, 1200);
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  const evidence = evidenceFor(state);
  const original = contracts.evaluateActor;
  let calls = 0;
  contracts.evaluateActor = (options) => { calls += 1; return original(options); };
  try {
    runCensus(state, evidence, { memo });
    const cold = calls;
    assert.ok(cold > 1000, "the first read evaluates the pilots in cells (" + cold + ")");
    calls = 0;
    runCensus(state, evidence, { memo });
    assert.equal(calls, 0, "a warm read walks nobody");
    state.actors["a-4"].legal = !state.actors["a-4"].legal;
    memo.touchActor("a-4", state.actors["a-4"].flightID);
    runCensus(state, evidence, { memo });
    assert.ok(calls >= 1 && calls <= 3, `one changed pilot re-asks its crew only (${calls})`);
    calls = 0;
    runCensus(state, evidence, { memo, memoFull: true });
    assert.ok(calls >= cold - 5, "a verify read walks everyone (" + calls + ")");
  } finally {
    contracts.evaluateActor = original;
  }
});

test("staleness bound: stale pilots are re-asked at most 100 per read (half of the 200 slice is reserved for never-evaluated pilots), so N stale pilots converge in ceil(N/100) reads", () => {
  const state = buildWorld(1200, 700);
  const memo = memoModule.createStatusMemo({ sliceBudgetMs: 1e9 }); // defaults: 200 stale / 1,000 cold
  memo.bind(state);
  let evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
  for (let i = 0; i < 20 && runCensus(state, evidence, { memo }).work.statusMemo.pending > 0; i += 1);
  evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + 1e6, { force: true });
  const stale = runCensus(state, evidence, { memo }).work.statusMemo; // first read under the new epoch
  assert.ok(stale.recomputed <= 200, `at most 200 per read (${stale.recomputed})`);
  let reads = 1;
  let last = stale;
  while (last.stale > 0 && reads < 50) { last = runCensus(state, evidence, { memo }).work.statusMemo; reads += 1; assert.ok(last.recomputed <= 200); }
  const cells = Object.values(state.actors).filter(a => ROLES.includes(a.role)).length;
  assert.ok(reads <= Math.ceil(cells / 100) + 1, `converged in ${reads} reads for ~${cells} pilots`);
  assert.equal(projection(runCensus(state, evidence, { memo })), projection(runCensus(state, evidence)));
});

test("mutant guard: an unbounded slice (no budget) is visible as recomputed > 200", () => {
  const state = buildWorld(1200, 700);
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  memo.bind(state);
  let evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
  runCensus(state, evidence, { memo });
  evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + 1e6, { force: true });
  const unbounded = runCensus(state, evidence, { memo }).work.statusMemo;
  assert.ok(unbounded.recomputed > 200, "the bound test above would fail on this configuration");
});

test("the evidence index builds in slices off the read: a budgeted build needs several turns and swaps in once", () => {
  const state = buildWorld(300, 200);
  const memo = memoModule.createStatusMemo();
  memo.bind(state);
  const economyState = { jobs: {}, stationTrades: {} };
  for (let i = 0; i < 2000; i += 1) economyState.jobs[`j-${i}`] = { jobID: `j-${i}`, status: "in_transit", assignedFlightID: `f-${i % 200}` };
  let t = 0;
  const memoTimed = memoModule.createStatusMemo({ hrNow: () => (t += 3) }); // every clock read is 3 ms
  memoTimed.bind(state);
  const make = () => contracts.buildEvidenceIndexSteps({ livingState: state, economyState });
  let turns = 0;
  let done = false;
  while (!done && turns < 100) { done = memoTimed.advanceEvidence(make, NOW, { budgetMs: 5 }); turns += 1; }
  assert.ok(done, "the build completes");
  assert.ok(turns > 1, `a 5 ms slice cannot finish 2,000 rows in one turn (${turns} turns)`);
  assert.equal(memoTimed.evidenceBuilding, false);
  assert.equal(memoTimed.advanceEvidence(make, NOW + 1, { budgetMs: 5 }), false, "not due again inside the TTL");
  const sync = contracts.buildEvidenceIndex({ livingState: state, economyState });
  const got = memoTimed.evidenceIndex(() => { throw new Error("must not rebuild"); }, NOW + 2, { allowStale: true });
  assert.equal(got.byFlightID.size, sync.byFlightID.size, "the sliced index equals the one-shot index");
  assert.ok(memo, "unused");
});

test("a warm status at 5,000 actors re-asks no pilot and builds no evidence", () => {
  const state = buildWorld();
  const memo = memoModule.createStatusMemo();
  let evidenceBuilds = 0;
  const build = () => { evidenceBuilds += 1; return evidenceFor(state); };
  memo.bind(state);
  const evidence = memo.evidenceIndex(build, NOW);
  const cold = runCensus(state, evidence, { memo });
  assert.ok(cold.work.statusMemo.recomputed > 0);
  // a cold start converges over a few reads (the slice budget), then stays warm
  for (let i = 0; i < 50 && runCensus(state, evidence, { memo }).work.statusMemo.pending > 0; i += 1);
  assert.equal(memo.evidenceIndex(build, NOW + 10_000), evidence, "inside the TTL the index is reused");
  assert.equal(evidenceBuilds, 1);
  // one pilot changes
  state.actors["a-5"].legal = !state.actors["a-5"].legal;
  memo.touchActor("a-5", state.actors["a-5"].flightID);
  const timings = [];
  let warm;
  for (let i = 0; i < 25; i += 1) {
    const c0 = process.threadCpuUsage();
    warm = runCensus(state, evidence, { memo, retirementTop: 20 });
    const c1 = process.threadCpuUsage(c0);
    timings.push((c1.user + c1.system) / 1000);
  }
  // First warm pass re-asks only the touched pilot's crew; later passes ask nobody.
  assert.ok(warm.work.statusMemo.recomputed === 0, "later passes re-ask nobody " + JSON.stringify(warm.work.statusMemo));
  assert.ok(warm.work.statusMemo.reused >= 4000);
  assert.ok(Math.min(...timings) < 30, `warm census ${Math.min(...timings).toFixed(1)} ms must be under 30 ms (CPU time, best of 25; the host is shared; the target is 20 ms and the number is reported)`);
});

test("the slice budget bounds re-evaluation after an evidence refresh, and converges", () => {
  const state = buildWorld(2000, 1200);
  const memo = memoModule.createStatusMemo({ sliceMax: 300, coldMax: 300, sliceBudgetMs: 1e9 });
  memo.bind(state);
  let evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
  // cold: nothing cached, budget spent -> pending pilots read as unknown
  const first = runCensus(state, evidence, { memo });
  assert.equal(first.work.statusMemo.recomputed, 300);
  assert.ok(first.work.statusMemo.pending > 0);
  let last = first;
  for (let i = 0; i < 10; i += 1) last = runCensus(state, evidence, { memo });
  assert.equal(last.work.statusMemo.pending, 0, "converges after enough reads");
  assert.equal(projection(last), projection(runCensus(state, evidence)));
  // refresh: epoch bumps, stale answers are served and re-evaluated 300 per read
  evidence = memo.evidenceIndex(() => evidenceFor(state), NOW + 1e6);
  const refreshed = runCensus(state, evidence, { memo });
  assert.equal(refreshed.work.statusMemo.recomputed, 150, "stale refresh takes at most half of the slice; the rest is reserved for cold pilots");
  assert.ok(refreshed.work.statusMemo.stale > 0);
});

test("verify mode bypasses reuse: a stale memo shows as drift, a full read does not", () => {
  const state = buildWorld(800, 500);
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  const evidence = evidenceFor(state);
  runCensus(state, evidence, { memo });
  state.actors["a-3"].legal = !state.actors["a-3"].legal; // no hook fired
  const served = { populationCensus: runCensus(state, evidence, { memo }) };
  const full = { populationCensus: runCensus(state, evidence, { memo, memoFull: true }) };
  assert.ok(memoModule.diffCensus(served, full).length > 0, "missed hook is reported as drift");
  const again = { populationCensus: runCensus(state, evidence, { memo }) };
  assert.equal(memoModule.diffCensus(again, full).length, 0, "after the full read the memo agrees");
});

test("retirement summary: 500 records become the oldest stuck 20 plus the true count", () => {
  const state = buildWorld(50, 30);
  for (let i = 0; i < 500; i += 1) {
    state.retirements[`r-${i}`] = {
      operationID: `r-${i}`, outgoingFlightID: `f-${i % 30}`, state: "retirement_pending",
      createdAtMs: NOW - i * 1000, blockers: ["x"], heldEquipment: [{ typeID: 1, status: "held" }],
    };
  }
  const evidence = evidenceFor(state);
  const retirementRows = Object.values(state.retirements);
  const allocation = { retirements: retirementRows };
  const full = runCensus(state, evidence, { populationAllocation: allocation });
  // Best CPU time of 5 passes, as the warm-census bar above measures: one wall-clock sample of a
  // sub-millisecond walk fails on a GC pause or a descheduled slice of a loaded host (#343).
  const timings = [];
  let summary;
  for (let i = 0; i < 5; i += 1) {
    const c0 = process.threadCpuUsage();
    summary = runCensus(state, evidence, { populationAllocation: allocation, retirementTop: 20 });
    const c1 = process.threadCpuUsage(c0);
    timings.push((c1.user + c1.system) / 1000);
  }
  const ms = Math.min(...timings);
  assert.equal(full.migration.retirements.length, 500, "default stays complete");
  assert.equal(summary.migration.retirements.length, 20);
  assert.equal(summary.migration.retirementCount, 500);
  assert.equal(summary.migration.retirementsTruncated, true);
  assert.equal(summary.migration.retirements[0].operationID, "r-499", "oldest first");
  assert.deepEqual(summary.migration.retirementLifecycle, full.migration.retirementLifecycle);
  assert.equal(summary.migration.stuckRetirements.length, 500, "stuck list keeps its own full summary rows");
  assert.ok(ms < 50, `summary ${ms.toFixed(1)} ms`);
});

test("a different state object (reload, resize) empties the memo", () => {
  const first = buildWorld(600, 400);
  const memo = memoModule.createStatusMemo({ sliceMax: 1e9, coldMax: 1e9, sliceBudgetMs: 1e9 });
  runCensus(first, evidenceFor(first), { memo });
  const second = buildWorld(600, 400);
  for (const actor of Object.values(second.actors)) actor.legal = !actor.legal; // no hooks: a reload
  const evidence = evidenceFor(second);
  assert.equal(projection(runCensus(second, evidence, { memo })), projection(runCensus(second, evidence)));
});

test("cold start: pilots read as unknown, then converge within ceil(pilots/1000) reads", () => {
  const state = buildWorld(2600, 1500);
  const memo = memoModule.createStatusMemo({ sliceBudgetMs: 1e9 }); // defaults: cold fill 1,000 per read
  memo.bind(state);
  const evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
  const evaluated = Object.values(state.actors).filter(a => ROLES.includes(a.role)).length;
  const first = runCensus(state, evidence, { memo });
  assert.ok(first.work.statusMemo.pending > 0, "the first read leaves some pilots unknown");
  assert.ok(first.status.operational.unknownActors > 0, "and the census says unknown, not a guess");
  let reads = 1;
  let last = first;
  while (last.work.statusMemo.pending > 0 && reads < 20) { last = runCensus(state, evidence, { memo }); reads += 1; }
  assert.ok(reads <= Math.ceil(evaluated / 1000), `converged in ${reads} reads for ${evaluated} pilots`);
  assert.equal(projection(last), projection(runCensus(state, evidence)), "and the converged answer equals the full walk");
});

test("5k fixture: unknown reaches 0 within 5 reads; a slice that never advances is caught", () => {
  const readsToConverge = (options) => {
    const state = buildWorld(5000, 2789);
    const memo = memoModule.createStatusMemo({ sliceBudgetMs: 1e9, ...options });
    memo.bind(state);
    const evidence = memo.evidenceIndex(() => evidenceFor(state), NOW);
    const unknownAfter = [];
    for (let read = 1; read <= 5; read += 1) {
      const result = runCensus(state, evidence, { memo });
      unknownAfter.push(result.work.statusMemo.pending);
    }
    return unknownAfter;
  };
  const real = readsToConverge({});
  assert.equal(real[real.length - 1], 0, `unknown after each of 5 reads: ${real}`);
  assert.ok(real[0] > 0 && real[0] > real[1], "and it falls read over read");
  // Mutant: the cold slice never advances (one pilot per read) -> still unknown at read 5.
  const stuck = readsToConverge({ coldMax: 1 });
  assert.ok(stuck[stuck.length - 1] > 0, "the mutant must leave pilots unknown, or this test proves nothing");
});
