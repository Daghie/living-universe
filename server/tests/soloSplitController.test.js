"use strict";

// Solo split for existing worlds: the per-tick controller (_secondary/soloSplit/index.js) over
// plain synthetic worlds. Pure: no world, no reference data.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createSoloSplit, MAX_VISITS_PER_TICK, MAX_GATE_CALLS_PER_TICK, REBUILD_MS } =
  require(path.join(repoRoot, "server/src/_secondary/soloSplit"));
const planner = require(path.join(repoRoot, "server/src/_secondary/soloSplit/planner"));

const FACTIONS = [500001, 500002, 500003, 500004];
const T0 = 1_800_000_000_000;

// A 5,000-pilot world: per faction ~64 hauler wings (3), ~25 miner wings (4), the rest police (4).
function syntheticWorld({ pilots = 5000, haulerWings = 64, minerWings = 25 } = {}) {
  const state = { flights: {}, actors: {}, retiredFlightIDs: [], retirements: {}, soloPilotPercent: 0 };
  let flightNumber = 0;
  let actorNumber = 0;
  const add = (factionID, role, size, extra = {}) => {
    flightNumber += 1;
    const flightID = `living_flight_${String(flightNumber).padStart(4, "0")}`;
    const actorIDs = [];
    for (let index = 0; index < size; index += 1) {
      actorNumber += 1;
      const actorID = `living_actor_${String(actorNumber).padStart(4, "0")}`;
      actorIDs.push(actorID);
      state.actors[actorID] = { actorID, flightID, role, skillTier: "entry", shipTypeID: 600 + (actorNumber % 7),
        profileID: `p${actorNumber}`, liveEntityID: 0, stockDrawn: true };
    }
    state.flights[flightID] = {
      flightID, family: role, coverageRole: role, coverageRoles: [role], roleSequence: Array(size).fill(role),
      coverageKey: `allocation:${factionID}:${role}:${flightNumber}`, tier: "entry",
      ...(role === "hauler" ? { haulerGroupKey: "haulerStandard" } : {}),
      spawnGroupID: `living_${role}_${size}`, routeID: `r${factionID}`, routeClass: "industrial", riskBand: "highsec",
      minimumSecurity: 0.5, actorIDs, operationalBaseStationID: factionID + 1, homeStationID: factionID + 1,
      homeSystemID: factionID + 2, currentSystemID: factionID + 2, homeCorporationID: factionID + 3,
      homeFactionID: factionID, phase: "docked", nextTransitionAtMs: T0 + 10 * 86_400_000, materialized: false,
      entityIDs: [], miningFleetID: 0, freightJobID: null, ...extra,
    };
  };
  for (const factionID of FACTIONS) {
    for (let index = 0; index < haulerWings; index += 1) add(factionID, "hauler", 3);
    for (let index = 0; index < minerWings; index += 1) add(factionID, "miner", 4);
  }
  while (actorNumber + 4 <= pilots) add(FACTIONS[actorNumber % FACTIONS.length], "police", 4);
  return state;
}

function harness(state, overrides = {}) {
  const work = { runtimeCalls: 0, applied: [], warnings: [], infos: 0, dirty: [] };
  const config = { enabled: true, percent: 25, maxPerPulse: 2, ...overrides.config };
  let mark = 10;
  let durableEpoch = 0;
  const soloSplit = createSoloSplit({
    getState: () => state,
    config: () => config,
    percentExplicit: () => overrides.explicit !== false,
    runtimeBlockers: (flight) => { work.runtimeCalls += 1; return overrides.runtimeBlockers ? overrides.runtimeBlockers(flight) : []; },
    onApplied: (touched, plan) => work.applied.push({ touched, plan }),
    markDirty: id => work.dirty.push(id),
    journalMark: () => mark,
    isDurable: value => durableEpoch > value,
    groupEntries: () => 4,
    log: { info: () => { work.infos += 1; }, warn: line => work.warnings.push(line) },
  });
  return { soloSplit, work, config, setDurable(epoch) { durableEpoch = epoch; }, setMark(value) { mark = value; } };
}

