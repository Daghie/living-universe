"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
let fixtureNumber = 0;

// Real population, stock, journeys, recovery and mining. Only the factory arrival
// receipt and the two refusal seams are controlled. No server or saved world.
// options.sliceClock: the pirate dispatch's slice clock (W7 injects a slow one; default performance.now).
function wing(t, options = {}) {
  const adapter = require(root + "livingLowsecExpeditionRuntime");
  const recovery = require(root + "livingCapsuleerGroups");
  const pirates = require("../src/_secondary/pirateMining");
  const original = adapter.createExpeditionRuntime, groupFactory = recovery.createLivingCapsuleerGroups;
  const pirateFactory = pirates.createPirateMining;
  let ports, groupPorts, piratePorts, now = 1800000000000 + fixtureNumber++ * 86400000, state;
  const deposits = [], logs = [], windowEnds = [];
  t.mock.method(adapter, "createExpeditionRuntime", d => {
    ports = d;
    const mine = d.mineVirtual;
    d.mineVirtual = (...args) => { windowEnds.push(args[2]); return mine(...args); };
    return original(d);
  });
  t.mock.method(recovery, "createLivingCapsuleerGroups", d => {
    groupPorts = d; d.dockAllowed = () => false;
    return groupFactory(d);
  });
  t.mock.method(pirates, "createPirateMining", d => { piratePorts = d; return pirateFactory(d); });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    config: { miningMissionsEnabled: true },
    log: { info: line => logs.push(line), warn: line => logs.push(line), error: line => logs.push(line), debug() {} },
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
      notifyMiningArrival(f, stationID) {
        if (!(f.miningManifest.completedAtMs > 0)) return false;
        deposits.push({ stationID, units: f.miningManifest.ore.reduce((n, r) => n + r.quantity, 0) });
        f.miningManifest.depositStatus = "delivered";
        ports.clearCargo(f);
        return true;
      } },
  });
  t.after(() => universe.cleanupDisabled(now));
  state = universe.plan.buildPopulationPlan(5000, now);
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger(); stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  const miner = Object.values(state.flights).find(f => f.pirateMining?.resource === "ore" && [3, 4].includes(f.rung));
  assert.ok(miner, "real pirate ore wing");
  for (const f of Object.values(state.flights)) if (f.family === "miner" && f !== miner) f.missionID = "fixture-other-work";
  const world = require("../src/space/worldData"), space = require("../src/space/runtime");
  const candidates = piratePorts.destinations(miner, false);
  const candidate = candidates.find(c => c.systemID !== miner.currentSystemID && world.getAsteroidBeltsForSystem(c.systemID).length) ||
    candidates.find(c => world.getAsteroidBeltsForSystem(c.systemID).length);
  assert.ok(candidate, "a native belt on the pirate's real route");
  const dispatch = pirateFactory({ ...piratePorts, ...(options.sliceClock ? { clock: options.sliceClock } : {}), destinations: () => [],
    supplyTargets: () => new Map([[`${miner.homeCorporationID}:${miner.currentSystemID}`, [{ ...candidate, requiresEscort: true }]]]) });
  // Sliced as shipped (livingUniversePirateMiningSliceMs, no override): since T2 item C (34b6dd003) a
  // fresh pass whose plan (here the scan of all 5,000 pilots) outlasts the slice stops before its first
  // launch, so on a loaded machine one call can launch nothing. The pass keeps its plan and launches on
  // a later slice, resumed about a second apart as the runtime does; a plan that ate every slice fails.
  let firstDispatch;
  const drive = at => {
    const before = miner.lowsecExpedition?.ownerID, slices = dispatch.metrics().slices;
    dispatch(at);
    firstDispatch ??= { ...dispatch.metrics(), pending: dispatch.pending(), launched: miner.lowsecExpedition?.ownerID !== before };
    for (let n = 0; n < 30 && miner.lowsecExpedition?.ownerID === before && dispatch.pending(); n++) dispatch.resume(at += 1000);
    t.diagnostic(`pirate dispatch launched after ${dispatch.metrics().slices - slices} slice(s)`);
    firstDispatch.slicesToLaunch ??= dispatch.metrics().slices - slices;
    return at;
  };
  now = drive(now);
  assert.ok(miner.lowsecExpedition?.escortFlightID, "dispatch claims a real external escort");
  const escort = state.flights[miner.lowsecExpedition.escortFlightID];
  // Keep the tested wing in the scheduler; unrelated population was only needed
  // to generate its real ownership, fits, stock and initial escort selection.
  state.flights = { [miner.flightID]: miner, [escort.flightID]: escort };
  universe._testing.setRuntimeStateForTest(state, now);
  const pass = () => universe.pass.runPopulation(space, now, performance.now(), false, 100);
  const step = (ms = 60_000) => {
    now += ms; universe.capsuleerGroups.tick(now, { clock: () => 0 }); pass(); universe.expeditions.tick(now);
  };
  const until = (predicate, limit = 600) => {
    for (let n = 0; n < limit && !predicate(); n++) step();
    assert.ok(predicate(), JSON.stringify({ op: miner.lowsecExpedition, group: universe.capsuleerGroups.get(miner),
      phase: miner.phase, journey: miner.missionJourney, lastError: miner.lastError }));
  };
  // Fly the setup leg as wing(t) in livingMissionEscapeWorld. The recovery and
  // shot assertions below use pass.runPopulation, including the runtime hold.
  for (let n = 0; n < 600 && miner.lowsecExpedition.status !== "mining"; n++) {
    now += 60_000;
    for (const f of [miner, escort]) for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= now && i < 64; i++)
      require(root + "livingTerritorialPopulation").runFlight(state, f, universe.plan.getRouteDefinition(f.routeID), world,
        f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
    universe.expeditions.tick(now);
  }
  assert.equal(miner.lowsecExpedition.status, "mining", "setup arrived at its real belt");
  const cancel = ({ forcePhase, visitAt } = {}) => {
    for (const id of escort.actorIDs) {
      const a = state.actors[id]; a.capsuleerRecovery = { phase: "home" }; a.stockDrawn = false;
    }
    for (const f of [miner, escort]) {
      const row = universe.capsuleerGroups.casualty(f, { lossID: `fixture:${f.flightID}` }, now);
      assert.ok(row, "missing escort starts real recovery");
      if (forcePhase) groupPorts.storage.put("groups", row.id, { ...row, phase: forcePhase, cancelledAtMs: now });
    }
    if (forcePhase) universe.capsuleerGroups.clear();
    if (visitAt) now = visitAt;
    universe.capsuleerGroups.tick(now, { clock: () => 0 });
  };
  const carry = units => {
    for (const id of miner.actorIDs) state.actors[id].miningHold = { ore: [] };
    state.actors[miner.actorIDs[0]].miningHold = { ore: [{ typeID: 1224, quantity: units, volume: 5 }] };
    miner.miningManifest.depositStatus = "pending";
  };
  const home = () => [miner, escort].every(f => universe.capsuleerGroups.get(f)?.phase === "complete");
  return { universe, ports, groupPorts, state, world, space, miner, escort, logs, deposits, dispatch, drive, get firstDispatch() { return firstDispatch; }, windowEnds,
    step, pass, until, cancel, carry, home, get now() { return now; }, set now(value) { now = value; } };
}

