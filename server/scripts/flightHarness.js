"use strict";

/**
 * FLIGHT HARNESS -- spawn a fleet, tick the real engine, report where it went.
 *
 * Everything automated about the alliance fleet used to stop at the order
 * stream: 56 fast tests assert what the supervisor posted, and the only thing
 * that measured where hulls actually ended up printed seven numbers to a
 * console for a human to read. This is that scenario setup lifted out of
 * scripts/profileFleetTick.js so it has two callers instead of one:
 *
 *   - server/scripts/profileFleetTick.js prints the report.
 *   - server/tests/fleetTrajectory.test.js asserts it.
 *
 * The two adapters are the whole justification for the seam. The harness owns
 * spawning, priming, ticking the real runtime and capturing the spacing
 * report; neither adapter re-implements any of it, and a geometry regression
 * now fails in a test rather than being eyeballed.
 *
 * IT DRIVES THE REAL RUNTIME. Nothing here is a stub: hulls are spawned
 * through npcService, motion is integrated by destiny, and the numbers in the
 * report come off entity positions after N real ticks. That costs the
 * generated world (~2 s to link) and a couple of seconds of ticking, which is
 * why the test adapter sits in the world lane.
 *
 * REQUIRE THIS BEFORE space/runtime. The env block below has to be in place
 * before the runtime is constructed, and merely requiring the runtime
 * constructs the world and starts its tick. Requiring this module does not:
 * every product import is lazy, inside flyScenario.
 *
 * SIM TIME IS WALL TIME BY DEFAULT. The runtime advances by wall-clock delta,
 * so a tight loop of 2,000 ticks is only 10-15 simulated seconds, and how far
 * a fleet gets depends on how fast the box is. That is fine for measuring tick
 * cost and useless for measuring where a fleet ended up, so `simStepMs` swaps
 * the wall clock for a virtual one that advances a fixed step per tick: 600
 * ticks at 100 ms is 60 seconds of flight on any machine. The profiler leaves
 * it off so its numbers stay comparable with docs/FLEET-SCALE.md; the test
 * turns it on, because a trajectory assertion that depends on CPU speed is not
 * an assertion. Even then, assert shape and bands rather than coordinates.
 *
 * A FIXED STEP IS NOT FULL DETERMINISM. The NPC behaviour loop is budgeted in
 * real milliseconds -- three controllers or 2 ms of wall clock per tick,
 * whichever runs out first -- so a busy machine gives each hull fewer chances
 * to think inside the same simulated second, and the fleet ends up somewhere
 * else. Bands, not equalities. Until 2026-10-24 two more clocks leaked in (the
 * between-tick projection and the duel's staging stamps, both below), and the
 * fcDuel separation then spread 16.3-18.4 km, with 5 of 16 flights run at once
 * failing a band. With them closed it spread 16.8-18.8 km over 44 flights, 32
 * of them run sixteen at a time, and none failed.
 *
 * WHAT IT DOES NOT MEASURE: mv.broadcast and marshal cost are a function of
 * connected sessions and there are none here. A zero in those buckets means
 * "not exercised", not "free".
 */

const path = require("path");

// The runtime reads all of these at construction, so they are set at require
// time rather than inside flyScenario. Set-if-unset: an adapter that wants a
// gate on (or the tick profiler off) says so before requiring this file.
function defaultEnv(name, value) {
  if (process.env[name] === undefined || process.env[name] === "") {
    process.env[name] = value;
  }
}

defaultEnv("EVEJS_SPACE_RUNTIME_AUTOSTART", "0");
defaultEnv("EVEJS_SKIP_NPC_STARTUP", "1");
defaultEnv("EVEJS_LIVING_UNIVERSE_ENABLED", "false");
defaultEnv("EVEJS_LIVING_ECONOMY_ENABLED", "false");
// Matches what tools/xeve-port/run-verify.js sets: this harness drives the tick
// itself, so it is the world authority, and the synchronous flush stays on this
// thread rather than going to the persistence worker.
defaultEnv("EVEJS_GAMESTORE_OWNER_ROLE", "world");
defaultEnv("EVEJS_PERSISTENCE_WORKER", "0");
// The same goes for killmail preparation. A flight holds the thread for tens of
// seconds, so a worker's answer cannot arrive inside the pool's 5 s task timeout:
// 47 of 48 flights on 2026-10-24 timed out and prepared their killmails inline
// anyway. Each timeout terminates a worker, and one of those 48 test processes
// then passed every case and never exited, held open by a worker port that was
// still referenced. Inline from the start skips the timeouts and the terminations.
defaultEnv("EVEJS_KILLMAIL_WORKER_POOL", "0");
// A scene with nobody in it sleeps between deadlines, and there is never
// anybody in a headless scene. Left on, "tick 900 times" quietly means "tick
// as often as the deadline scheduler felt like", which came out at 900 ticks
// on an idle box and 180 with the rest of the test suite running beside it --
// the same flight covering a fifth of the ground for reasons that have nothing
// to do with the fleet. Off, a requested tick is a tick.
defaultEnv("EVEJS_DISABLE_NPC_COLD_SCENE_SLEEP", "1");