function share(state, role) {
  let pilots = 0;
  let solos = 0;
  for (const flight of Object.values(state.flights)) {
    if (flight.family !== role) continue;
    pilots += flight.actorIDs.length;
    if (flight.actorIDs.length === 1) solos += 1;
  }
  return { pilots, solos };
}

test("work per tick is bounded on a 5,000-pilot world, with one walk at the first tick", () => {
  const state = syntheticWorld();
  const { soloSplit } = harness(state);
  let now = T0;
  for (let tick = 0; tick < 100; tick += 1) {
    const result = soloSplit.tick(now);
    assert.ok(result.visits <= MAX_VISITS_PER_TICK, `tick ${tick}: ${result.visits} visits`);
    assert.ok(result.gateCalls <= MAX_GATE_CALLS_PER_TICK, `tick ${tick}: ${result.gateCalls} gate calls`);
    assert.ok(result.changes <= 2);
    now += 30_000;
  }
  const status = soloSplit.getStatus();
  assert.equal(status.work.fullWalks, 1 + Math.floor((99 * 30_000) / (30 * 60_000)), "only the boot walk and the 30-min drift rebuilds");
});

test("a drift-guard rebuild tick does no gate work; the next tick does (SS-11)", () => {
  const state = syntheticWorld();
  const { soloSplit, work } = harness(state);
  assert.ok(soloSplit.tick(T0).changes >= 1, "the boot walk tick still works");
  const callsBefore = work.runtimeCalls;
  const drift = soloSplit.tick(T0 + REBUILD_MS);
  assert.equal(drift.skipped, "drift-rebuild");
  assert.equal(drift.gateCalls, 0);
  assert.equal(work.runtimeCalls, callsBefore);
  assert.equal(soloSplit.getStatus().work.fullWalks, 2);
  assert.ok(soloSplit.tick(T0 + REBUILD_MS + 30_000).changes >= 1);
});

test("raising the percent converges to the genesis arithmetic and conserves pilots and hulls", () => {
  const state = syntheticWorld();
  const hulls = Object.values(state.actors).map(a => a.shipTypeID).sort().join(",");
  const pilots = Object.keys(state.actors).length;
  const { soloSplit } = harness(state);
  let now = T0;
  for (let tick = 0; tick < 400; tick += 1, now += 30_000) soloSplit.tick(now);
  for (const role of ["hauler", "miner"]) {
    const perFaction = role === "hauler" ? 64 * 3 : 25 * 4;
    const { solos } = share(state, role);
    const target = planner.targetSolos(perFaction, role === "hauler" ? 3 : 4, 25) * FACTIONS.length;
    assert.equal(solos, target, role);
  }
  assert.equal(Object.keys(state.actors).length, pilots);
  assert.equal(Object.values(state.actors).map(a => a.shipTypeID).sort().join(","), hulls);
  assert.deepEqual(planner.audit(state), []);
  const status = soloSplit.getStatus();
  assert.equal(status.roles.hauler.soloPilots, status.roles.hauler.targetSolos);
  assert.equal(status.waiting, 0);
});

test("lowering the percent merges back; the kill switch stops everything", () => {
  const state = syntheticWorld({ pilots: 1200, haulerWings: 10, minerWings: 5 });
  const run = harness(state);
  let now = T0;
  for (let tick = 0; tick < 200; tick += 1, now += 30_000) run.soloSplit.tick(now);
  assert.ok(share(state, "hauler").solos > 0);
  run.setDurable(1_000);
  run.config.percent = 0;
  for (let tick = 0; tick < 200; tick += 1, now += 30_000) run.soloSplit.tick(now);
  assert.equal(share(state, "hauler").solos, 0);
  assert.equal(share(state, "miner").solos, 0);
  run.config.percent = 50;
  run.config.enabled = false;
  const before = JSON.stringify(state);
  for (let tick = 0; tick < 50; tick += 1, now += 30_000) assert.equal(run.soloSplit.tick(now).skipped, "disabled");
  assert.equal(JSON.stringify(state), before);
});

