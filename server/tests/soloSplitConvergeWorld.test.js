"use strict";

// Solo split for existing worlds: world-lane tests 13-15 (design 7.2). The REAL 5,000-pilot plan, made at
// 0% solo, built in memory (no world or market database; skips without the static reference data), aged
// so its hauler and miner wings sit idle at their bases between jobs, then driven through the real runtime
// port (createLivingUniverseRuntime().soloSplit) tick by tick:
//   13  percent raised 0 -> 25: the solo share rises monotonically to the target; pilots, ships and the
//       actor<->flight bijection are conserved at every sample;
//   14  restart mid-way (the saved rows read back into a fresh runtime): the share continues;
//   15  percent lowered to 0: merges bring it back down, sibling sets restored into their parent first.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const { finishPendingSave } = require("./helpers/finishPending");

const T1 = 1_700_000_000_000;
const TARGET = 5000;
const TICK_MS = 30_000;

function createRuntime(settings, lines, disk = null) {
  // The real config with the solo split keys overridden (the real object is read-only); writes land in
  // the overrides, so a test can change the percent the way a config edit does.
  // Corporation stock off: an in-memory plan has no issued hulls (the deployment ledger is a database);
  // hulls following their pilots through a split is the runtime unit tests' (journeyHullState, unit 8).
  const overrides = { livingUniverseCorporationStockEnabled: false,
    livingUniverseSoloSplitEnabled: true, livingUniverseSoloSplitMaxPerPulse: 2,
    getConfigStateSnapshot: () => ({ sources: { livingUniverseSoloPilotPercent: "config/xeve.json" } }), ...settings };
  const config = new Proxy(require("../src/config"), {
    get: (target, key) => (key in overrides ? overrides[key] : target[key]),
    set: (_target, key, value) => { overrides[key] = value; return true; },
    has: (target, key) => key in overrides || key in target,
  });
  const epoch = { value: 0 };
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    config,
    // The real store's pure helpers; nothing is written (no database in this test).
    livingStateStore: { ...require("../src/space/npc/ambientTraffic/livingUniverseState"),
      writeState: () => ({ success: true }), flushDurably: () => ({ success: true }),
      journalMark: () => epoch.value, journalEpoch: () => epoch.value,
      ...(disk ? { readState: () => JSON.parse(disk) } : {}) },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
      registerReplacementLoss: () => [], registerSalvageOpportunity: () => {} },
    log: { info: line => lines.push(String(line)), warn: line => lines.push(String(line)), error() {}, debug() {} },
  });
  return { runtime, config, epoch };
}

let genesis = null;
function agedWorld() {
  if (!genesis) {
    const { runtime } = createRuntime({ livingUniverseSoloPilotPercent: 0 }, []);
    const lore = require("../src/space/npc/governance/loreFleetLadder");
    const plan = runtime.plan.buildPopulationPlan(TARGET, T1, { loreFleetRevision: lore.REVISION, scoutRevision: 1 });
    genesis = JSON.stringify(runtime.plan.reconcilePopulationPlan(plan, TARGET, T1 + 1000).state);
  }
  const state = JSON.parse(genesis);
  const planner = require("../src/_secondary/soloSplit/planner");
  const pirates = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy").PIRATE_FACTION_IDS;
  // Aged: every hauler and miner wing has been out and back, its hulls drawn, and waits at its base.
  for (const flight of Object.values(state.flights)) {
    const actors = flight.actorIDs.map(id => state.actors[id]);
    if (!planner.wingShape(flight, actors, { pirateFactionIDs: pirates })) continue;
    Object.assign(flight, { phase: "docked", currentSystemID: flight.homeSystemID, materialized: false, entityIDs: [],
      nextTransitionAtMs: T1 + 30 * 86_400_000 });
    for (const actor of actors) Object.assign(actor, { stockDrawn: true, liveEntityID: 0 });
  }
  return state;
}