const DEFAULT_SYSTEM_ID = 30_000_142; // Jita
const DEFAULT_TICKS = 200;
const DEFAULT_BOTS = 200;

const SCENARIOS = ["duels", "fleetVsFleet", "fcDuel"];

// Otosela, the same quiet system the on-grid supervisor test stages in.
const FC_DUEL_SYSTEM_ID = 30_000_196;
// Three of each role per class per side: big enough for a line with slots in
// it, small enough that eight fleets stage in a couple of seconds.
const FC_DUEL_LINE_HULLS_PER_SIDE = 3;

// Two sides 60 km apart by default -- the shared-orbit-ball fight shape the
// spacing metrics measure, which nearest-neighbour duels never produce.
//
// separationMeters overrides it, and matters more than it looks: across 60 km
// nothing arrives on station inside a few thousand ticks of simulated time and
// the on-station metrics (band adherence, shell occupancy) read approach
// scatter instead. Start the sides near band range -- ~12 km for the default
// 4.5-9.5 km brawler bands -- when those numbers are the point.
const SIDE_SEPARATION_METERS = 60_000;

// Bubbles are 250 km (space/destiny/visibility/constants.js), so scattering the
// fleet over a few km keeps every hull inside one bubble and mutually visible --
// the geometry of an actual fight, and the worst case for visibility and
// broadcast work.
const SPAWN_SPREAD_METERS = 5_000;
const SPAWN_BATCH_SIZE = 10;

// Warm the JIT and let first-tick lazy requires settle before measuring, then
// let the priming take effect before the measured stage starts.
const DEFAULT_WARMUP_TICKS = 20;
const DEFAULT_SETTLE_TICKS = 10;

function quantile(values, fraction) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

// The spacing metrics live with the alliance-AI proof of concept, which a
// stock install does not carry. The harness's tick-cost job must not die on
// their absence, so all three modules load through this guard.
function loadFleetModules() {
  try {
    return {
      metrics: require(path.join(__dirname, "../src/_secondary/allianceAi/fleetSpacingMetrics")),
      scenario: require(path.join(__dirname, "../src/_secondary/allianceAi/fleetVsFleetScenario")),
      orders: require(path.join(__dirname, "../src/_secondary/allianceAi/fleetDoctrineOrders")),
      fcFleet: require(path.join(__dirname, "../src/_secondary/allianceAi/allianceFcFleet")),
    };
  } catch (error) {
    return null;
  }
}

// Capture each stage independently of the profiler's periodic log resets.
// Forward every call so the engine still records nested work and scene totals.
function instrumentProfiler(tickProfiler) {
  const totals = new Map();
  const record = (label, ms) => {
    let entry = totals.get(label);
    if (!entry) { entry = { totalMs: 0, calls: 0 }; totals.set(label, entry); }
    entry.totalMs += ms;
    entry.calls += 1;
  };
  const originalSection = tickProfiler.section;
  const originalAdd = tickProfiler.add;
  const originalEndScene = tickProfiler.endScene;
  tickProfiler.section = function section(label, fn) {
    const start = process.hrtime.bigint();
    try { return originalSection.call(tickProfiler, label, fn); }
    finally { record(label, Number(process.hrtime.bigint() - start) / 1e6); }
  };
  tickProfiler.add = function add(label, token) {
    const ms = originalAdd.call(tickProfiler, label, token);
    if (Number.isFinite(ms)) record(label, ms);
    return ms;
  };
  tickProfiler.endScene = function endScene(scene, ms) {
    record("__sceneTotal", Math.max(0, Number(ms) || 0));
    return originalEndScene.call(tickProfiler, scene, ms);
  };
  return {
    reset: () => totals.clear(),
    read: () => [...totals.entries()]
      .map(([label, entry]) => ({ label, totalMs: entry.totalMs, calls: entry.calls }))
      .sort((left, right) => right.totalMs - left.totalMs),
    restore: () => {
      tickProfiler.section = originalSection;
      tickProfiler.add = originalAdd;
      tickProfiler.endScene = originalEndScene;
    },
  };
}

