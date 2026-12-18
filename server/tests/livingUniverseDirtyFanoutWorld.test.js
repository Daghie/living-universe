"use strict";
// b29 T3d (perf, 20 Nov): markFlightDirty marked every pilot of a flight, so each checkpoint compared the rows of
// whole crews; on an aged 5k world 80-85 % of those rows were unchanged (travel steps and docked hold re-arms change
// flight fields only). Real population, real routes and the real scheduler pass; the store is a recorder.
//   * no lost pilot write: after every checkpoint each pilot the batch did not name - or named only through the
//     safety-net sweep - still equals what was last saved (or follows its flight, which the actor system mirror
//     saves with the flight row). Positive control: a pilot change behind a flight-only mark is reported;
//   * few wasted compares: of the pilot rows a checkpoint names (the safety-net sweep left out), at most 35 % are
//     unchanged. RED on the engine before T3d: ~80 % unchanged.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { isDeepStrictEqual } = require("node:util");

const root = "../src/space/npc/ambientTraffic/";
const START_MS = 1700000000000;
const PILOTS = 400, STEP_MS = 10_000, STEPS = 240;     // 40 simulated minutes, a checkpoint every ~30 s

function recorder() {
  const saved = new Map();                 // actorID -> JSON of the pilot as last saved
  const totals = { checkpoints: 0, full: 0, named: 0, unchanged: 0, sweepNamed: 0, missed: [],
    // T3d v3: the same counts for pilots of roaming wings (flight.roamingGroupID) - the projection, supply hold and
    // per-pass catch-all of processRoamingFlight / processTerritorialFlight named whole crews.
    roamingNamed: 0, roamingUnchanged: 0 };
  const stateStore = require(root + "livingUniverseState");
  let sweptIDs = () => [];                 // the pilots the latest sweep alone named (none on an engine without it)
  // The world as saved at boot (a real world has a row for every pilot); a pilot added later and never named is missed.
  const seed = state => { for (const [id, actor] of Object.entries(state.actors || {})) saved.set(id, JSON.stringify(actor)); };
  const bind = universe => {
    if (typeof universe._testing.actorSweepLastIDs === "function") sweptIDs = universe._testing.actorSweepLastIDs;
  };
  function check(id, actor, flights, movedFlights, via) {
    const json = JSON.stringify(actor), before = saved.get(id);
    saved.set(id, json);
    if (json === before) return;
    const was = before === undefined ? {} : JSON.parse(before);
    const fields = [...new Set([...Object.keys(was), ...Object.keys(actor)])]
      .filter(key => JSON.stringify(was[key]) !== JSON.stringify(actor[key]));
    const flight = flights[actor.flightID];
    const mirrored = via === "unnamed" && fields.length === 1 && fields[0] === "currentSystemID" && flight &&
      flight.currentSystemID === actor.currentSystemID && movedFlights.has(flight.flightID);
    if (!mirrored) totals.missed.push({ actorID: id, via, fields, phase: flight && flight.phase,
      reason: flight && flight.lastTransitionReason });
  }
  // resave: the store now holds this pilot as it is (a row a test edits as if it had been saved that way).
  const resave = (id, actor) => saved.set(id, JSON.stringify(actor));
  return { totals, seed, bind, resave, store: { ...stateStore,
    writeState(state, batch) {
      totals.checkpoints += 1;
      const actors = state.actors || {}, flights = state.flights || {};
      if (batch.fullRewrite) {
        totals.full += 1;
        saved.clear();
        for (const [id, actor] of Object.entries(actors)) saved.set(id, JSON.stringify(actor));
        return { success: true };
      }
      const swept = new Set(sweptIDs());
      const named = new Set(batch.dirtyActorIDs || []), movedFlights = new Set(batch.dirtyFlightIDs || []);
      for (const id of named) {
        if (swept.has(id)) continue;
        const json = actors[id] ? JSON.stringify(actors[id]) : undefined;
        totals.named += 1;
        if (json !== undefined && json === saved.get(id)) totals.unchanged += 1;
        const own = actors[id] && flights[actors[id].flightID];
        if (own && own.roamingGroupID) {
          totals.roamingNamed += 1;
          if (json === saved.get(id)) totals.roamingUnchanged += 1;
        }
        if (json === undefined) saved.delete(id); else saved.set(id, json);
      }
      // A change that only the sweep saved is a missed mark: the sweep is the safety net, not the save path.
      for (const id of swept) {
        totals.sweepNamed += 1;
        if (actors[id]) check(id, actors[id], flights, movedFlights, "sweep");
      }
      for (const [id, actor] of Object.entries(actors)) {
        if (!named.has(id)) check(id, actor, flights, movedFlights, "unnamed");
      }
      return { success: true };
    },
    flushDurably: () => ({ success: true }),
  } };
}