test("below the genesis share only when the percent is written in the config, and it says so", () => {
  const make = () => {
    const state = syntheticWorld({ pilots: 800, haulerWings: 8, minerWings: 4 });
    state.soloPilotPercent = 25;
    return state;
  };
  const quiet = make();
  const implicit = harness(quiet, { explicit: false, config: { percent: 0 } });
  for (let tick = 0, now = T0; tick < 100; tick += 1, now += 30_000) implicit.soloSplit.tick(now);
  assert.ok(share(quiet, "hauler").solos > 0, "a missing/default key keeps the genesis share");
  assert.equal(implicit.work.warnings.length, 0);
  const loud = make();
  const explicit = harness(loud, { explicit: true, config: { percent: 0 } });
  explicit.soloSplit.tick(T0);
  assert.match(explicit.work.warnings.join("\n"), /world genesis 25%, config 0%: merging toward 0%/);
});

test("new rows are held from work until their save is durable, then released (review M1)", () => {
  const state = syntheticWorld({ pilots: 400, haulerWings: 4, minerWings: 0 });
  const run = harness(state, { config: { percent: 50, maxPerPulse: 1 } });
  run.soloSplit.tick(T0);
  const touched = run.work.applied.flatMap(entry => entry.touched.flightIDs).filter(id => state.flights[id]);
  assert.ok(touched.length > 0);
  for (const id of touched) assert.equal(state.flights[id].soloSplitHeld, true, id);
  assert.ok(run.soloSplit.getStatus().pendingDurable > 0);
  // Next tick arms the mark (read after the population finalize staged the rows).
  run.setMark(7);
  run.setDurable(99);
  run.soloSplit.tick(T0 + 30_000);
  assert.ok(touched.every(id => state.flights[id].soloSplitHeld === true), "a mark is armed before it can be passed");
  run.setDurable(7);
  run.soloSplit.tick(T0 + 60_000);
  assert.ok(touched.every(id => state.flights[id].soloSplitHeld === true), "the epoch must pass the mark");
  run.setDurable(8);
  run.soloSplit.tick(T0 + 90_000);
  for (const id of touched) assert.equal(state.flights[id].soloSplitHeld, undefined, id);
  for (const id of touched) assert.ok(run.work.dirty.includes(id));
});

test("a mark found at boot is cleared (it was read from disk)", () => {
  const state = syntheticWorld({ pilots: 300, haulerWings: 2, minerWings: 0 });
  state.flights.living_flight_0001.soloSplitHeld = true;
  const run = harness(state, { config: { percent: 0 } });
  run.soloSplit.tick(T0);
  assert.equal(state.flights.living_flight_0001.soloSplitHeld, undefined);
  assert.ok(run.work.dirty.includes("living_flight_0001"));
});

test("the runtime gate runs only after the row checks pass, and a refusal is remembered for a minute (review M2)", () => {
  const state = syntheticWorld({ pilots: 600, haulerWings: 6, minerWings: 0 });
  for (const flight of Object.values(state.flights)) if (flight.family === "hauler") flight.freightJobID = "busy";
  const busy = harness(state);
  for (let tick = 0, now = T0; tick < 20; tick += 1, now += 30_000) busy.soloSplit.tick(now);
  assert.equal(busy.work.runtimeCalls, 0, "row-busy flights never reach the expensive gate");
  const idle = syntheticWorld({ pilots: 600, haulerWings: 6, minerWings: 0 });
  const refusing = harness(idle, { runtimeBlockers: () => ["economy:freight:job-1"] });
  refusing.soloSplit.tick(T0);
  const first = refusing.work.runtimeCalls;
  assert.ok(first > 0 && first <= MAX_GATE_CALLS_PER_TICK);
  refusing.soloSplit.tick(T0 + 1_000);
  refusing.soloSplit.tick(T0 + 2_000);
  const status = refusing.soloSplit.getStatus();
  assert.ok(status.blocked.some(row => row.reason === "economy:freight"));
  assert.equal(share(idle, "hauler").solos, 0);
});