function fleetPosition(index) {
  const golden = 2.399963;
  const radius = SPAWN_SPREAD_METERS * Math.sqrt((index % 500) / 500);
  return {
    x: radius * Math.cos(index * golden),
    y: radius * Math.sin(index * golden) * 0.2,
    z: radius * Math.sin(index * golden),
  };
}

function spawnBots(npcService, systemID, amount, alreadySpawned = 0, originOffset = null) {
  if (amount <= 0) return { spawned: 0, errors: [] };
  let spawned = 0;
  const errors = [];
  // Spawn in small batches: one failed batch should not cost the whole stage.
  for (let remaining = amount; remaining > 0; remaining -= SPAWN_BATCH_SIZE) {
    const request = Math.min(SPAWN_BATCH_SIZE, remaining);
    const base = fleetPosition(alreadySpawned + spawned);
    let result;
    try {
      result = npcService.spawnNpcBatchInSystem(systemID, {
        amount: request,
        runtimeKind: "nativeCombat",
        defaultPoolID: "npc_hostiles",
        fallbackProfileID: "generic_hostile",
        position: originOffset
          ? { x: base.x + originOffset.x, y: base.y + originOffset.y, z: base.z + originOffset.z }
          : base,
        radius: 2_000,
        anchorName: "ProfileHarnessFleet",
      });
    } catch (error) {
      errors.push(error.message);
      break;
    }
    if (!result || result.success !== true || !result.data) {
      errors.push((result && result.errorMsg) || "SPAWN_FAILED");
      break;
    }
    spawned += Array.isArray(result.data.spawned) ? result.data.spawned.length : 0;
  }
  return { spawned, errors };
}

// Freshly spawned NPCs are mutually friendly, so they all decide "idle"
// (gate=classNotAllowed+friendly) and an idle think costs nothing like a combat
// one. Pair every hull with its nearest neighbour and force a lock, the way
// npcTestService.primeNpcDuelChaos does for the in-game /npctest ffa mode.
// buildNpcPseudoSession is module-private there, so it is inlined rather than
// exported -- this harness must not edit stock files.
function primeMutualCombat(npcService, scene) {
  const entities = [...scene.dynamicEntities.values()].filter(
    (entity) => entity && entity.position && Number(entity.itemID) > 0,
  );
  if (entities.length < 2) return { primed: 0 };

  const distanceSquared = (left, right) => {
    const dx = left.position.x - right.position.x;
    const dy = left.position.y - right.position.y;
    const dz = left.position.z - right.position.z;
    return (dx * dx) + (dy * dy) + (dz * dz);
  };

  let primed = 0;
  const nowMs = scene.getCurrentSimTimeMs();
  for (const source of entities) {
    let nearest = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of entities) {
      if (candidate === source) continue;
      const distance = distanceSquared(source, candidate);
      if (distance < nearestDistance) { nearestDistance = distance; nearest = candidate; }
    }
    if (!nearest) continue;
    const controller = npcService.getControllerByEntityID(Number(source.itemID));
    if (controller) {
      controller.preferredTargetID = Number(nearest.itemID);
      controller.currentTargetID = Number(nearest.itemID);
      controller.nextThinkAtMs = 0;
    }
    try {
      scene.addTarget({
        characterID: 0,
        corporationID: Number(source.corporationID) || 0,
        allianceID: Number(source.allianceID) || 0,
        _space: { systemID: Number(source.systemID) || 0, shipID: Number(source.itemID) || 0 },
      }, Number(nearest.itemID));
      primed += 1;
    } catch (error) {
      // A hull that refuses a lock is still a hull in the scene; keep going.
    }
  }
  for (const entity of entities) {
    try { scene.validateEntityTargetLocks(entity, nowMs); } catch (error) { /* as above */ }
  }
  return { primed };
}