function census(state) {
  const hulls = new Map();
  for (const actor of Object.values(state.actors)) hulls.set(actor.shipTypeID, (hulls.get(actor.shipTypeID) || 0) + 1);
  return { pilots: Object.keys(state.actors).length, hulls: [...hulls].sort((a, b) => a[0] - b[0]) };
}
const share = status => Object.fromEntries(Object.entries(status.roles).map(([role, row]) => [role, row.soloPilots]));

function drive(runtime, state, epoch, { from, ticks, expectRising, before, samples }) {
  const planner = require("../src/_secondary/soloSplit/planner");
  let now = from;
  let last = samples.at(-1) || null;
  for (let tick = 0; tick < ticks; tick += 1) {
    epoch.value += 1;                       // every population save durable before the next tick
    runtime.soloSplit.tick(now);
    now += TICK_MS;
    if (tick % 10 !== 9) continue;
    const status = runtime.soloSplit.status();
    const now_ = share(status);
    if (last) {
      for (const role of Object.keys(now_)) {
        if (expectRising) assert.ok(now_[role] >= last[role], `${role} solos fell ${last[role]} -> ${now_[role]}`);
        else assert.ok(now_[role] <= last[role], `${role} solos rose ${last[role]} -> ${now_[role]}`);
      }
    }
    samples.push(now_);
    last = now_;
    assert.deepEqual(census(runtime._testing.getRuntimeStateForTest?.() || state), before, "pilots and hulls conserved");
    assert.deepEqual(planner.audit(runtime._testing.getRuntimeStateForTest?.() || state), []);
  }
  return now;
}

test("13-15: an aged 0% world raised to 25% converges, survives a restart mid-way, and merges back at 0%", { skip, timeout: 600_000 }, (t) => {
  const lines = [];
  const first = createRuntime({ livingUniverseSoloPilotPercent: 25 }, lines);
  const state = agedWorld();
  const before = census(state);
  first.runtime._testing.setRuntimeStateForTest(state, T1 + 2000);
  const samples = [];
  // 13, first half.
  // Two changes a tick (the default): about 60 wing splits to reach 25%, so 20 ticks is part-way.
  let now = drive(first.runtime, state, first.epoch, { from: T1 + 60_000, ticks: 20, expectRising: true, before, samples });
  const half = first.runtime.soloSplit.status();
  t.diagnostic(`after 20 ticks: ${JSON.stringify(half.roles)}; splits ${half.splits}; blocked ${JSON.stringify(half.blocked)}`);
  assert.ok(half.splits > 0, `no split in 20 ticks; blocked ${JSON.stringify(half.blocked)}`);
  assert.ok(half.factions.some(row => row.direction === "split"), "the restart comes part-way, not after convergence");
  // The last tick's rows are still held (their save is not durable yet): the saved image carries the marks.
  const heldAtRestart = Object.values(state.flights).filter(row => row.soloSplitHeld === true).length;
  t.diagnostic(`restart with ${heldAtRestart} held rows (pendingDurable ${half.pendingDurable})`);
  // 14: restart. The saved image is the rows as written (JSON); a fresh runtime reads it back.
  const saved = JSON.stringify(state);
  const second = createRuntime({ livingUniverseSoloPilotPercent: 25 }, lines);
  const restored = JSON.parse(saved);
  second.runtime._testing.setRuntimeStateForTest(restored, now);
  now = drive(second.runtime, restored, second.epoch, { from: now, ticks: 240, expectRising: true, before, samples });
  const done = second.runtime.soloSplit.status();
  t.diagnostic(`converged: ${JSON.stringify(done.roles)}; splits ${done.splits}; waiting ${done.waiting}`);
  assert.equal(done.pendingDurable, 0, "every held row released once its save was durable");
  assert.deepEqual(Object.values(restored.flights).filter(row => row.soloSplitHeld !== undefined).map(row => row.flightID), [],
    "marks read back at the restart were cleared, later ones released");
  for (const row of done.factions) {
    assert.equal(row.direction, "hold", `faction ${row.factionID} ${row.role}: ${row.soloPilots} solos, target ${row.targetSolos}`);
  }
  for (const role of Object.keys(done.roles)) {
    assert.ok(done.roles[role].soloPilots >= half.roles[role].soloPilots, `${role}: the restart lost solos`);
  }
  // Every flight still has a schedule entry and a finite wake.
  const { flightDeadlineQueue } = second.runtime._testing.soloSplitIndexesForTest();
  for (const flight of Object.values(restored.flights)) {
    assert.ok(Number.isFinite(Number(flight.nextTransitionAtMs)), `${flight.flightID} wake`);
    assert.ok(flightDeadlineQueue.get(flight.flightID), `${flight.flightID} scheduled`);
  }
  // 15: percent lowered to 0 (written in the config): merges, siblings first.
  second.config.livingUniverseSoloPilotPercent = 0;
  const mergeSamples = [share(done)];
  drive(second.runtime, restored, second.epoch, { from: now, ticks: 120, expectRising: false, before, samples: mergeSamples });
  const merged = second.runtime.soloSplit.status();
  t.diagnostic(`after lowering: ${JSON.stringify(merged.roles)}; merges ${merged.merges}`);
  assert.ok(merged.merges > 0, `no merge; blocked ${JSON.stringify(merged.blocked)}`);
  const mergeLines = lines.filter(line => line.includes("solo merge"));
  const firstMerge = mergeLines[0].match(/solo merge (\S+) -> (\S+)/);
  const parentIDs = new Set(Object.values(JSON.parse(genesis).flights).map(flight => flight.flightID));
  assert.ok(parentIDs.has(firstMerge[2]), `first merge kept ${firstMerge[2]}, a genesis row (its sibling set restored)`);
  for (const role of Object.keys(merged.roles)) {
    assert.ok(merged.roles[role].soloPilots < done.roles[role].soloPilots, `${role}: share did not come down`);
  }
});