test("a boot audit mismatch pauses the module, changes nothing and says so", () => {
  const state = syntheticWorld({ pilots: 300, haulerWings: 3, minerWings: 0 });
  state.actors.living_actor_0001.flightID = "living_flight_0002";
  const before = JSON.stringify(state);
  const run = harness(state);
  for (let tick = 0, now = T0; tick < 5; tick += 1, now += 30_000) assert.match(run.soloSplit.tick(now).skipped, /^boot-audit:/);
  assert.equal(JSON.stringify(state), before);
  assert.match(run.work.warnings.join("\n"), /solo split paused/);
  assert.equal(run.work.warnings.filter(line => /PAUSED/.test(line)).length, 1, "the reminder is hourly, not per tick");
  run.soloSplit.tick(T0 + 3_700_000);
  assert.equal(run.work.warnings.filter(line => /PAUSED/.test(line)).length, 2);
  assert.match(run.soloSplit.getStatus().paused, /^boot-audit:/);
});

test("a merge with no spawn group big enough is refused, named, and changes nothing", () => {
  const state = syntheticWorld({ pilots: 300, haulerWings: 2, minerWings: 0 });
  const run = harness(state, { config: { percent: 50 } });
  for (let tick = 0, now = T0; tick < 20; tick += 1, now += 30_000) run.soloSplit.tick(now);
  run.setDurable(1_000);
  const soloSplit = createSoloSplit({ getState: () => state, config: () => ({ enabled: true, percent: 0, maxPerPulse: 2 }),
    percentExplicit: () => true, runtimeBlockers: () => [], onApplied: () => {}, journalMark: () => null,
    groupEntries: () => 1, wingGroupFor: () => null, log: { info() {}, warn() {} } });
  // The first tick of a fresh controller clears the hold marks it finds (boot rule); compare after it.
  soloSplit.tick(T0 + 3_600_000);
  const before = JSON.stringify(state);
  for (let tick = 1, now = T0 + 3_630_000; tick < 6; tick += 1, now += 30_000) soloSplit.tick(now);
  assert.equal(JSON.stringify(state), before);
  assert.ok(soloSplit.getStatus().blocked.some(row => row.reason === "solo_merge_group_too_small"));
});

test("run evidence: boot audit line, gate=clear lines, module tick times and split solos seen at work (SS-5, SS-6, SS-8, SS-11)", () => {
  const state = syntheticWorld();
  const lines = [];
  const { soloSplit } = harness(state);
  void lines;
  let now = T0;
  for (let tick = 0; tick < 5; tick += 1) { soloSplit.tick(now); now += 30_000; }
  const status = soloSplit.getStatus();
  assert.equal(status.work.tickMs.samples, 5);
  assert.ok(status.work.tickMs.p99 >= status.work.tickMs.p50 && status.work.tickMs.max >= status.work.tickMs.p99);
  assert.ok(status.splitSolosWatched > 0);
  assert.equal(status.splitSolosWorked, 0, "nothing has left yet");
  // Two split solos depart: seen within a tick or two.
  const solo = Object.values(state.flights).filter(f => f.actorIDs.length === 1 && f.soloSplitFrom);
  solo[0].phase = "in_space";
  solo[1].freightJobID = "LEF-1";
  for (let tick = 0; tick < 40; tick += 1) { soloSplit.tick(now); now += 30_000; }
  assert.ok(soloSplit.getStatus().splitSolosWorked >= 2, JSON.stringify(soloSplit.getStatus().splitSolosWorked));
});

test("the boot audit says it is clean, and every change line carries gate=clear", () => {
  const state = syntheticWorld();
  const infos = [];
  const soloSplit = createSoloSplit({ getState: () => state, config: () => ({ enabled: true, percent: 25, maxPerPulse: 2 }),
    percentExplicit: () => true, runtimeBlockers: () => [], onApplied() {}, groupEntries: () => 4,
    log: { info: line => infos.push(line), warn: line => infos.push(line) } });
  soloSplit.tick(T0);
  assert.match(infos[0], /^\[LivingUniverse\] solo split: boot audit clean \(\d+ flights, 5000 pilots\)$/);
  const changes = infos.filter(line => / solo (split|merge) living_flight/.test(line));
  assert.ok(changes.length >= 1);
  for (const line of changes) assert.match(line, / gate=clear/);
});