function primeFleetVersusFleet(npcService, scene, fleetModules, useDoctrineOrders) {
  const plan = fleetModules.scenario.planFleetVersusFleet([...scene.dynamicEntities.values()]);
  if (!plan) return { plan: null, primed: 0, ordersIssued: 0 };
  let primed = 0;
  const nowMs = scene.getCurrentSimTimeMs();
  for (const side of plan.sides) {
    for (const entityID of side.memberIDs) {
      const source = scene.dynamicEntities.get(entityID);
      if (!source) continue;
      const controller = npcService.getControllerByEntityID(entityID);
      if (controller) {
        controller.preferredTargetID = side.calledTargetID;
        controller.currentTargetID = side.calledTargetID;
        controller.nextThinkAtMs = 0;
      }
      try {
        scene.addTarget({
          characterID: 0,
          corporationID: Number(source.corporationID) || 0,
          allianceID: Number(source.allianceID) || 0,
          _space: { systemID: Number(source.systemID) || 0, shipID: entityID },
        }, side.calledTargetID);
        primed += 1;
      } catch (error) {
        // A hull that refuses a lock is still a hull in the scene; keep going.
      }
    }
  }
  for (const entity of scene.dynamicEntities.values()) {
    try { scene.validateEntityTargetLocks(entity, nowMs); } catch (error) { /* as above */ }
  }
  // The doctrine mode flies the same fight on real manual orders: snipers on
  // battle-line stations, brawlers orbiting their wing's target at their own
  // banded radius. The lock priming above stays -- it is what lets combat
  // start on the first measured tick in both modes, so the two runs differ
  // only by the orders.
  let ordersIssued = 0;
  if (useDoctrineOrders) {
    const doctrine = fleetModules.orders.planDoctrineFightOrders(
      scene,
      plan,
      (entityID) => {
        const controller = npcService.getControllerByEntityID(entityID);
        return (controller && controller.behaviorProfile) || {};
      },
      // Bloodless, like the baseline priming: a doctrine run that kills its
      // own called target loses that side's orders and radii mid-run, and
      // this lane measures movement, not damage.
      { allowWeapons: false, nowMs },
    );
    for (const entry of doctrine.orders) {
      const result = npcService.issueManualOrder(entry.entityID, entry.order);
      if (result && result.success === true) ordersIssued += 1;
    }
    plan.sides.forEach((side, index) => {
      // The line the metrics measure adherence against, carried on the plan so
      // captureFleetSpacingReport does not have to re-derive it.
      side.line = doctrine.sides[index] || null;
    });
  }
  return { plan, primed, ordersIssued };
}

// The alliance FC's own mixed duel, staged and then actually flown.
//
// The other two scenarios spawn whatever the hostile pool hands out, which is
// a different set of hulls every run -- fine for tick cost, useless as a
// trajectory baseline. This one asks for a declared shape (three snipers and
// three brawlers per class per side) off authored fits, so the fleet that
// takes off is the same fleet every run.
//
// It is also the gap the on-grid test leaves open: that test stages this duel
// and drives the supervisor, but never ticks the engine, so nothing in the
// tree has ever checked where these fleets end up.
function stageFcDuel(fleetModules, options) {
  const side = {
    battleship: { sniper: options.lineHullsPerSide, brawler: options.lineHullsPerSide },
    cruiser: { sniper: options.lineHullsPerSide, brawler: options.lineHullsPerSide },
  };
  const result = fleetModules.fcFleet.spawnMixedDuel({
    systemID: options.systemID,
    position: { x: 0, y: 0, z: 0 },
    sides: [side, side],
  });
  if (!result || result.success !== true) {
    throw new Error(`the mixed duel refused to stage: ${(result && result.errorMsg) || "no reason given"}`);
  }
  return result;
}

// The supervisor runs on its own cadence, not the engine's: one pass per
// FC_TICK_MS of simulated time, which is what its phase transitions measure
// against. Driving it by hand off the harness clock is what makes the fleet
// fly rather than sit where it spawned.
function createFcSupervisor(fleetModules) {
  const fcFleet = fleetModules.fcFleet;
  let lastSupervisedAtMs = 0;
  let passes = 0;
  return {
    onTick(nowMs) {
      if (nowMs - lastSupervisedAtMs < fcFleet.FC_TICK_MS) return;
      lastSupervisedAtMs = nowMs;
      passes += 1;
      fcFleet.__testing.superviseDuel(nowMs);
    },
    get passes() { return passes; },
  };
}

// One spacing report per fleet, not per side. A side here is four fleets that
// fight at four different ranges -- battleship and cruiser, sniper and brawler
// -- so measuring band adherence across all of them at once averages away the
// only thing the mixed duel exists to test.
function centroidOfEntities(scene, entityIDs) {
  const positions = entityIDs
    .map((entityID) => scene.dynamicEntities.get(entityID))
    .filter((entity) => entity && entity.position)
    .map((entity) => entity.position);
  if (positions.length === 0) return null;
  return positions.reduce((sum, position) => ({
    x: sum.x + ((Number(position.x) || 0) / positions.length),
    y: sum.y + ((Number(position.y) || 0) / positions.length),
    z: sum.z + ((Number(position.z) || 0) / positions.length),
  }), { x: 0, y: 0, z: 0 });
}