function assertHome(w, units) {
  w.until(w.home);
  for (const f of [w.miner, w.escort]) {
    assert.equal(f.phase, "docked"); assert.equal(f.currentSystemID, f.homeSystemID);
    assert.equal(f.lowsecExpedition.status, "cancelled"); assert.equal(f.capsuleerGroupRecovery, undefined);
  }
  assert.deepEqual(w.deposits, units ? [{ stationID: w.miner.homeStationID, units }] : []);
  w.step(); w.step();
  assert.equal(w.deposits.length, units ? 1 : 0);
}

test("W1 no legal fallback: the surviving miner and dead escort return home and deposit carried ore once", { skip }, t => {
  const w = wing(t); w.carry(120); w.cancel();
  assert.equal(w.universe.capsuleerGroups.get(w.miner).phase, "returning", "the wing leaves on the cancellation visit");
  assertHome(w, 120);
});

function observeAndShoot(t, w) {
  const scene = w.space.ensureScene(w.miner.currentSystemID);
  scene.sessions.set(920000999, { characterID: 920000999 }); scene.broadcastAddBalls = () => {};
  t.after(() => scene.sessions.clear());
  // Put the real holding journey on grid before the recovery hold starts.
  w.step(); w.step();
  assert.equal(w.miner.materialized, true);
  const hulls = w.miner.entityIDs.map(id => scene.getEntityByID(id));
  const attacker = { itemID: 9001, kind: "ship", radius: 50, position: { ...hulls[0].position } };
  const get = scene.getEntityByID.bind(scene);
  let gone = false;
  t.mock.method(scene, "getEntityByID", id => id === attacker.itemID ? (gone ? null : attacker) : get(id));
  const controller = require("../src/space/npc/npcService").getControllerByEntityID(hulls[0].itemID);
  const shoot = () => {
    w.logs.length = 0;
    w.now += 1000; controller.lastAggressedAtMs = w.now - 500; controller.lastAggressorID = attacker.itemID;
    w.universe.capsuleerGroups.tick(w.now, { clock: () => 0 });
    w.pass();
  };
  const leave = () => {
    const target = scene.getEntityByID(w.miner.warpPlan?.targetEntityID);
    if (target) for (const hull of hulls) {
      hull.position = { x: target.position.x + (Number(target.radius) || 0) + 5000, y: target.position.y, z: target.position.z };
      delete hull.pendingWarp; delete hull.warpState; hull.mode = "STOP";
    }
    gone = true; controller.lastAggressedAtMs = 0; controller.lastAggressorID = 0;
    scene.sessions.clear();
  };
  return { scene, shoot, hulls, leave };
}