// Review fix 1 (9c38ca29): a row saved while held (the save landed, the release had not run yet) and a
// server started with the switch OFF. The controller never runs; the load itself clears the mark.
test("a held row read at boot is cleared with the switch OFF, and the flight can work again", { skip, timeout: 600_000 }, async () => {
  const state = agedWorld();
  const flightAssignments = require("../src/space/npc/ambientTraffic/livingFlightAssignments");
  const held = Object.values(state.flights).filter(row => row.family === "hauler").slice(0, 3);
  for (const row of held) row.soloSplitHeld = true;
  state.populationSize = Object.keys(state.actors).length;
  const lines = [];
  const { runtime } = createRuntime({ livingUniverseSoloSplitEnabled: false, livingUniverseSoloPilotPercent: 0 }, lines, JSON.stringify(state));
  // The loaded world still seeds the mining baselines its duty routes name, and the boot polls the
  // persistence-worker wait (livingBootStart.js:117); the fixture retries the same way. The held-row
  // assertions below are unchanged.
  const opened = await finishPendingSave(() => runtime.pass.open(T1 + 5000), {
    pendingErrors: ["LIVING_UNIVERSE_STARTUP_POPULATION_PENDING", "LIVING_UNIVERSE_STARTUP_SAVE_PENDING",
      "LIVING_UNIVERSE_STARTUP_RETURNS_PENDING", "LIVING_UNIVERSE_STARTUP_MINING_PENDING"],
    accept: result => Boolean(result && result.livingState),
    tables: ["npcRuntimeState", "miningRuntimeState"],
  });
  const booted = opened.livingState;
  for (const row of held) {
    assert.ok(booted.flights[row.flightID], `${row.flightID} loaded`);
    assert.equal(booted.flights[row.flightID].soloSplitHeld, undefined, `${row.flightID} still held`);
    assert.equal(flightAssignments.unreserved(booted.flights[row.flightID]), true);
  }
  assert.ok(lines.some(line => /solo split: cleared 3 held row/.test(line)), lines.filter(l => /solo/.test(l)).join("\n"));
});