function captureFcDuelGroups(fleetModules, scene, npcService) {
  const duel = fleetModules.fcFleet.__testing.getLiveDuel();
  if (!duel || !Array.isArray(duel.fleets)) return [];
  return duel.fleets.map((fleet) => {
    const memberIDs = (fleet.memberEntityIDs || [])
      .map((entityID) => Math.trunc(Number(entityID) || 0))
      .filter((entityID) => entityID > 0 && scene.dynamicEntities.has(entityID));
    return {
      // Both sides raise a "Battleship Snipers", so the side goes in the name.
      label: `side ${fleet.sideIndex === 0 ? "A" : "B"} · ${fleet.label}`,
      fleetLabel: fleet.label,
      sideIndex: fleet.sideIndex,
      shipClass: fleet.shipClass,
      role: fleet.role,
      fcEntityID: Math.trunc(Number(fleet.fcEntityID) || 0),
      fcAlive: scene.dynamicEntities.has(Math.trunc(Number(fleet.fcEntityID) || 0)),
      memberIDs,
      calledTargetID: 0,
      // Where the fleet actually is. The spacing report says how a fleet is
      // arranged and nothing about where it went, so a fleet that never left
      // its spawn point reads identically to one that crossed the grid.
      centroid: centroidOfEntities(scene, memberIDs),
      spacing: memberIDs.length > 0
        ? fleetModules.metrics.captureFleetSpacingReport(scene, npcService, { memberIDs })
        : null,
    };
  });
}

// The fixed simulated step, when one is asked for.
//
// A scene turns wall time into sim time by the gap between the wallclock it is
// handed this tick and the one it was handed last tick, so handing it a clock
// of the harness's own making is all it takes to advance the simulation by
// exactly the same amount every tick. Nothing else in the process is touched.
//
// Two implementations that look simpler are both wrong. Replacing Date.now
// globally jumps the whole process ninety seconds into the future, and the
// game store's ownership lease reads as expired halfway through the flight.
// Backdating the scene's `lastWallclockTickAt` before each tick leaves the
// real time between that write and the runtime's own Date.now() call inside
// the step, which is microseconds on an idle box and tens of milliseconds when
// the rest of the suite is running beside it -- so the same flight covers
// different ground depending on what else the machine is doing, which is the
// one property this whole lane exists to remove.
//
// Tick *cost* is unaffected: the wall numbers below come off process.hrtime
// and the runtime's own internal timings off performance.now.
//
// Between ticks the scene projects sim time forward from the runtime's wall
// clock (getCurrentSimTimeMs, and every NPC think and range check that calls
// it), so the runtime's wall clock follows the virtual one too. Left on
// Date.now(), that projection reads zero while the box keeps up and runs ahead
// of the scene once real time overtakes the virtual clock -- under load, or
// across one stalled tick -- which is CPU speed back in the flight. The
// provider is the runtime's own seam (runtimeClock.js), not a Date.now patch,
// so the game store's lease still reads real time.
function createSimClock(scene, stepMs, runtime) {
  if (!(stepMs > 0)) {
    return { restore() {}, simNowMs: () => scene.getCurrentSimTimeMs() };
  }
  const originalTick = scene.tick;
  let virtualNowMs = Number(scene.lastWallclockTickAt) > 0
    ? Number(scene.lastWallclockTickAt)
    : Date.now();
  scene.tick = function tick() {
    virtualNowMs += stepMs;
    return originalTick.call(scene, virtualNowMs);
  };
  runtime.setWallclockNowProvider(() => virtualNowMs);
  return {
    restore() {
      scene.tick = originalTick;
      runtime.setWallclockNowProvider(null);
    },
    // The scene's own last-advanced sim time.
    simNowMs: () => Number(scene.simTimeMs) || virtualNowMs,
  };
}

// The duel stamps itself with Date.now() when it stages, and the supervisor
// then measures its phases against the clock it is handed, which here is the
// virtual one. The two differ by however long loading and staging took in
// real time, and FORMING_TIMEOUT_MS is 90 s, as long as the measured flight:
// a fleet that waits out its forming timer engages earlier or later inside the
// flight depending on CPU speed. Move the staging stamps onto the supervisor's
// clock. Returns how far they moved.
function rebaseDuelStamps(fcFleet, nowMs) {
  const duel = fcFleet.__testing.getLiveDuel();
  if (!duel || !(duel.startedAtMs > 0)) return 0;
  const stagedAtMs = duel.startedAtMs;
  const move = (record) => {
    for (const key of Object.keys(record)) {
      if (key.endsWith("AtMs") && record[key] === stagedAtMs) record[key] = nowMs;
    }
  };
  move(duel);
  for (const fleet of duel.fleets || []) {
    move(fleet);
    if (fleet.line) move(fleet.line);
  }
  return nowMs - stagedAtMs;
}