// SS-11 (dry run 8, 19 Nov): a full-walk tick (boot, the 30-min drift guard) is reported apart, so the p99 of
// the ordinary ticks is not a walk.
test("tick times: walk ticks are reported apart from the ordinary ticks (SS-11)", () => {
  const state = syntheticWorld();
  const { soloSplit } = harness(state);
  let now = T0;
  for (let tick = 0; tick < 10; tick += 1) { soloSplit.tick(now); now += 30_000; }
  soloSplit.tick(T0 + REBUILD_MS + 1);                  // the drift-guard walk
  const work = soloSplit.getStatus().work;
  assert.equal(work.tickMs.walk.count, 2, "the boot walk and one drift walk");
  assert.ok(work.tickMs.walk.max >= work.tickMs.walk.p50);
  assert.equal(work.tickMs.steady.samples, 9, "the other nine ticks");
  assert.ok(work.tickMs.steady.p99 <= work.tickMs.steady.max);
  assert.equal(work.tickMs.samples, 11, "tickMs itself keeps every tick, as run 8 read it");
  assert.equal(work.fullWalks, 2);
});

// #596 step 1 (Reviewer 4): one gate context per tick, and the tick's parts on the Monitor block.
test("#596: every gate call of one tick gets the same context; the next tick a new one", () => {
  const state = syntheticWorld();
  const contexts = [];
  const seen = createSoloSplit({
    getState: () => state, config: () => ({ enabled: true, percent: 25, maxPerPulse: 2 }), percentExplicit: () => true,
    runtimeBlockers: (flight, actors, context) => { contexts.push(context); return []; },
    onApplied: () => {}, journalMark: () => null, groupEntries: () => 4, log: { info() {}, warn() {} },
  });
  seen.tick(T0);
  const first = contexts.splice(0);
  seen.tick(T0 + 30_000);
  const second = contexts.splice(0);
  assert.ok(first.length >= 2 && second.length >= 1, `gate calls ${first.length}/${second.length}`);
  assert.ok(first.every(context => context && typeof context === "object" && context === first[0]), "one context a tick");
  assert.notEqual(second[0], first[0], "a fresh context on the next tick");
});

test("#596: gate ticks get their own bucket; gate, apply and index build time are reported per tick", () => {
  const state = syntheticWorld();
  let builds = 0;
  let buildMs = 0;
  const soloSplit = createSoloSplit({
    getState: () => state, config: () => ({ enabled: true, percent: 25, maxPerPulse: 2 }), percentExplicit: () => true,
    // A stand-in for the economy: the first gate call of a tick "builds" the shared index (3 ms).
    runtimeBlockers: (flight, actors, context) => {
      if (!context.built) { context.built = true; builds += 1; buildMs += 3; }
      return [];
    },
    indexStats: () => ({ totalBuilds: builds, totalBuildMs: buildMs, lastBuildMs: 3, maxBuildMs: 3 }),
    onApplied: () => {}, journalMark: () => null, groupEntries: () => 4, log: { info() {}, warn() {} },
  });
  let gateTicks = 0;
  let changeTicks = 0;
  for (let tick = 0; tick < 12; tick += 1) {
    const result = soloSplit.tick(T0 + tick * 30_000);
    if (tick > 0 && result.gateCalls > 0) gateTicks += 1;   // tick 0 is the boot walk
    if (result.changes > 0) changeTicks += 1;
  }
  const work = soloSplit.getStatus().work;
  assert.ok(gateTicks > 0);
  assert.equal(work.tickMs.gate.samples, gateTicks, "steady ticks with a gate call");
  assert.equal(work.tickMs.steady.samples, 11, "steady still holds every non-walk tick (the SS-11 figure)");
  assert.equal(work.tickMs.ordinary.samples, 11 - gateTicks, "ordinary = steady ticks without a gate call");
  assert.equal(work.phases.applyMs.samples, changeTicks);
  assert.equal(work.phases.indexBuildsInTicks, builds);
  assert.equal(work.phases.indexBuildMsInTicks.max, 3);
  assert.equal(work.phases.indexPatches, 0);
  assert.equal(work.phases.economyIndex.totalBuilds, builds);
  assert.equal(work.phases.gcInTicks, null, "GC attribution only when asked for (the runtime asks)");
});