function world(rec) {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ livingStateStore: rec.store });
  rec.bind(universe);
  const population = universe.plan.buildPopulationPlan(PILOTS, START_MS);
  universe._testing.setRuntimeStateForTest(population, START_MS);
  universe.machines.ensureCorporationStockGenesis(population, START_MS);
  const economy = require(root + "livingEconomyRuntime");
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, START_MS);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  economy._testing.buildPulsePort().getCorporationStockLedger().factionAccess.configure(population);
  universe.machines.rebuildFlightSchedule(START_MS, "t3d-dirty-fanout-test");
  rec.seed(population);
  return { universe, population };
}

test("T3d: travel steps and hold re-arms leave unchanged pilots out of the checkpoint, and no pilot write is lost", {
  skip,
}, async () => {
  const rec = recorder();
  const { universe, population } = world(rec);
  const runtime = {};
  let nowMs = START_MS;
  const phases = new Set();
  let roamingFlights = 0;
  for (let step = 0; step < STEPS; step += 1) {
    nowMs += STEP_MS;
    universe.runPass(runtime, nowMs);
    for (const flight of Object.values(population.flights)) phases.add(flight.phase);
    if (step === 0) roamingFlights = Object.values(population.flights).filter(flight => flight.roamingGroupID).length;
    await new Promise(resolve => setImmediate(resolve));
  }
  const t = rec.totals;
  const share = t.named > 0 ? t.unchanged / t.named : 0;     // sweep rows are counted apart (sweepNamed)
  if (globalThis.__t3dProbe) console.log("T3D_PROBE", JSON.stringify([...globalThis.__t3dProbe].sort((a, b) => b[1] - a[1]).slice(0, 25)));
  console.log("T3D_DIRTY_FANOUT", JSON.stringify({ checkpoints: t.checkpoints, full: t.full, named: t.named,
    unchanged: t.unchanged, sweepNamed: t.sweepNamed, unchangedShare: Number(share.toFixed(3)), missed: t.missed.length,
    roamingNamed: t.roamingNamed, roamingUnchanged: t.roamingUnchanged,
    phases: [...phases].sort() }));
  assert.ok(t.checkpoints - t.full >= 20, `enough delta checkpoints (${t.checkpoints - t.full})`);
  assert.ok(phases.has("virtual_crossing") || phases.has("virtual_transit"), "flights travelled");
  assert.deepEqual(t.missed.slice(0, 10), [], `pilot changes no checkpoint named, or only the sweep saved (${t.missed.length})`);
  assert.ok(share <= 0.35, `unchanged share of the named pilot rows ${share.toFixed(3)} <= 0.35 (named ${t.named}, sweep apart)`);
  // T3d v3: roaming wings fly and camp in this world; their passes name a pilot only when it changed.
  const roamingShare = t.roamingNamed > 0 ? t.roamingUnchanged / t.roamingNamed : 0;
  assert.ok(roamingFlights > 0, "the world has roaming wings");
  assert.ok(roamingShare <= 0.35, `unchanged share of named roaming pilots ${roamingShare.toFixed(3)} <= 0.35 (named ${t.roamingNamed})`);
  // The sweep is paced by time (one round per 30 min), not per checkpoint: at 10k forced checkpoints run ~1/s.
  const sweepBound = Math.ceil(PILOTS * (STEPS * STEP_MS) / (30 * 60_000) * 1.1) + 1;
  assert.ok(t.sweepNamed <= sweepBound, `sweep rows ${t.sweepNamed} <= ${sweepBound} over ${STEPS * STEP_MS / 60_000} min`);
});

test("T3d positive control: a pilot change behind a flight-only mark is reported as missed", { skip }, async () => {
  const rec = recorder();
  const { universe, population } = world(rec);
  const runtime = {};
  let nowMs = START_MS;
  for (let step = 0; step < 6; step += 1) { nowMs += STEP_MS; universe.runPass(runtime, nowMs); }
  // A caller that changes a pilot but marks only its flight - the bug class T3d makes possible.
  const flight = Object.values(population.flights).find(row => (row.actorIDs || []).length > 0);
  const actor = population.actors[flight.actorIDs[0]];
  actor.tripsCompleted = (Number(actor.tripsCompleted) || 0) + 1000;
  universe.persistence.markFlightDirty(flight, { actors: false });
  assert.equal(universe.persistence.checkpoint(nowMs + 60_000), true);
  const hit = rec.totals.missed.find(row => row.actorID === actor.actorID);
  console.log("T3D_CONTROL", JSON.stringify({ actorID: actor.actorID, hit: hit || null, missed: rec.totals.missed.length }));
  assert.ok(hit && hit.fields.includes("tripsCompleted"), "the unmarked pilot change is reported");
});

// T3d v3 (R9 C): the store saves a JSON copy of each row and compares the live row with it, so a row that is not equal
// to its own JSON round trip (an undefined key, NaN, a Set) is rewritten on every checkpoint that sees it. Lists the
// rows and the keys that differ.
function unstableRows(rows) {
  const out = [];
  for (const [id, row] of Object.entries(rows || {})) {
    if (isDeepStrictEqual(row, JSON.parse(JSON.stringify(row)))) continue;
    out.push({ id, keys: Object.keys(row).filter(key => row[key] === undefined ||
      !isDeepStrictEqual(row[key], JSON.parse(JSON.stringify({ v: row[key] })).v)) });
  }
  return out;
}