function tickStage(runtime, scene, instrumentation, clock, ticks, onTick) {
  instrumentation.reset();
  const wallMs = [];
  for (let index = 0; index < ticks; index += 1) {
    if (onTick) onTick(clock.simNowMs());
    const start = process.hrtime.bigint();
    runtime.tick();
    wallMs.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  const rows = instrumentation.read();
  const sceneTotalRow = rows.find((row) => row.label === "__sceneTotal");
  // How many of the requested ticks actually reached the scene. The runtime
  // records a scene total once per scene tick and not at all for a tick it
  // skipped, so this is the count without asking it for one. Dividing the
  // work by the requested ticks instead of by these is how the profiler
  // reported a 20-hull duel at 0.08 ms/tick when the scene was doing 1.06 --
  // both numbers are below, named for what they are.
  const sceneTicks = sceneTotalRow ? sceneTotalRow.calls : 0;
  const sceneTotalMs = sceneTotalRow ? sceneTotalRow.totalMs : 0;
  return {
    ticks,
    sceneTicks,
    entities: scene && scene.dynamicEntities ? scene.dynamicEntities.size : 0,
    wall: {
      averageMs: wallMs.reduce((sum, value) => sum + value, 0) / Math.max(1, wallMs.length),
      p95Ms: quantile(wallMs, 0.95),
      maximumMs: Math.max(...wallMs),
    },
    // Per tick the scene actually took. This is the cost of doing the work.
    sceneTotalMsPerSceneTick: sceneTicks > 0 ? sceneTotalMs / sceneTicks : 0,
    // Per tick asked for, work or no work. This is the cost of running the
    // loop, and it is only the same number when nothing was skipped.
    sceneTotalMsPerRequestedTick: sceneTotalMs / Math.max(1, ticks),
    rows: rows.filter((row) => row.label !== "__sceneTotal"),
  };
}

function normalizeSpec(spec, ticks) {
  const scenario = String((spec && spec.scenario) || "duels").trim();
  if (!SCENARIOS.includes(scenario)) {
    throw new Error(`unknown scenario "${scenario}": expected one of ${SCENARIOS.join(", ")}`);
  }
  const doctrine = (spec && spec.doctrine) === true;
  if (doctrine && scenario !== "fleetVsFleet") {
    throw new Error('doctrine orders only mean something with scenario "fleetVsFleet"');
  }
  const fcDuel = scenario === "fcDuel";
  const requestedStages = Array.isArray(spec && spec.stages) && spec.stages.length > 0
    ? spec.stages.map((value) => Number(value)).filter(Number.isFinite)
    : [Number((spec && spec.bots) ?? DEFAULT_BOTS)];
  if (requestedStages.length === 0) {
    throw new Error("no stages to fly: pass bots, or a non-empty stages array");
  }
  if (fcDuel && requestedStages.length > 1) {
    // A sweep grows one spawn between stages; the duel is staged whole and
    // torn down whole, so there is nothing to grow.
    throw new Error('scenario "fcDuel" stages one duel, so it cannot be swept');
  }
  const separationMeters = Number((spec && spec.separationMeters) || 0) > 0
    ? Number(spec.separationMeters)
    : SIDE_SEPARATION_METERS;
  return {
    systemID: Number((spec && spec.systemID) ?? (fcDuel ? FC_DUEL_SYSTEM_ID : DEFAULT_SYSTEM_ID)),
    scenario,
    lineHullsPerSide: Math.max(1, Number((spec && spec.lineHullsPerSide) || FC_DUEL_LINE_HULLS_PER_SIDE)),
    clearOnFinish: (spec && spec.clearOnFinish) !== false,
    doctrine,
    stages: requestedStages,
    separationMeters,
    ticks: Math.max(1, Number(ticks ?? (spec && spec.ticks) ?? DEFAULT_TICKS)),
    simStepMs: Math.max(0, Number((spec && spec.simStepMs) || 0)),
    warmupTicks: Math.max(0, Number((spec && spec.warmupTicks) ?? DEFAULT_WARMUP_TICKS)),
    settleTicks: Math.max(0, Number((spec && spec.settleTicks) ?? DEFAULT_SETTLE_TICKS)),
    log: typeof (spec && spec.log) === "function" ? spec.log : () => {},
  };
}

/**
 * Fly one scenario and answer what happened.
 *
 * spec: { scenario, systemID, bots | stages[], ticks, doctrine,
 *         separationMeters, simStepMs, lineHullsPerSide, clearOnFinish,
 *         warmupTicks, settleTicks, log }
 *
 * Scenarios:
 *   duels        every hull locks its nearest neighbour. The historical
 *                tick-cost shape; keeps profiles comparable.
 *   fleetVsFleet two sides, one called target each, optionally flown on
 *                doctrine-shaped manual orders.
 *   fcDuel       the alliance FC's mixed duel, staged off authored fits and
 *                flown on its own supervisor. The only scenario whose fleet
 *                composition is the same every run.
 *
 * The report carries, per stage: how many hulls made it onto grid, how many
 * locks and orders were primed, how many supervisor passes ran, the tick cost
 * (wall and per-subsystem), and a spacing report per group -- per side for a
 * fleet-vs-fleet fight, per fleet for an FC duel, whole-scene for duels.
 * `report.stage` is the last stage, which is the whole report for a
 * single-stage run.
 *
 * Except for fcDuel, which tears its own duel down, hulls stay on grid
 * afterwards: calling this twice in one process flies the second scenario into
 * the first one's leftovers, so prefer one call per process.
 */
function flyScenario(spec = {}, ticks = undefined) {
  const options = normalizeSpec(spec, ticks);
  const log = options.log;

  log(`[flightHarness] system=${options.systemID} scenario=${options.scenario}` +
    `${options.doctrine ? " doctrine" : ""} ticks/stage=${options.ticks} stages=${options.stages.join(",")}`);
  log("[flightHarness] loading space runtime (this constructs the world)...");

  const loadStartedAtMs = Date.now();
  const runtime = require(path.join(__dirname, "../src/space/runtime"));
  const npcService = require(path.join(__dirname, "../src/space/npc/npcService"));
  const tickProfiler = require(path.join(__dirname, "../src/space/tickProfiler"));
  log(`[flightHarness] runtime loaded in ${Date.now() - loadStartedAtMs} ms`);

  if (runtime._tickHandle) {
    clearInterval(runtime._tickHandle);
    runtime._tickHandle = null;
    log("[flightHarness] cleared the autostarted tick interval");
  }

  const scene = runtime.ensureScene(options.systemID);
  if (!scene) {
    throw new Error(`could not ensure a scene for system ${options.systemID}`);
  }
  log(`[flightHarness] scene ready: ${scene.dynamicEntities.size} dynamic entities, ` +
    `${scene.sessions ? scene.sessions.size : 0} sessions`);

  const fleetModules = loadFleetModules();
  const fleetVsFleet = options.scenario === "fleetVsFleet";
  const fcDuel = options.scenario === "fcDuel";
  if ((fleetVsFleet || fcDuel) && !fleetModules) {
    throw new Error(`scenario "${options.scenario}" needs the allianceAi modules, which this install does not carry`);
  }
  if (!fleetModules) {
    log("[flightHarness] spacing metrics unavailable (allianceAi modules not installed); tick costs only");
  }

  const instrumentation = instrumentProfiler(tickProfiler);
  const clock = createSimClock(scene, options.simStepMs, runtime);
  const supervisor = fcDuel ? createFcSupervisor(fleetModules) : null;
  const onTick = supervisor ? (nowMs) => supervisor.onTick(nowMs) : null;
  const stages = [];
  let alreadySpawned = 0;
  // A headless scene never has a session in it, and the runtime unloads an
  // empty scene 60 s after it emptied, taking every hull with it. A flight of
  // 900 ticks on the simulated clock is 93 s, so hold the empty-scene sweep off
  // until the flight is over.
  const collectionSchedule = runtime._emptySolarSystemCollectionSchedule;
  const nextSweepAtMs = collectionSchedule ? collectionSchedule.nextSweepAtMs : null;
  if (collectionSchedule) collectionSchedule.nextSweepAtMs = Infinity;
  try {
    for (let index = 0; index < options.warmupTicks; index += 1) runtime.tick();

    for (const target of options.stages) {
      const need = fcDuel ? 0 : Math.max(0, target - alreadySpawned);
      const spawnErrors = [];
      if (fcDuel) {
        const staged = stageFcDuel(fleetModules, options);
        if (options.simStepMs > 0) {
          const movedMs = rebaseDuelStamps(fleetModules.fcFleet, clock.simNowMs());
          log(`[flightHarness] duel staging stamps moved ${movedMs} ms onto the simulated clock`);
        }
        alreadySpawned = [...scene.dynamicEntities.values()]
          .filter((entity) => entity && entity.kind === "ship" && entity.nativeNpc).length;
        log(`[flightHarness] staged ${staged.duel.fleets.length} fleets, ` +
          `${alreadySpawned} hulls on grid`);
      }
      if (need > 0) {
        // fleetVsFleet spawns the first half at the origin and the second half
        // down the x axis, in that order, so the itemID halves the scenario
        // plan splits on line up with the two spawn sites.
        const plans = fleetVsFleet
          ? [
            { amount: Math.floor(need / 2), offset: null },
            { amount: need - Math.floor(need / 2), offset: { x: options.separationMeters, y: 0, z: 0 } },
          ]
          : [{ amount: need, offset: null }];
        for (const spawnPlan of plans) {
          const outcome = spawnBots(npcService, options.systemID, spawnPlan.amount, alreadySpawned, spawnPlan.offset);
          alreadySpawned += outcome.spawned;
          spawnErrors.push(...outcome.errors);
        }
        if (spawnErrors.length > 0) {
          log(`[flightHarness] spawn reported ${spawnErrors.length} failure(s); first: ${spawnErrors[0]}`);
        }
        log(`[flightHarness] requested ${need} bots, spawned running total ${alreadySpawned}`);
      }

      let plan = null;
      let primed = 0;
      let ordersIssued = 0;
      if (fcDuel) {
        // Nothing to prime: the supervisor calls its own targets, and driving
        // it is the point of the scenario.
        log("[flightHarness] flying the duel on its supervisor, one pass per FC tick of simulated time");
      } else if (fleetVsFleet) {
        const combat = primeFleetVersusFleet(npcService, scene, fleetModules, options.doctrine);
        plan = combat.plan;
        primed = combat.primed;
        ordersIssued = combat.ordersIssued;
        log(`[flightHarness] primed ${primed} called-target locks across ${plan ? plan.sides.length : 0} sides` +
          (options.doctrine ? `, ${ordersIssued} doctrine orders issued` : ""));
      } else {
        const combat = primeMutualCombat(npcService, scene);
        primed = combat.primed;
        log(`[flightHarness] primed ${primed} mutual combat locks`);
      }

      for (let index = 0; index < options.settleTicks; index += 1) {
        if (onTick) onTick(clock.simNowMs());
        runtime.tick();
      }

      const stage = tickStage(runtime, scene, instrumentation, clock, options.ticks, onTick);
      stage.label = fcDuel
        ? `FC mixed duel, ${options.lineHullsPerSide} per role per class per side`
        : `${target} bots requested`;
      stage.requested = fcDuel ? alreadySpawned : target;
      stage.spawned = alreadySpawned;
      stage.spawnErrors = spawnErrors;
      stage.primed = primed;
      stage.ordersIssued = ordersIssued;
      stage.supervisorPasses = supervisor ? supervisor.passes : 0;
      stage.groups = null;
      stage.spacing = null;

      if (fcDuel) {
        stage.groups = captureFcDuelGroups(fleetModules, scene, npcService);
        stage.fleets = fleetModules.fcFleet.describeFcDuel();
        // What the two sides were staged apart, so a caller can ask whether
        // they closed.
        stage.stagedSeparationMeters = fleetModules.fcFleet.DUEL_SEPARATION_METERS;
      } else if (fleetModules && plan) {
        stage.groups = plan.sides.map((side, sideIndex) => ({
          label: `side ${sideIndex === 0 ? "A" : "B"}`,
          memberIDs: side.memberIDs,
          calledTargetID: side.calledTargetID,
          spacing: fleetModules.metrics.captureFleetSpacingReport(scene, npcService, {
            memberIDs: side.memberIDs,
            arrival: side.arrival,
            // Present only on a doctrine run, and only for a side that brought
            // snipers: the baseline has no line to be straight and no wings to
            // focus, and neither does an all-brawler side.
            line: side.line,
            wingIndexByEntityID: side.line ? side.line.wingIndexByEntityID : null,
          }),
        }));
      } else if (fleetModules) {
        stage.spacing = fleetModules.metrics.captureFleetSpacingReport(scene, npcService);
      }

      stages.push(stage);
    }
  } finally {
    clock.restore();
    if (collectionSchedule) collectionSchedule.nextSweepAtMs = nextSweepAtMs;
    instrumentation.restore();
    if (fcDuel && options.clearOnFinish && fleetModules) {
      // The duel owns eight fleets and an interval; leaving it staged leaks
      // hulls into whatever the caller does next.
      try { fleetModules.fcFleet.clearFcDuel(); } catch (error) { /* already gone */ }
    }
  }

  return {
    systemID: options.systemID,
    scenario: options.scenario,
    doctrine: options.doctrine,
    lineHullsPerSide: options.lineHullsPerSide,
    ticks: options.ticks,
    simStepMs: options.simStepMs,
    separationMeters: options.separationMeters,
    spacingAvailable: Boolean(fleetModules),
    stages,
    stage: stages[stages.length - 1] || null,
  };
}

module.exports = {
  flyScenario,
  SCENARIOS,
  DEFAULT_SYSTEM_ID,
  DEFAULT_TICKS,
  DEFAULT_BOTS,
  SIDE_SEPARATION_METERS,
  FC_DUEL_SYSTEM_ID,
  FC_DUEL_LINE_HULLS_PER_SIDE,
};