test("W2 shot on the cancelled wing's return: the real flight lane decides to flee, then docks with its ore", { skip }, t => {
  const w = wing(t), shot = observeAndShoot(t, w);
  for (const hull of shot.hulls) hull.nativeCargoItems = [{ typeID: 1224, quantity: 30, volume: 5 }];
  w.cancel(); shot.shoot();
  assert.ok(w.logs.some(line => line.includes("[LivingFlee]") && line.includes("decision=")), "a decision in this pass");
  shot.leave();
  assertHome(w, shot.hulls.length * 30);
});

test("W3 a refused home route keeps the escape ladder and its one-second wake through the real lane", { skip }, t => {
  const w = wing(t), shot = observeAndShoot(t, w);
  t.mock.method(w.universe.journeys, "divert", () => ({ success: false, errorMsg: "HOME_ROUTE_REFUSED" }));
  // Isolate the blocked returning visit from the separate no-station behaviour.
  w.cancel({ forcePhase: "returning" });
  assert.equal(w.universe.capsuleerGroups.get(w.miner).blocker, "HOME_ROUTE_REFUSED");
  let escapeWake;
  const tickEscape = w.universe.journeys.tickEscape;
  if (tickEscape) t.mock.method(w.universe.journeys, "tickEscape", (...args) => {
    const handled = tickEscape(...args);
    if (handled) escapeWake = w.miner.nextTransitionAtMs;
    return handled;
  });
  shot.shoot();
  assert.ok(w.logs.some(line => line.includes("[LivingFlee]") && line.includes("decision=")), "blocked wing reached escape");
  assert.equal(w.miner.nextTransitionAtMs, escapeWake, "the hold preserved the initial ladder deadline");
  // The first successful warp sets its alignment deadline; the aligning pass
  // takes the ladder's one-second quiet wake, which the hold must also preserve.
  w.now += 1000; w.pass();
  assert.ok(w.miner.nextTransitionAtMs <= w.now + 1100, "hold must retain the ladder wake");
});

test("W4 cancelled pirate miner and escort can take the next dispatch after recovery", { skip }, t => {
  const w = wing(t); w.carry(120); w.cancel({ forcePhase: "cancelling" });
  w.until(w.home);
  // Reinforcement has issued the escort's replacement hulls at its own berth.
  for (const id of w.escort.actorIDs) { delete w.state.actors[id].capsuleerRecovery; w.state.actors[id].stockDrawn = true; }
  const previous = w.miner.lowsecExpedition.ownerID;
  w.drive(w.now + 60_000);
  assert.notEqual(w.miner.lowsecExpedition.ownerID, previous, "a new trip was dispatched");
  assert.equal(w.miner.lowsecExpedition.escortFlightID, w.escort.flightID);
  assert.equal(w.escort.lowsecExpedition.ownerID, w.miner.lowsecExpedition.ownerID);
});

test("W5 an empty cancelled return marks its manifest empty and releases it for the next trip", { skip }, t => {
  const w = wing(t); w.carry(0); w.cancel({ forcePhase: "cancelling" });
  w.until(w.home);
  assert.equal(w.miner.miningManifest.depositStatus, "empty");
  assert.deepEqual(w.deposits, []);
  for (const id of w.escort.actorIDs) { delete w.state.actors[id].capsuleerRecovery; w.state.actors[id].stockDrawn = true; }
  w.drive(w.now + 60_000);
  assert.equal(w.miner.miningManifest, null);
  assert.equal(w.miner.lowsecExpedition.status, "outbound");
});

test("W6 cancellation settles the existing mining window once, with no ore for return travel", { skip }, t => {
  const w = wing(t), miningState = require("../src/services/mining/miningRuntimeState");
  const apply = miningState.applyPersistedMiningBatch, batches = [];
  t.mock.method(miningState, "applyPersistedMiningBatch", (...args) => {
    const result = apply(...args);
    if (result.success) batches.push(result.data.results.reduce((n, row) => n + row.acceptedQuantity, 0));
    return result;
  });
  w.now += 5 * 60_000;
  const cancelledAt = w.now;
  w.cancel({ forcePhase: "cancelling" });
  w.until(w.home);
  assert.equal(batches.length, 1, "the unsettled window was applied once");
  assert.ok(batches[0] > 0);
  assert.equal(batches[0], w.miner.miningManifest.virtualMiningAccounting.depletedUnits);
  assert.equal(w.deposits.length, 1);
  assert.equal(w.deposits[0].units, w.miner.miningManifest.virtualMiningAccounting.transferredUnits);
  assert.ok(w.miner.miningManifest.completedAtMs <= cancelledAt, "no accrual during the trip home");
  w.step(); w.step(); assert.equal(batches.length, 1); assert.equal(w.deposits.length, 1);
});

