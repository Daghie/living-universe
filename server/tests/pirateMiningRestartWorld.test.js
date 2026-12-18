"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
let fixtureNumber = 0;

test.before(() => {
  if (skip) return;
  // These expeditions are saved after the world has already booted. Make
  // that first boot record the belt marker before any trip creates rocks.
  const mining = require("../src/services/mining/miningRuntimeState");
  assert.equal(mining.resetPersistedBeltAsteroidState().markerWritten, true);
});

async function trip(t, { restart = true, outbound = false, empire = false, carried = 0, moon = false } = {}) {
  const adapter = require(root + "livingLowsecExpeditionRuntime"), factory = adapter.createExpeditionRuntime;
  const pirates = require("../src/_secondary/pirateMining"), pirateFactory = pirates.createPirateMining;
  let ports, piratePorts, now = 1800000000000 + fixtureNumber++ * 86400000, state;
  const deposits = [], pilotEvents = [];
  t.mock.method(adapter, "createExpeditionRuntime", d => { ports = d; return factory(d); });
  t.mock.method(pirates, "createPirateMining", d => { piratePorts = d; return pirateFactory(d); });
  // The fixture drives ONE whole pirate pass (below) and never resumes a cut one, so it pins the L14 slice to 0:
  // this own config object does not see world.env, and the clamp fallback (10 ms) would cut the pass.
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    config: { miningMissionsEnabled: true, livingUniversePirateMiningSliceMs: 0 }, logPilotState: event => pilotEvents.push(event),
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
      notifyMiningArrival(f, stationID) {
        if (!(f.miningManifest.completedAtMs > 0)) return false;
        deposits.push({ stationID, units: f.miningManifest.ore.reduce((n, r) => n + r.quantity, 0) });
        f.miningManifest.depositStatus = "delivered"; ports.clearCargo(f); return true;
      } },
  });
  t.after(() => universe.cleanupDisabled(now));
  state = universe.plan.buildPopulationPlan(5000, now);
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger(); stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  const initialMiner = Object.values(state.flights).find(f => empire
    ? f.family === "miner" && f.homeFactionID === 500003 && f.tier === "specialist"
    : f.pirateMining?.resource === (moon ? "moon" : "ore") && [3, 4].includes(f.rung));
  assert.ok(initialMiner);
  for (const f of Object.values(state.flights)) if (f.family === "miner" && f !== initialMiner) f.missionID = "fixture-other-work";
  const world = require("../src/space/worldData"), space = require("../src/space/runtime");
  if (empire) {
    const wanted = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Kernite");
    const permission = require(root + "livingLowsecExpeditionPermission");
    const intelligence = require("../src/services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
    let candidate;
    for (const systemID of intelligence.effectiveSystemsForAsteroidType(wanted)) {
      const path = permission.plan(world, initialMiner.homeFactionID, initialMiner.currentSystemID, systemID, 32, wanted);
      if (!(path?.length > 1)) continue;
      const belt = world.getAsteroidBeltsForSystem(systemID).find(b => ports.offGrid().listOffGridMineables({
        systemID, beltID: Number(b.itemID), yieldTypeIDs: [wanted] }).length);
      if (belt) { candidate = { systemID }; break; }
    }
    assert.ok(candidate, "a reachable native empire ore belt");
    let result;
    for (let n = 0; n < 100; n++) {
      result = universe.expeditions.claim({ missionID: "native-empire-request", corporationID: initialMiner.homeCorporationID,
        systemID: candidate.systemID, typeID: wanted, requestedUnits: 100, nowMs: now + n });
      if (result.success || result.errorMsg !== "ESCORT_ROUTE_SEARCH_PENDING") break;
    }
    assert.equal(result.success, true, result.errorMsg);
  } else {
    const candidates = piratePorts.destinations(initialMiner, moon);
    let candidate;
    if (moon) {
      // Select real native geology rather than an artificial moon instance.
      t.mock.method(require("../src/services/dungeon/dungeonUniverseSiteService"), "listLowsecMiningSites", () => []);
      t.mock.method(require("../src/services/mining/lowsecAnomalyResources"), "list", () => []);
      const policy = require("../src/services/mining/lowsecResourcePolicy");
      const mining = require("../src/services/mining/miningRuntimeState");
      for (const c of candidates) {
        if (c.systemID === initialMiner.currentSystemID) continue;
        const band = policy.resolveSystemResourceBand(c.systemID);
        const belt = world.getAsteroidBeltsForSystem(c.systemID).find(b => policy.moonBelts.occupied(Number(b.itemID), band));
        if (!belt) continue;
        const deadline = Date.now() + 10000;
        while (true) {
          try { mining.getMoonBeltEntities(c.systemID, belt); break; }
          catch (error) {
            if (!error.pending || Date.now() >= deadline) throw error;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        assert.equal(mining.ensurePersistedAsteroidBaselines(c.systemID, { beltIDs: [Number(belt.itemID)] }).success, true);
        candidate = c; break;
      }
    } else candidate = candidates.find(c => c.systemID !== initialMiner.currentSystemID && world.getAsteroidBeltsForSystem(c.systemID).length);
    assert.ok(candidate, "a native belt on the real expedition route");
    pirateFactory({ ...piratePorts, destinations: () => moon ? [candidate] : [], supplyTargets: () => new Map([
      [`${initialMiner.homeCorporationID}:${initialMiner.currentSystemID}`, [{ ...candidate, requiresEscort: true }]],
    ]) })(now);
  }
  assert.ok(initialMiner.lowsecExpedition?.escortFlightID);
  const minerID = initialMiner.flightID, escortID = initialMiner.lowsecExpedition.escortFlightID;
  state.flights = { [minerID]: initialMiner, [escortID]: state.flights[escortID] };
  const actorIDs = Object.values(state.flights).flatMap(f => f.actorIDs);
  state.actors = Object.fromEntries(actorIDs.map(id => [id, state.actors[id]]));
  universe._testing.setRuntimeStateForTest(state, now);
  const miner = () => state.flights[minerID];
  const run = (f, at) => {
    for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= at && i < 64; i++)
      require(root + "livingTerritorialPopulation").runFlight(state, f, universe.plan.getRouteDefinition(f.routeID), world,
        f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
  };
  const step = () => {
    now += 60_000;
    for (const id of [minerID, escortID]) run(state.flights[id], now);
    universe.expeditions.tick(now);
  };
  const until = (predicate, limit = 600) => {
    for (let n = 0; n < limit && !predicate(); n++) step();
    assert.ok(predicate(), JSON.stringify({ op: miner().lowsecExpedition, phase: miner().phase,
      stage: miner().missionJourney?.stage, status: miner().missionJourney?.status }));
  };
  if (!outbound) until(() => miner().lowsecExpedition.status === "mining");
  const mining = require("../src/services/mining/miningRuntimeState"), site = miner().lowsecExpedition.site;
  assert.equal(Boolean(site.instanceID), false, "ordinary native belt, not a finite site");
  const rocks = ports.offGrid().listOffGridMineables({ systemID: site.systemID, beltID: site.dutyAnchorID, seedBaselines: false });
  assert.ok(rocks.length);
  const typeID = empire || moon ? miner().lowsecExpedition.typeID : (rocks.find(r => r.yieldTypeID === 17433) || rocks[0]).yieldTypeID;
  for (const f of Object.values(state.flights)) f.lowsecExpedition.typeID = typeID;
  if (carried) {
    const rock = rocks.find(r => r.yieldTypeID === typeID);
    state.actors[miner().actorIDs[0]].miningHold = { ore: [{ typeID, quantity: carried, volume: rock.unitVolume }] };
    miner().miningManifest.ore = [{ typeID, quantity: carried, volume: rock.unitVolume }];
  }
  const storage = require(root + "livingUniverseState");
  if (restart) {
    assert.equal(storage.writeState({ ...state, updatedAtMs: now }).success, true);
    assert.equal(storage.flushDurably().success, true);
    state = storage.readState(); universe._testing.setRuntimeStateForTest(state, now);
    universe._testing.recoverLoadedState(state, now);
    assert.ok(mining.resetPersistedBeltAsteroidState().entitiesCleared > 0, "the real startup reset removed native rows");
    const remaining = ports.offGrid().listOffGridMineables({ systemID: site.systemID, beltID: site.dutyAnchorID, seedBaselines: false });
    if (moon) {
      assert.ok(remaining.length > 0, "finite native moon rows survive downtime");
      assert.ok(remaining.every(r => require("../src/_secondary/moonBeltPolicy").ore(r.yieldTypeID)));
    } else assert.equal(remaining.length, 0, "no scene or new dispatch has reseeded the trip");
  }
  if (outbound) until(() => miner().lowsecExpedition.status === "mining");
  const ore = () => miner().actorIDs.flatMap(id => state.actors[id].miningHold?.ore || []);
  const units = () => ore().filter(r => r.typeID === typeID).reduce((n, r) => n + r.quantity, 0);
  const settle = () => { now += 5 * 60_000; assert.equal(universe.expeditions.release(minerID, miner().lowsecExpedition.ownerID, now), true); };
  const finish = () => until(() => miner().lowsecExpedition.status === "complete");
  return { universe, world, space, ports, mining, site, typeID, miner, units, ore, run, step, until, settle, finish,
    pilotEvents, deposits, get state() { return state; }, get now() { return now; }, set now(value) { now = value; } };
}

test("G1 a typed pirate trip without a restart still mines its ordered ore", { skip }, async t => {
  const w = await trip(t, { restart: false }); w.settle();
  assert.ok(w.units() > 0);
  assert.ok(w.ore().every(r => r.typeID === w.typeID));
});

test("R1 a saved typed pirate trip mining at startup reconstructs its native belt and carries ore", { skip }, async t => {
  const w = await trip(t), cycle = w.miner().miningCycleNumber;
  w.settle();
  assert.ok(w.units() > 0, "the saved ordered ore reaches the hold after reset");
  assert.equal(w.miner().miningCycleNumber, cycle);
  assert.ok(w.ore().every(r => r.typeID === w.typeID));
});

test("G7 the ordinary expedition tick starts home with ore without replacing an empty manifest", { skip }, async t => {
  const w = await trip(t), cycle = w.miner().miningCycleNumber;
  w.until(() => {
    assert.ok(!(w.miner().miningCycleNumber > cycle && w.units() === 0), "the trip did not climb cycles with an empty hold");
    return w.miner().lowsecExpedition.status === "returning";
  });
  assert.ok(w.units() > 0, "the ordinary tick sends the restarted trip home with its ore");
});

test("R2 a saved typed pirate trip outbound at startup arrives and mines its ordered ore", { skip }, async t => {
  const w = await trip(t, { outbound: true }); w.settle();
  assert.ok(w.units() > 0, "the outbound trip finds its native ore after the restart");
  assert.ok(w.ore().every(r => r.typeID === w.typeID));
});

test("R3 a saved typed empire expedition still serves its order and credits the delivery once", { skip }, async t => {
  const w = await trip(t, { empire: true }), owner = w.miner().lowsecExpedition.ownerID;
  w.settle(); const units = w.units();
  assert.ok(units > 0, "the empire order obtains its typed native ore after restart");
  w.finish();
  const first = w.universe.expeditions.report(w.miner().flightID).data;
  assert.equal(first.missionID, owner); assert.equal(first.delivered, true); assert.equal(first.deliveredUnits, units);
  assert.equal(first.lost, false); assert.ok(first.deliveryID);
  w.step(); w.step();
  assert.deepEqual(w.universe.expeditions.report(w.miner().flightID).data, first);
  assert.deepEqual(w.deposits, [{ stationID: w.miner().lowsecExpedition.homeStationID, units }]);
});

test("R4 repeated settlement and dock visits conserve one debit, one deposit and the original order deadline", { skip }, async t => {
  const w = await trip(t), op = w.miner().lowsecExpedition, start = op.startedAtMs, typeID = op.typeID;
  const apply = w.mining.applyPersistedMiningBatch, transactions = new Map();
  t.mock.method(w.mining, "applyPersistedMiningBatch", (...args) => {
    const result = apply(...args);
    if (result.success) transactions.set(args[0].transactionID, result.data.results.reduce((n, r) => n + r.acceptedQuantity, 0));
    return result;
  });
  w.settle(); const units = w.units();
  assert.ok(units > 0, "custody contains the restarted trip's ore");
  const manifest = w.miner().miningManifest;
  assert.equal(transactions.size, 1);
  const rows = Object.values(w.mining.readPersistedSystemEntities(w.site.systemID)).filter(r =>
    r.beltID === w.site.dutyAnchorID && r.yieldTypeID === typeID);
  assert.equal(rows.reduce((n, r) => n + r.originalQuantity - r.remainingQuantity, 0), [...transactions.values()][0]);
  const profile = require("../src/space/npc/governance/fittedShipProfile"), duty = require(root + "livingMiningDuty");
  for (const id of w.miner().actorIDs) {
    const actor = w.state.actors[id], fitted = profile.resolveActorFittedProfile(actor);
    const held = (actor.miningHold?.ore || []).reduce((n, r) => n + r.quantity * r.volume, 0);
    assert.ok(held <= duty.miningHoldCapacityM3(fitted, profile.haulCapacityForTypeM3(fitted, typeID)));
  }
  w.settle(); assert.equal(w.units(), units); assert.equal(transactions.size, 1);
  w.finish(); w.step(); w.step();
  assert.deepEqual(w.deposits, [{ stationID: op.homeStationID, units }]);
  assert.equal(op.deliveredUnits, units); assert.equal(op.startedAtMs + 3 * 3600000, start + 3 * 3600000);
  assert.equal(op.typeID, typeID); assert.equal(transactions.size, 1);
  assert.equal(manifest.virtualMiningAccounting.transferredUnits, units);
});

test("R5 ore already carried at startup survives and newly mined ore is added and delivered once", { skip }, async t => {
  const carried = 20, w = await trip(t, { carried });
  assert.equal(w.units(), carried, "saved cargo survives reload and belt reset");
  w.settle(); const units = w.units();
  assert.ok(units > carried, "new ore is added on top of carried ore");
  assert.equal(units, carried + w.miner().miningManifest.virtualMiningAccounting.transferredUnits);
  w.finish(); w.step(); w.step();
  assert.deepEqual(w.deposits, [{ stationID: w.miner().lowsecExpedition.homeStationID, units }]);
});

test("R6 a typed trip restarted before an escape resumes ore, excludes hidden time and is credited once", { skip }, async t => {
  const w = await trip(t);
  t.mock.method(Date, "now", () => w.now);
  const f = w.miner(), beforeMining = f.lowsecExpedition.miningStartedAtMs;
  const scene = w.space.ensureScene(f.currentSystemID);
  scene.sessions.set(920000999, { characterID: 920000999 }); scene.broadcastAddBalls = () => {};
  t.after(() => scene.sessions.clear());
  w.step(); w.step(); assert.equal(f.materialized, true);
  const hulls = () => f.entityIDs.map(id => scene.getEntityByID(id));
  for (const hull of hulls()) hull.nativeCargoItems = [];
  let gone = false;
  const attacker = { itemID: 9001, kind: "ship", radius: 50, position: { ...hulls()[0].position } };
  const get = scene.getEntityByID.bind(scene);
  t.mock.method(scene, "getEntityByID", id => id === 9001 ? (gone ? null : attacker) : get(id));
  const controller = require("../src/space/npc/npcService").getControllerByEntityID(hulls()[0].itemID);
  const tick = () => {
    w.now += 1000;
    if (!gone) { controller.lastAggressedAtMs = w.now - 500; controller.lastAggressorID = 9001; }
    w.universe.journeys.tick(w.space, f, w.now);
  };
  tick(); assert.equal(f.missionJourney.physicalStage, "fleeing");
  const target = scene.getEntityByID(f.warpPlan?.targetEntityID);
  assert.ok(target);
  for (const hull of hulls()) {
    hull.position = { x: target.position.x + (Number(target.radius) || 0) + 5000, y: target.position.y, z: target.position.z };
    delete hull.pendingWarp; delete hull.warpState; hull.mode = "STOP";
  }
  for (let n = 0; n < 3; n++) tick();
  const hiddenUnits = w.units();
  for (let n = 0; n < 5; n++) w.step();
  assert.equal(w.units(), hiddenUnits, "nothing accrued during five hidden minutes");
  assert.deepEqual(w.deposits, []);
  gone = true; controller.lastAggressedAtMs = 0; controller.lastAggressorID = 0;
  scene.sessions.clear();
  require("../src/space/liveEvents/livingPilotEvents").emit("playerLeftSystem", { session: {} }, f.currentSystemID, w.now);
  w.until(() => w.pilotEvents.some(e => e.reason === "accrual-resumed") &&
    f.missionJourney?.status === "arrived" && f.missionJourney.stage === "holding");
  const resumed = w.pilotEvents.find(e => e.reason === "accrual-resumed");
  assert.ok(resumed.extra.pausedMs >= 5 * 60_000);
  assert.equal(f.lowsecExpedition.miningStartedAtMs, beforeMining + resumed.extra.pausedMs);
  w.settle();
  const delivered = w.units();
  assert.ok(delivered > hiddenUnits, "ore rises after accrual-resumed");
  w.finish(); w.step(); w.step();
  assert.deepEqual(w.deposits, [{ stationID: f.lowsecExpedition.homeStationID, units: delivered }]);
  assert.equal(f.lowsecExpedition.deliveredUnits, delivered);
});

test("G2 repeated native reads preserve partial and exhausted persisted rows without reset", { skip }, async t => {
  const w = await trip(t, { restart: false }), query = { systemID: w.site.systemID, beltID: w.site.dutyAnchorID };
  const row = Object.values(w.mining.readPersistedSystemEntities(query.systemID)).find(r => r.beltID === query.beltID && r.originalQuantity > 2);
  assert.ok(row);
  for (const remainingQuantity of [Math.floor(row.originalQuantity / 2), 0]) {
    assert.equal(w.mining.writePersistedSystemEntity(query.systemID, row.entityID, { ...row, remainingQuantity }), true);
    assert.equal(w.mining.readPersistedSystemEntities(query.systemID)[row.entityID].remainingQuantity, remainingQuantity);
    for (let n = 0; n < 3; n++) {
      w.ports.offGrid().listOffGridMineables(query);
      assert.equal(w.mining.readPersistedSystemEntities(query.systemID)[row.entityID].remainingQuantity, remainingQuantity);
    }
  }
});

test("G4 ordinary empire duty rebuilds its native belt after startup reset", { skip }, async t => {
  const w = await trip(t, { empire: true }), f = w.miner();
  delete f.lowsecExpedition; f.missionJourney = null; f.miningManifest = null;
  const duty = { ...w.site, yieldTypeIDs: [w.typeID], stationID: f.homeStationID };
  w.universe.machines.ensureMiningManifest(f, duty, w.now);
  w.now += 5 * 60_000;
  assert.equal(w.universe.machines.completeVirtualMiningDuty(w.space, duty, f, w.now), true);
  assert.ok(w.units() > 0);
});

test("G3b a typed native-moon trip keeps its generation and mines only its pinned ore after reset", { skip }, async t => {
  const w = await trip(t, { moon: true }), f = w.miner();
  const pinned = [...f.lowsecExpedition.site.entityIDs]; assert.ok(pinned.length > 0);
  const moonRows = () => Object.values(w.mining.readPersistedSystemEntities(w.site.systemID)).filter(r =>
    r.beltID === w.site.dutyAnchorID && r.resourceSource === "moon-belt");
  const before = structuredClone(moonRows()), accepted = new Map();
  assert.ok(before.every(r => r.resourceGeneration > 0));
  const apply = w.mining.applyPersistedMiningBatch;
  t.mock.method(w.mining, "applyPersistedMiningBatch", (...args) => {
    const result = apply(...args);
    if (result.success) for (const row of result.data.results) accepted.set(row.entityID,
      (accepted.get(row.entityID) || 0) + row.acceptedQuantity);
    return result;
  });
  w.settle();
  assert.ok(w.units() > 0); assert.ok(w.ore().every(r => r.typeID === w.typeID));
  assert.ok([...accepted.keys()].every(id => pinned.includes(id)));
  const after = moonRows();
  assert.deepEqual(after.map(r => r.entityID).sort(), before.map(r => r.entityID).sort());
  for (const row of before) {
    const saved = after.find(r => r.entityID === row.entityID);
    assert.equal(saved.resourceGeneration, row.resourceGeneration);
    assert.equal(saved.remainingQuantity, row.remainingQuantity - (accepted.get(row.entityID) || 0));
  }
  assert.deepEqual(f.lowsecExpedition.site.entityIDs, pinned);
  const ordinary = Object.values(w.mining.readPersistedSystemEntities(w.site.systemID)).filter(r =>
    r.beltID === w.site.dutyAnchorID && r.resourceSource !== "moon-belt");
  assert.ok(ordinary.every(r => r.remainingQuantity === r.originalQuantity), "ordinary ore was never mined");
});

test("G5 settlement seeds only its own belt; covered baseline reads neither write nor flush", { skip }, async t => {
  const w = await trip(t), calls = [], counters = { writes: 0, flushes: 0 };
  const ensure = w.mining.ensurePersistedAsteroidBaselines, store = require("../src/gameStore");
  let inSeed = false;
  for (const method of ["write", "flushTableAsync", "flushTableSync"]) {
    const original = store[method];
    t.mock.method(store, method, (...args) => {
      if (inSeed && args[0] === w.mining.MINING_RUNTIME_TABLE) counters[method === "write" ? "writes" : "flushes"]++;
      return original(...args);
    });
  }
  t.mock.method(w.mining, "ensurePersistedAsteroidBaselines", (...args) => {
    inSeed = true;
    try { const result = ensure(...args); calls.push({ systemID: args[0], belts: args[1].beltIDs, seeded: result.data?.seededCount }); return result; }
    finally { inSeed = false; }
  });
  w.settle();
  assert.ok(calls.every(c => c.systemID === w.site.systemID && c.belts.length === 1 && c.belts[0] === w.site.dutyAnchorID));
  // On the base the broken settlement seeded nothing; establish that same belt
  // explicitly so the coverage guard is green before and after the route fix.
  const query = { systemID: w.site.systemID, beltID: w.site.dutyAnchorID };
  w.ports.offGrid().listOffGridMineables(query);
  calls.length = 0; counters.writes = 0; counters.flushes = 0;
  w.ports.offGrid().listOffGridMineables(query);
  w.ports.offGrid().listOffGridMineables(query);
  assert.equal(calls.length, 2); assert.ok(calls.every(c => c.seeded === 0));
  assert.deepEqual(counters, { writes: 0, flushes: 0 });
});

test.after(() => require("../src/gameStore").shutdown("pirate-mining-restart-world-test"));