async function run(universe, population, runtime, fromMs, steps, each = () => {}) {
  let nowMs = fromMs;
  for (let step = 0; step < steps; step += 1) {
    nowMs += STEP_MS;
    universe.runPass(runtime, nowMs);
    each(step, nowMs);
    await new Promise(resolve => setImmediate(resolve));
  }
  return nowMs;
}

test("T3d v3 (R9 C+D): an aged world - every flight equals its JSON round trip, no pilot write lost, few wasted compares", {
  skip,
}, async () => {
  const rec = recorder();
  const { universe, population } = world(rec);
  const runtime = {};
  // Aged: three simulated hours first (trips, roaming moves, journeys and holds under way), then a measured 40 minutes.
  let nowMs = await run(universe, population, runtime, START_MS, 3 * 360);
  Object.assign(rec.totals, { checkpoints: 0, full: 0, named: 0, unchanged: 0, sweepNamed: 0, missed: [],
    roamingNamed: 0, roamingUnchanged: 0 });
  const flights = () => Object.values(population.flights);
  const mix = {
    roaming: flights().filter(f => f.roamingGroupID).length,
    journey: flights().filter(f => f.missionJourney).length,
    lowsec: flights().filter(f => f.lowsecExpedition).length,
    dynamicRoute: flights().filter(f => f.dynamicRouteSpec).length,
    docked: flights().filter(f => f.phase === "docked").length,
  };
  const unstable = new Map();
  nowMs = await run(universe, population, runtime, nowMs, STEPS, step => {
    if (step % 30 !== 29) return;
    for (const row of unstableRows(population.flights)) for (const key of row.keys) unstable.set(key, row.id);
  });
  const t = rec.totals;
  const share = t.named > 0 ? t.unchanged / t.named : 0;
  const actorUnstable = unstableRows(population.actors);
  console.log("T3D_AGED", JSON.stringify({ mix, checkpoints: t.checkpoints, full: t.full, named: t.named,
    unchanged: t.unchanged, unchangedShare: Number(share.toFixed(3)), sweepNamed: t.sweepNamed, missed: t.missed.length,
    roamingNamed: t.roamingNamed, roamingUnchanged: t.roamingUnchanged,
    unstableFlightKeys: Object.fromEntries(unstable), unstableActors: actorUnstable.slice(0, 5) }));
  assert.ok(mix.roaming > 0 && mix.dynamicRoute > 0, `the aged world mixes roaming wings and dynamic routes (${JSON.stringify(mix)})`);
  assert.deepEqual(Object.fromEntries(unstable), {}, "every flight row equals its JSON round trip (key: one flight)");
  assert.deepEqual(t.missed.slice(0, 10), [], `no pilot change left to the sweep or lost (${t.missed.length})`);
  assert.ok(share <= 0.35, `unchanged share of the named pilot rows ${share.toFixed(3)} <= 0.35 (named ${t.named})`);
});

test("T3d v3 (R9 B) positive control: a pilot the roaming projection changes is named, not left to the sweep", {
  skip,
}, async () => {
  const rec = recorder();
  const { universe, population } = world(rec);
  const runtime = {};
  let nowMs = await run(universe, population, runtime, START_MS, 30);
  // The projection moves a wing's pilots with its group and its callers mark the flight row only (FLIGHT_ONLY), so the
  // projection itself must name a pilot it changes. Stale pilot state as saved, a stale phase on the flight: the next
  // due pass projects the group again and puts the pilots right.
  const picked = Object.values(population.flights).filter(f => f.roamingGroupID && !f.materialized && !f.encounterID &&
    !f.missionJourney && (f.actorIDs || []).length > 0).slice(0, 8);
  assert.ok(picked.length > 0, "the world has virtual roaming wings");
  for (const flight of picked) {
    flight.roamingPhase = "t3d-stale";
    flight.nextTransitionAtMs = nowMs;
    for (const actorID of flight.actorIDs) {
      const actor = population.actors[actorID];
      if (!actor) continue;
      actor.state = "materialized";
      rec.resave(actorID, actor);
    }
  }
  universe.machines.rebuildFlightSchedule(nowMs, "t3d-v3-projection-control");
  nowMs = await run(universe, population, runtime, nowMs, 6);
  const projected = picked.filter(f => f.roamingPhase !== "t3d-stale");
  const pilots = projected.flatMap(f => f.actorIDs).filter(id => population.actors[id]);
  const missed = rec.totals.missed.filter(row => pilots.includes(row.actorID));
  console.log("T3D_PROJECTION_CONTROL", JSON.stringify({ picked: picked.length, projected: projected.length,
    pilots: pilots.length, missed: missed.slice(0, 5) }));
  assert.ok(projected.length > 0, "the due pass projected at least one wing");
  assert.ok(pilots.every(id => population.actors[id].state === "virtual"), "the projection put the pilots right");
  assert.deepEqual(missed, [], "each pilot the projection changed was named in a checkpoint");
});