for (const mode of ["hour limit", "saved fallback"]) {
  test(`W6b ${mode}: a delayed cancellation freezes the mining window at crew loss`, { skip }, t => {
    const w = wing(t), manifest = w.miner.miningManifest;
    w.now += 5 * 60_000;
    const lostAt = w.now, accounted = manifest.virtualAccountedMs || 0;
    const since = manifest.virtualCheckpointAtMs || manifest.physicalCapturedAtMs || manifest.startedAtMs;
    if (mode === "hour limit") {
      w.groupPorts.dockAllowed = () => true;
      w.cancel();
      w.until(() => w.universe.capsuleerGroups.get(w.miner).phase === "waiting");
    }
    const storage = require(root + "livingUniverseState"), flush = storage.flushDurably;
    t.mock.method(storage, "flushDurably", options => options?.queue === true
      ? { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING" } : flush(options));
    const ends = w.windowEnds; ends.length = 0;
    if (mode === "saved fallback") w.cancel({ forcePhase: "fallback", visitAt: lostAt + 2 * 3600000 });
    else {
      w.now = lostAt + 2 * 3600000;
      w.universe.capsuleerGroups.wake(w.miner, w.now);
      w.universe.capsuleerGroups.tick(w.now, { clock: () => 0 });
    }
    assert.deepEqual(ends, [lostAt], "only the time before crew loss is payable");
    assert.equal(manifest.simulatedDurationMs, accounted + Math.max(0, lostAt - since) * manifest.activityTimeMultiplier);
    assert.equal(w.miner.lowsecExpedition.settleAtHome, true);
    assert.deepEqual(w.deposits, []);
  });
}

test("G4 a pending deposit receipt with no holds keeps custody through repeated finishTask", { skip }, t => {
  const w = wing(t), manifest = w.miner.miningManifest;
  w.carry(0); manifest.depositID = "LEM-existing-pending-receipt";
  for (let n = 0; n < 2; n++) {
    assert.equal(w.groupPorts.finishTask(w.miner, { task: {} },
      { stationID: w.miner.homeStationID, systemID: w.miner.homeSystemID }, w.now), true);
    assert.equal(manifest.depositStatus, "pending");
    assert.equal(manifest.depositID, "LEM-existing-pending-receipt");
  }
  assert.deepEqual(w.deposits, []);
});

test("G2 a recovery visit flying the wing owns the journey tick; the runtime hold does not call it twice", { skip }, t => {
  const w = wing(t); w.groupPorts.dockAllowed = () => true;
  const tick = w.universe.journeys.tick; let calls = 0;
  t.mock.method(w.universe.journeys, "tick", (runtime, flight, now) => {
    if (flight === w.miner) calls++;
    return tick(runtime, flight, now);
  });
  w.cancel(); const before = calls;
  assert.equal(before, 1, "the recovery visit ticked its journey once");
  w.pass(); assert.equal(calls, before, "the hold did not tick the journey again");
});

test.after(() => require("../src/gameStore").shutdown("crew-recovery-freeze-world-test"));

// Added last so the rows above keep their fixture days. MUST hold on every host, loaded or not: a
// slice clock that reads 20 ms later on every call makes the 5,000-pilot plan spend the shipped
// slice (T2 item C, 34b6dd003), so the first call launches nothing; the kept plan then launches on a
// resumed slice. A plan that ate every slice would leave the escort unclaimed.
test("W7 a sliced first dispatch whose plan spends the slice claims the escort on a later slice", { skip }, t => {
  let clock = 0;
  const w = wing(t, { sliceClock: () => (clock += 20) });
  const first = w.firstDispatch;
  t.diagnostic(`first call ${JSON.stringify(first)}`);
  assert.equal(first.launched, false, "the plan spent the first slice");
  assert.equal(first.launches, 0);
  assert.equal(first.cutSlices, 1);
  assert.equal(first.pending, true, "the cut pass stays open with its plan");
  assert.ok(first.slicesToLaunch >= 2 && first.slicesToLaunch <= 31, String(first.slicesToLaunch));
  assert.ok(w.miner.lowsecExpedition.escortFlightID, "a resumed slice claims the escort");
  assert.equal(w.escort.lowsecExpedition.ownerID, w.miner.lowsecExpedition.ownerID);
});