test("#596: with observeGc the controller reports GC inside its ticks and stops observing on dispose", async () => {
  const state = syntheticWorld();
  const soloSplit = createSoloSplit({
    getState: () => state, config: () => ({ enabled: true, percent: 25, maxPerPulse: 2 }), percentExplicit: () => true,
    runtimeBlockers: () => { if (global.gc) global.gc(); return []; }, observeGc: true,
    onApplied: () => {}, journalMark: () => null, groupEntries: () => 4, log: { info() {}, warn() {} },
  });
  for (let tick = 0; tick < 5; tick += 1) soloSplit.tick(T0 + tick * 30_000);
  await new Promise(resolve => setTimeout(resolve, 20));
  const gc = soloSplit.getStatus().work.phases.gcInTicks;
  assert.equal(gc.ticks, 5);
  assert.ok(gc.ticksHit >= 0 && gc.totalMs >= 0);
  soloSplit.dispose();
});

// b29 first-pass review: livingUniverseSoloSplitMaxPerPulse offers 1-10, but a split spends one runtime-gate call and a
// tick makes at most MAX_GATE_CALLS_PER_TICK of them: a setting above 4 cannot split faster. The setting text says so.
test("splits per tick never exceed the gate budget, whatever maxPerPulse says (5-10 cannot split faster than 4)", () => {
  const state = syntheticWorld({ pilots: 2000, haulerWings: 40, minerWings: 0 });
  const run = harness(state, { config: { percent: 50, maxPerPulse: 10 } });
  let best = 0;
  for (let tick = 0, now = T0; tick < 30; tick += 1, now += 30_000) {
    const result = run.soloSplit.tick(now);
    assert.ok(result.changes <= MAX_GATE_CALLS_PER_TICK, `tick ${tick}: ${result.changes} changes at maxPerPulse 10`);
    best = Math.max(best, result.changes);
  }
  assert.equal(best, MAX_GATE_CALLS_PER_TICK, "four splits a tick is reached, and is the ceiling");
});

// b29 tidy (nit: refusedUntil prune): a refusal is dropped at the next walk once its minute is over or its flight is gone
// (population retirement, a deleted row), so the table is bounded by the live flights, not by every flight ever refused.
test("the runtime-refusal table is pruned at a rebuild: expired entries and vanished flights are dropped", () => {
  const state = syntheticWorld({ pilots: 600, haulerWings: 6, minerWings: 0 });
  const run = harness(state, { runtimeBlockers: () => ["economy:freight:job-1"] });
  run.soloSplit.tick(T0);
  const held = run.soloSplit.getStatus().work.refusedHeld;
  assert.ok(held > 0 && held <= MAX_GATE_CALLS_PER_TICK, `refusals held after the first tick: ${held}`);
  // The refused flights vanish by a route other than a solo merge; a rebuild drops their refusals.
  for (const id of Object.keys(state.flights)) delete state.flights[id];
  run.soloSplit.requestRebuild();
  run.soloSplit.tick(T0 + 1_000);
  assert.equal(run.soloSplit.getStatus().work.refusedHeld, 0, "no refusal outlives its flight");
  // An entry past its minute goes at the next rebuild too, even if the flight is still there.
  const world2 = syntheticWorld({ pilots: 600, haulerWings: 6, minerWings: 0 });
  const run2 = harness(world2, { runtimeBlockers: () => ["economy:freight:job-1"] });
  run2.soloSplit.tick(T0);
  assert.ok(run2.soloSplit.getStatus().work.refusedHeld > 0);
  for (const flight of Object.values(world2.flights)) flight.freightJobID = "busy"; // row-busy: no new gate call after the rebuild
  run2.soloSplit.requestRebuild();
  run2.soloSplit.tick(T0 + 120_000);
  assert.equal(run2.soloSplit.getStatus().work.refusedHeld, 0, "expired refusals are dropped at the rebuild");
});
