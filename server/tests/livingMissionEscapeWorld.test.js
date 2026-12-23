"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// node:test keeps every case's t.after callback, and with it the whole closure scope that built the case's
// 5,000-pilot world, until the file ends. Drop the callback once it has run so the world can be collected.
const caseHooks = new WeakMap();
function afterCase(t, fn, { last = false } = {}) {
  let entry = caseHooks.get(t);
  if (!entry) {
    entry = { run: [], last: [] }; caseHooks.set(t, entry);
    t.after(async () => {
      const { run, last: final } = entry; entry = null; caseHooks.delete(t);
      let failure = null;
      for (const hook of [...run, ...final]) { try { await hook(); } catch (error) { failure ||= error; } }
      run.length = final.length = 0;
      if (failure) throw failure;
    });
  }
  entry[last ? "last" : "run"].push(fn);
}

// The scene is a process-wide singleton, so a function assigned onto it outlives its case. Even an empty
// arrow keeps the case's whole function scope (its world) alive, because V8 shares one context per scope.
// Assign through here so the scene gets its own method back when the case ends.
function overrideScene(t, scene, name, fn) {
  const saved = Object.getOwnPropertyDescriptor(scene, name);
  scene[name] = fn;
  afterCase(t, () => { if (saved) Object.defineProperty(scene, name, saved); else delete scene[name]; });
}

// Every case plans a 5,000-pilot world and queues its stock rows (about 12-19 MB) for the persistence worker. The next
// case's first sync fence has a fixed 5 s contract, so when the worker is slower than a case (a loaded host) that case
// fails FLUSH_ERROR and so does every case after it (#439/#704). Let the worker finish the queued rows, off the game
// thread, before the next case starts; the fence contract itself is not touched.
test.afterEach(async () => {
  if (skip) return;
  // clear() does not save: do it here, so the removals are not in the same waited save as the next case's grant.
  require(root + "livingCorporationStock").createCorporationStockLedger().clear();
  await require("../src/gameStore").waitForDirtyTableFlushes();
});

// A physical expedition wing (a player is in its belt system) that is shot escapes by the worker
// ladder and the expedition survives it (LU Mining I2.7). Fixture: miningLimitUnsettledWorld.
const root = "../src/space/npc/ambientTraffic/";

function wing(t, { pilotLines = null, oreName = "Brimful Zeolites", lowsec = false } = {}) {
  const adapter = require(root + "livingLowsecExpeditionRuntime"), original = adapter.createExpeditionRuntime;
  let ports; const deposits = [];
  t.mock.method(adapter, "createExpeditionRuntime", d => { ports = d; return original(d); });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    ...(pilotLines ? { logPilotState: fields => pilotLines.push(fields) } : {}),
    config: { miningMissionsEnabled: true },
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
      notifyMiningArrival(f) {
        if (!(f.miningManifest.completedAtMs > 0)) return false;
        deposits.push((f.miningManifest.ore || []).reduce((sum, row) => sum + row.quantity, 0));
        f.miningManifest.depositStatus = "delivered"; return true; } },
  });
  // Every case owns its runtime, including global pilot-event listeners and physical hulls.
  // Match the product disable lifecycle before another case allocates its 5,000 pilots.
  afterCase(t, () => universe.cleanupDisabled(now));
  // Product singletons (the shared combat calls, pilot log, gas sites) keep the closures of the runtime that first
  // used them, so a finished case's runtime cannot be collected. Drop what it holds that is big: the 5,000-pilot state.
  afterCase(t, () => { universe._testing.setRuntimeStateForTest(null, now); state = null; ports = null; }, { last: true });
  let now = 1800000000000, state = universe.plan.buildPopulationPlan(5000, now);
  universe._testing.setRuntimeStateForTest(state, now);
  // Each case starts with its own empty stock: the previous case's issued fits would otherwise be returned here in
  // one transaction (about 15,000 rows), which can miss the 5 s fence on a loaded host.
  const stock = universe.machines.getCorporationStockLedger(); stock.clear();
  assert.equal(stock.factionResources.listCustody().length, 0, "no custody left from an earlier case");
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  const world = require("../src/space/worldData"), space = require("../src/space/runtime");
  const oreTypeID = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName(oreName);
  const permission = require(root + "livingLowsecExpeditionPermission");
  const miner = Object.values(state.flights).find(f => f.family === "miner" && f.homeFactionID === 500003 && f.tier === "specialist");
  assert.ok(miner);
  for (const f of Object.values(state.flights)) if (f.family === "miner" && f !== miner) f.missionID = "fixture-other-work";
  const candidate = universe.expeditions.listSites(oreTypeID, miner.homeCorporationID).find(row =>
    (!lowsec || Number(world.getSolarSystemByID(row.systemID)?.security) < 0.45) && permission.plan(world, miner.homeFactionID, miner.currentSystemID, row.systemID, 32, oreTypeID)?.length > 1);
  assert.ok(candidate);
  let result;
  for (let pass = 0; pass < 100; pass++) {
    result = universe.expeditions.claim({ missionID: "native-empire-request", corporationID: miner.homeCorporationID,
      systemID: candidate.systemID, typeID: oreTypeID, requestedUnits: 100, nowMs: now + pass });
    if (result.success || result.errorMsg !== "ESCORT_ROUTE_SEARCH_PENDING") break;
  }
  assert.equal(result.success, true, result.errorMsg);
  const minerID = miner.flightID, escortID = miner.lowsecExpedition.escortFlightID, escort = state.flights[escortID];
  const run = (f, at) => {
    for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= at && i < 64; i++)
      require(root + "livingTerritorialPopulation").runFlight(state, f, universe.plan.getRouteDefinition(f.routeID), world,
        f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
  };
  const step = () => { now += 60000; for (const id of [minerID, escortID]) run(state.flights[id], now); universe.expeditions.tick(now); };
  const advanceUntil = (predicate, limit = 1000) => {
    for (let i = 0; !predicate() && i < limit; i++) step();
    assert.ok(predicate(), JSON.stringify(state.flights[minerID].lowsecExpedition));
  };
  const w = { universe, ports, world, space, deposits, minerID, escortID, get now() { return now; }, set now(v) { now = v; },
    get state() { return state; }, set state(v) { state = v; }, get escort() { return state.flights[escortID]; },
    step, advanceUntil, run, miner: () => state.flights[minerID] };
  return w;
}

const ATTACKER = 9001;
const oreOf = (w, flightID) => w.state.flights[flightID].actorIDs.reduce((sum, id) =>
  sum + ((w.state.actors[id].miningHold?.ore) || []).reduce((n, row) => n + row.quantity, 0), 0);

// A LOCAL warning at the belt, with no station available: the real journey flies to a celestial.
function locallyHiddenWing(t) {
  const pilotLines = [], w = wing(t, { pilotLines });
  t.mock.method(Date, "now", () => w.now);
  w.advanceUntil(() => w.miner().lowsecExpedition.status === "mining");
  const f = w.miner(), scene = w.space.ensureScene(f.currentSystemID);
  scene.sessions.set(920000999, { characterID: 920000999 });
  overrideScene(t, scene, "broadcastAddBalls", () => {});
  const statics = scene.staticEntities;
  afterCase(t, () => { scene.sessions.clear(); scene.staticEntities = statics; w.universe.machines.cleanupPhysicalFlight(f); });
  w.step(); w.step();
  assert.equal(f.materialized, true);
  const hulls = () => f.entityIDs.map(id => scene.getEntityByID(id));
  const gate = statics.find(s => s.kind === "stargate");
  assert.ok(gate);
  const hostiles = new Map([[ATTACKER, { itemID: ATTACKER, kind: "ship", typeID: 12015,
    position: { ...gate.position }, radius: 50 }]]);
  const realGet = scene.getEntityByID.bind(scene);
  t.mock.method(scene, "getEntityByID", id => hostiles.get(id) || realGet(id));
  scene.staticEntities = statics.filter(s => s.kind !== "station");
  const tick = () => { w.now += 1000; w.universe.journeys.tick(w.space, f, w.now); };
  assert.equal(w.universe.pilots.escape(f, { cause: "local", srcID: ATTACKER }, w.now), true);
  tick();
  const plan = f.warpPlan, targetID = plan?.targetEntityID;
  const target = scene.staticEntities.find(s => s.itemID === targetID);
  assert.ok(target && ["planet", "moon", "asteroidBelt"].includes(target.kind), "a celestial refuge");
  for (let i = 0; i < 60 && !plan.orders.every(o => o.issuedAtMs > 0); i++) tick();
  assert.ok(plan.orders.every(o => o.issuedAtMs > 0), "the whole wing's warp was issued");
  for (const hull of hulls()) {
    hull.position = { x: target.position.x + (Number(target.radius) || 0) + 5000, y: target.position.y, z: target.position.z };
    delete hull.pendingWarp; delete hull.warpState; hull.mode = "STOP";
  }
  tick(); tick();
  assert.equal(f.missionJourney.physicalStage, "fleeing");
  assert.equal(f.nextTransitionAtMs, w.now + 5000, "hiding at the celestial, not still aligning");
  return Object.assign(w, { f, scene, hostiles, gate, hulls, tick, pilotLines });
}

test("W1: a mining-trip wing hidden after LOCAL resumes its leg when the hostile dies and only his pod stays", { skip }, t => {
  const e = locallyHiddenWing(t), podID = ATTACKER + 1;
  const j = e.f.missionJourney, ownerID = j.ownerID;
  e.hostiles.delete(ATTACKER);
  e.hostiles.set(podID, { itemID: podID, kind: "ship", typeID: 670, position: { ...e.gate.position }, radius: 2 });
  // The next LOCAL sign names the current ship (the pod), as livingWorkerWarnings does.
  assert.equal(e.universe.pilots.escape(e.f, { cause: "local", srcID: podID }, e.now), true);
  const diedAt = e.now;
  e.tick();
  for (let i = 0; i < 60 && !e.pilotLines.some(line => line.reason === "resume"); i++) e.tick();
  assert.ok(e.pilotLines.some(line => line.reason === "resume"), "resume within one tick + WARNING_HOLD_MS");
  assert.ok(e.now <= diedAt + 61_000);
  assert.ok(e.scene.getEntityByID(podID), "the pod is still at the gate");
  assert.equal(e.f.missionJourney, j, "the same journey resumes");
  assert.equal(j.ownerID, ownerID);
  assert.equal(j.physicalStage, null, "no longer fleeing");
  assert.equal(j.stage, "waiting", "ready to re-fly the leg from the celestial");
  e.tick();
  assert.equal(j.stage, "travel", "the wing flies its leg again");
  assert.notEqual(j.physicalStage, "fleeing");
  assert.equal(e.f.materialized, true);
});

test("C1: a hostile reshipped into a real ship in space keeps the locally warned mining wing hidden", { skip }, t => {
  const e = locallyHiddenWing(t), reshipID = ATTACKER + 1;
  e.hostiles.delete(ATTACKER);
  e.hostiles.set(reshipID, { itemID: reshipID, kind: "ship", typeID: 12015, position: { ...e.gate.position }, radius: 50 });
  assert.equal(e.universe.pilots.escape(e.f, { cause: "local", srcID: reshipID }, e.now), true);
  const positions = e.hulls().map(hull => ({ ...hull.position }));
  for (let i = 0; i < 121; i++) e.tick();
  assert.equal(e.f.missionJourney.physicalStage, "fleeing");
  assert.deepEqual(e.hulls().map(hull => hull.position), positions, "still at the same refuge");
  assert.equal(e.f.warpPlan, null, "no new travel plan");
  assert.equal(e.pilotLines.some(line => line.reason === "resume"), false);
});

// The wing at its belt, a player in the system, 120 units of ore in each hull, then shot once.
function shotAtBelt(t, { land: doLand = true } = {}) {
  const w = wing(t);
  t.mock.method(Date, "now", () => w.now);        // the scheduler's clock is the test's clock
  w.advanceUntil(() => w.miner().lowsecExpedition.status === "mining");
  const f = w.miner(), systemID = f.currentSystemID;
  const scene = w.space.ensureScene(systemID);
  scene.sessions.set(920000999, { characterID: 920000999 });
  overrideScene(t, scene, "broadcastAddBalls", () => {});
  afterCase(t, () => scene.sessions.clear());
  w.step(); w.step();
  assert.equal(f.materialized, true, "the wing is on the grid");
  const hulls = () => f.entityIDs.map(id => scene.getEntityByID(id));
  for (const e of hulls()) e.nativeCargoItems = [{ typeID: 1224, quantity: 120, volume: 5 }];
  const hullOre = hulls().length * 120;
  const attacker = { itemID: ATTACKER, kind: "ship", position: { ...hulls()[0].position }, radius: 50 };
  const realGet = scene.getEntityByID.bind(scene);
  overrideScene(t, scene, "getEntityByID", id => id === ATTACKER ? (w.attackerGone ? null : attacker) : realGet(id));
  const ctl = () => require("../src/space/npc/npcService").getControllerByEntityID(hulls()[0].itemID);
  const tick = () => { w.now += 1000; const c = ctl(); if (c && !w.attackerGone) { c.lastAggressedAtMs = w.now - 500; c.lastAggressorID = ATTACKER; }
    w.universe.journeys.tick(w.space, f, w.now); };
  // Lands every hull next to the station it was sent to.
  const land = () => {
    const station = scene.staticEntities.find(x => x.itemID === f.warpPlan?.targetEntityID);
    assert.ok(station, "it warped to a station");
    for (const e of hulls()) {
      e.position = { x: station.position.x + (Number(station.radius) || 0) + 5000, y: station.position.y, z: station.position.z };
      delete e.pendingWarp; delete e.warpState; e.mode = "STOP";
    }
  };
  tick();
  assert.equal(f.missionJourney.physicalStage, "fleeing");
  if (doLand) { land(); for (let i = 0; i < 3 && f.materialized; i++) tick(); }
  return { ...w, f, scene, hullOre, tick, hulls, land, ctl, systemID, setGone: () => { w.attackerGone = true; } };
}

test("holding-stage wing shot at its belt: leaves together, docks, ore kept, the expedition is the same", { skip }, t => {
  const e = shotAtBelt(t);
  const op = structuredClone({ ownerID: e.f.lowsecExpedition.ownerID, status: e.f.lowsecExpedition.status });
  assert.equal(e.f.materialized, false, "all hulls left together (one flight)");
  assert.equal(e.f.missionJourney.status, "arrived");
  assert.equal(e.f.missionJourney.kind, "mining_expedition");
  assert.equal(e.f.lowsecExpedition.ownerID, op.ownerID);
  assert.equal(e.f.lowsecExpedition.status, "mining");
  assert.equal(oreOf(e, e.minerID), e.hullOre, "ore before == after dock + virtual (" + e.hullOre + " units)");
});

test("sheltered while the 3 h limit passes: miner and escort go home together, credited once at the dock", { skip }, t => {
  const e = shotAtBelt(t);
  const op = e.f.lowsecExpedition, home = op.systemIDs[0];
  for (let i = 0; i < 3; i++) e.step();           // minutes pass: the attacker is still in local, it stays docked
  assert.equal(e.f.materialized, false);
  e.scene.sessions.clear();                       // the player goes away: the wing flies home unseen
  assert.equal(e.miner().lowsecExpedition.status, "mining", "the expedition did not end or split while it sheltered");
  assert.equal(e.escort.lowsecExpedition.status, "outbound");
  e.now = op.startedAtMs + 3 * 3600000 + 1;
  e.universe.expeditions.tick(e.now);
  assert.equal(e.miner().lowsecExpedition.status, "returning", "the 3 h limit runs on while it shelters");
  assert.equal(e.escort.lowsecExpedition.status, "returning", "the escort leaves with the miner");
  try { e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 300); } catch (err) {
    const m = e.miner(); console.log("DIAG", JSON.stringify({ phase: m.phase, sys: m.currentSystemID, mat: m.materialized, j: m.missionJourney && { s: m.missionJourney.stage, st: m.missionJourney.status, pend: m.missionJourney.pending, ready: m.missionJourney.readyAtMs, cur: m.missionJourney.cursor, ids: m.missionJourney.systemIDs }, last: m.lastMissionJourney, next: m.nextTransitionAtMs - e.now, reason: m.lastTransitionReason, err: m.lastError, manifest: m.miningManifest })); throw err; }
  assert.equal(e.deposits.length, 1, "credited once");
  assert.ok(e.deposits[0] > 0);
  assert.equal(e.miner().currentSystemID, home);
  assert.equal(e.miner().phase, "docked");
  assert.equal(e.escort.currentSystemID, home, "the escort is home too");
});

test("the attacker leaves local: the shelter ends on the player-left event and the wing keeps its ore", { skip }, t => {
  const e = shotAtBelt(t);
  const livingPilotEvents = require("../src/space/liveEvents/livingPilotEvents");
  e.setGone();
  livingPilotEvents.emit("playerLeftSystem", { session: {} }, e.systemID, e.now);
  assert.ok(e.miner().nextTransitionAtMs <= Date.now(), "woken by the event, not the 60 s fallback");
  for (let i = 0; i < 6; i++) e.step();
  assert.equal(e.miner().lowsecExpedition.status === "mining" || e.miner().lowsecExpedition.status === "returning", true);
  const aboard = e.miner().materialized
    ? e.miner().entityIDs.reduce((n, id) => n + (e.scene.getEntityByID(id)?.nativeCargoItems || []).reduce((m, r) => m + r.quantity, 0), 0) : 0;
  assert.equal(e.miner().materialized, true, "the wing is back on the grid at its belt (a player is still in the system)");
  assert.ok(aboard >= e.hullOre, "the carried ore is aboard again and mining goes on: " + aboard + " >= " + e.hullOre + " (hold " + oreOf(e, e.minerID) + ")");
  assert.equal(oreOf(e, e.minerID), e.hullOre, "the saved hold is the captured 480, not added to the hulls a second time");
});

test("the belt expired while it sheltered: it goes home with its ore, once, and does not loop", { skip }, t => {
  const e = shotAtBelt(t);
  const op = e.f.lowsecExpedition;
  op.site.instanceID ||= 987654;
  t.mock.method(require("../src/services/mining/lowsecAnomalyResources"), "list", () => []);
  e.setGone();
  require("../src/space/liveEvents/livingPilotEvents").emit("playerLeftSystem", { session: {} }, e.systemID, e.now);
  e.scene.sessions.clear();
  e.now = op.startedAtMs + 3 * 3600000 + 1;
  e.universe.expeditions.tick(e.now);
  e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 300);
  assert.equal(e.deposits.length, 1, "credited once, no loop");
  assert.equal(e.miner().phase, "docked");
});

test("a server restart while the wing shelters: the trip resumes from its saved phase and is credited once", { skip }, t => {
  const e = shotAtBelt(t);
  const storage = require(root + "livingUniverseState");
  assert.equal(storage.writeState({ ...e.state, updatedAtMs: e.now }).success, true);
  assert.equal(storage.flushDurably().success, true);
  const loaded = storage.readState();
  e.universe._testing.setRuntimeStateForTest(loaded, e.now);
  e.universe._testing.recoverLoadedState(loaded, e.now);
  e.state = loaded;
  const miner = loaded.flights[e.minerID];
  assert.equal(miner.missionJourney.status, "arrived", "the saved journey is the same journey");
  assert.equal(miner.lowsecExpedition.status, "mining");
  assert.equal(miner.materialized, false);
  e.scene.sessions.clear();
  const op = miner.lowsecExpedition;
  e.now = op.startedAtMs + 3 * 3600000 + 1;
  e.universe.expeditions.tick(e.now);
  for (let i = 0; i < 300 && loaded.flights[e.minerID].lowsecExpedition.status !== "complete"; i++) {
    e.now += 60000;
    for (const id of [e.minerID, e.escortID]) e.run(loaded.flights[id], e.now);
    e.universe.expeditions.tick(e.now);
  }
  assert.equal(loaded.flights[e.minerID].lowsecExpedition.status, "complete");
  assert.equal(e.deposits.length, 1, "credited exactly once");
});
test.after(() => require("../src/gameStore").shutdown("mission-escape-world-test"));

test("the shelter ends: the wing is back at its belt (journey arrived, expedition mining), finishes its work and is credited once with the carried ore", { skip }, t => {
  const e = shotAtBelt(t);
  const mineBefore = e.miner().lowsecExpedition.miningStartedAtMs;
  e.setGone(); e.scene.sessions.clear();
  require("../src/space/liveEvents/livingPilotEvents").emit("playerLeftSystem", { session: {} }, e.systemID, e.now);
  e.step(); e.step();
  const j = e.miner().missionJourney;
  assert.equal(j.status, "arrived", "re-arrived at its belt");
  assert.equal(j.stage, "holding");
  assert.equal(e.miner().currentSystemID, e.systemID);
  assert.equal(e.miner().lowsecExpedition.status, "mining", "the expedition still mines (not restarted, not split)");
  assert.equal(e.miner().lowsecExpedition.miningStartedAtMs, mineBefore);
  e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 400);
  assert.equal(e.deposits.length, 1, "credited once");
  assert.ok(e.deposits[0] > e.hullOre + 500, "the carried 480 units plus the belt's ore are in the credit (" + e.deposits[0] + ")");
  assert.equal(e.miner().phase, "docked");
});

test("a restart while the wing is still fleeing in warp: recover() resets the leg and the trip finishes, credited once", { skip }, t => {
  const e = shotAtBelt(t, { land: false });
  assert.equal(e.f.missionJourney.physicalStage, "fleeing");
  const storage = require(root + "livingUniverseState");
  assert.equal(storage.writeState({ ...e.state, updatedAtMs: e.now }).success, true);
  assert.equal(storage.flushDurably().success, true);
  const loaded = storage.readState();
  e.universe._testing.setRuntimeStateForTest(loaded, e.now);
  e.universe._testing.recoverLoadedState(loaded, e.now);
  e.state = loaded;
  const miner = loaded.flights[e.minerID];
  assert.equal(miner.missionJourney.physicalStage, null, "the fleeing stage is not carried over a restart");
  assert.equal(miner.missionJourney.stage, "waiting");
  assert.equal(miner.missionJourney.status, "arrived");
  e.scene.sessions.clear();
  for (let i = 0; i < 400 && loaded.flights[e.minerID].lowsecExpedition.status !== "complete"; i++) {
    e.now += 60000;
    for (const id of [e.minerID, e.escortID]) e.run(loaded.flights[id], e.now);
    e.universe.expeditions.tick(e.now);
  }
  assert.equal(loaded.flights[e.minerID].lowsecExpedition.status, "complete");
  assert.equal(e.deposits.length, 1);
});
test.after(() => require("../src/gameStore").shutdown("mission-escape-world-test"));

// ── Ore conservation (LU Mining question): is the carried ore counted twice? ────────────────────────────
// The wing carries 480 units the TEST put into its hulls (4 x 120, standing for ore mined before the shot);
// the baseline wing carries none. Same fixture, one run each. Every mining batch the wing's trip applies to the
// asteroids is recorded (the manifest keeps only the last one), so the credit can be compared with what left
// the rocks in total.
const results = {};
// The two runs share one store, so the baseline trip's own mining would change the rock sets the
// shot trip starts from (a different candidate belt and a different site tour), and the rocks
// given would differ for a reason that has nothing to do with the shot. The store's belt rows for
// the systems the baseline trip worked are captured before it starts and put back before the shot
// trip, so both runs see the same rocks.
const gameStore = require("../src/gameStore");
const MINING_TABLE = require("../src/services/mining/miningRuntimeState").MINING_RUNTIME_TABLE;
const readBelts = () => JSON.parse(JSON.stringify(gameStore.read(MINING_TABLE, "/systems").data || {}));
let baseBelts = null, baseSystems = [], touchedSystems = [];
const restoreBelts = () => {
  for (const systemID of baseSystems) {
    const saved = baseBelts[String(systemID)];
    const written = saved === undefined ? gameStore.remove(MINING_TABLE, `/systems/${systemID}`)
      : gameStore.write(MINING_TABLE, `/systems/${systemID}`, saved);
    assert.ok(written.success || written.errorMsg === "ENTRY_NOT_FOUND",
      written.errorMsg || "belt snapshot restore failed");
  }
};
function spyBatches(t) {
  const state = require("../src/services/mining/miningRuntimeState"), original = state.applyPersistedMiningBatch;
  const batches = [];
  t.mock.method(state, "applyPersistedMiningBatch", (...args) => {
    const result = original(...args);
    if (result?.success) {
      batches.push({ transactionID: args[0].transactionID,
        accepted: (result.data?.results || []).reduce((n, r) => n + (Number(r.acceptedQuantity) || 0), 0) });
      touchedSystems.push(Number(args[0].systemID));
    }
    return result;
  });
  return batches;
}
const summary = (w, batches) => {
  const m = w.miner().miningManifest, a = m.virtualMiningAccounting;
  return { deposit: w.deposits[0], batches: batches.length, depletedTotal: batches.reduce((n, b) => n + b.accepted, 0),
    lastBatchWasted: a.wastedUnits, manifestOre: (m.ore || []).reduce((n, r) => n + r.quantity, 0) };
};
test("ore conservation 1/3: baseline, no shot", { skip }, t => {
  baseBelts = readBelts();
  touchedSystems = [];
  const w = wing(t);
  const all = spyBatches(t);
  w.advanceUntil(() => w.miner().lowsecExpedition.status === "complete", 600);
  baseSystems = [...new Set(touchedSystems)];
  results.base = summary(w, all);
  console.log("ACCT base", JSON.stringify(results.base), JSON.stringify(all));
  assert.equal(w.deposits.length, 1);
  assert.ok(results.base.deposit <= results.base.depletedTotal, "the credit never exceeds what left the rocks (" + results.base.deposit + " <= " + results.base.depletedTotal + ")");
});
test("ore conservation 2/3: shot and sheltered, the carried ore is counted once", { skip }, t => {
  assert.ok(baseBelts, "run after 1/3");
  restoreBelts();
  const e = shotAtBelt(t);
  const all = spyBatches(t);
  e.setGone(); e.scene.sessions.clear();
  require("../src/space/liveEvents/livingPilotEvents").emit("playerLeftSystem", { session: {} }, e.systemID, e.now);
  e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 600);
  results.shot = { ...summary(e, all), injected: e.hullOre };
  console.log("ACCT shot", JSON.stringify(results.shot), JSON.stringify(all));
  assert.equal(e.deposits.length, 1);
  assert.ok(results.shot.deposit - results.shot.injected <= results.shot.depletedTotal,
    "credit minus the 480 the test put aboard never exceeds what left the rocks (" + (results.shot.deposit - results.shot.injected) + " <= " + results.shot.depletedTotal + ")");
});
test("ore conservation 3/3: with and without the shot the rocks give the same and the credit differs by exactly the carried ore", { skip }, () => {
  assert.ok(results.base && results.shot, "run after 1/3 and 2/3");
  assert.ok(Math.abs(results.shot.depletedTotal - results.base.depletedTotal) <= 60,
    "rocks gave " + results.shot.depletedTotal + " (shot) vs " + results.base.depletedTotal + " (baseline)");
  assert.ok(Math.abs((results.shot.deposit - results.shot.injected) - results.base.deposit) <= 60,
    "credit minus carried " + (results.shot.deposit - results.shot.injected) + " vs baseline " + results.base.deposit + " (within one cycle)");
});
test.after(() => require("../src/gameStore").shutdown("mission-escape-world-test"));

// Owner decision (30 Oct 2026): no ore while hiding. A wing that fled, sheltered and flies back
// earns nothing until it mines at its belt again; the mining window moves forward by that time.
const pilotEvents = () => require("../src/space/liveEvents/livingPilotEvents");
const holdingAtBelt = e => e.miner().missionJourney?.stage === "holding" && e.miner().missionJourney?.status === "arrived" &&
  e.miner().currentSystemID === e.systemID;
// Shelters `minutes`, releases it, then lets it re-fly `seenSteps` minutes with a player watching (on the grid,
// aligning) and the rest unseen (virtual) until it is back at its belt.
function shelterThenRelease(e, minutes, { seenSteps = 0 } = {}) {
  const start = Date.now(), op = () => e.miner().lowsecExpedition, before = op().miningStartedAtMs;
  const checkpoint = e.miner().miningManifest?.virtualCheckpointAtMs;
  for (let i = 0; i < minutes; i++) {
    e.step();
    assert.equal(oreOf(e, e.minerID), e.hullOre, "no ore while it hides");
    assert.equal(op().miningStartedAtMs, before, "no window move / row write while paused");
  }
  e.setGone();
  if (!seenSteps) e.scene.sessions.clear();
  pilotEvents().emit("playerLeftSystem", { session: {} }, e.systemID, e.now);
  for (let i = 0; i < seenSteps; i++) {
    e.step();
    assert.equal(oreOf(e, e.minerID), e.hullOre, "no ore while it re-flies");
    assert.equal(op().miningStartedAtMs, before, "still paused while it re-flies");
  }
  if (seenSteps) e.scene.sessions.clear();
  for (let i = 0; i < 20 && !(holdingAtBelt(e) && op().miningStartedAtMs !== before); i++) {
    e.step();
    assert.equal(oreOf(e, e.minerID), e.hullOre, "no ore on the way back");
  }
  return { start, before, checkpoint, op };
}

test("no ore while hiding: shelter 10 min + re-fly 5 min, the window moves forward by 15 min, credited once", { skip }, t => {
  const e = shotAtBelt(t);
  const r = shelterThenRelease(e, 10, { seenSteps: 5 });
  const shifted = r.op().miningStartedAtMs - r.before;
  assert.ok(shifted >= 15 * 60000 && shifted <= Date.now() - r.start + 5000, "window +" + shifted + " ms covers shelter and re-fly");
  assert.ok(r.op().miningStartedAtMs <= Date.now());
  e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 600);
  assert.equal(e.deposits.length, 1, "credited once");
});

test("no ore while hiding, flying back unseen (virtual holding flight) shifts the window and the virtual checkpoint", { skip }, t => {
  const e = shotAtBelt(t);
  const r = shelterThenRelease(e, 10);
  assert.equal(e.miner().materialized, false);
  assert.equal(e.miner().missionJourney.stage, "holding");
  const shifted = r.op().miningStartedAtMs - r.before;
  assert.ok(shifted >= 10 * 60000 && shifted <= Date.now() - r.start + 5000, "window +" + shifted);
  const cp = e.miner().miningManifest.virtualCheckpointAtMs;
  assert.ok(cp >= r.checkpoint + 10 * 60000 && cp <= Date.now(), "virtual checkpoint moved with it");
  e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 600);
  assert.equal(e.deposits.length, 1, "credited once");
});

test("no ore while hiding: the 3 h limit passes while sheltered, home, credited once with the ore mined before the shelter only", { skip }, t => {
  const e = shotAtBelt(t);
  for (let i = 0; i < 3; i++) e.step();
  e.scene.sessions.clear();
  e.now = e.miner().lowsecExpedition.startedAtMs + 3 * 3600000 + 1;
  e.universe.expeditions.tick(e.now);
  assert.equal(e.miner().lowsecExpedition.status, "returning", "the limit still runs on wall time");
  e.advanceUntil(() => e.miner().lowsecExpedition.status === "complete", 300);
  assert.equal(e.deposits.length, 1, "credited once");
  assert.equal(e.deposits[0], e.hullOre, "only the ore carried before the shelter");
});
test.after(() => require("../src/gameStore").shutdown("mission-escape-world-test"));

test("a shot expedition wing at its belt is flown by its escape: leased hulls, no behaviour-loop STOP after the wake (live E7 shape)", { skip }, t => {
  const e = shotAtBelt(t, { land: false });
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = e.f.entityIDs.slice();
  // What the shot's wake does to every hull (livingCombatTransition.promote): the behaviour loop now thinks for them.
  for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.runtimeKind = "nativeCombat"; }
  const stops = [];
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(e.scene);
  const realStop = port.stop;
  t.mock.method(port, "stop", (entity, ...rest) => { if (ids.includes(entity?.itemID)) stops.push(e.now); return realStop.call(port, entity, ...rest); });
  for (let i = 0; i < 5 && e.f.materialized; i++) {
    e.tick();
    const live = ids.filter(id => e.scene.getEntityByID(id));
    for (const id of live) {
      assert.ok(Number(e.scene.getEntityByID(id).flightEscapeUntilMs) > 0, `hull ${id} leased while the episode runs`);
      const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0;
    }
    behavior.tickControllersByEntityID(e.scene, live, e.now);
  }
  assert.deepEqual(stops, [], "no behaviour-loop stop on the fleeing expedition hulls");
});

// ---- LOCAL sign on materialize (SPEC-local-sign-on-materialize-20261103, live b19 POD1 run 1) ----------------------
// A hostile pilot is in local BEFORE the mining-trip wing materializes in place (missionHulls.restoreGroup ->
// adoptSpawnedFlight). The wing that appears must hear the LOCAL sign within 5 s, as one already in space does.
const LOCAL_HOSTILE = 920000777, LOCAL_SHIP = 990000777;
function localSignWing(t, { hostile = true, lowsec = true } = {}) {
  pilotEvents().resetForTests();                  // only this universe's warnings hear the player events
  // Low/null: a Pyroxeres site out of the Caldari space (the default Zeolites site of wing() is highsec 0.6).
  const pilotLines = [], w = wing(t, { pilotLines, ...(lowsec ? { oreName: "Pyroxeres", lowsec } : {}) });
  afterCase(t, () => w.universe.pilots.warnings.shutdown());
  t.mock.method(Date, "now", () => w.now);
  const logger = require("../src/utils/logger"), realInfo = logger.info, flee = [];
  t.mock.method(logger, "info", (line, ...rest) => {
    if (String(line).startsWith("[LivingFlee]")) flee.push(String(line));
    return realInfo.call(logger, line, ...rest);
  });
  // The standing makes him hostile (shoot-on-sight floor), as the -10 tester of run 1; no shot is fired.
  const standings = require("../src/services/character/standingRuntime");
  t.mock.method(standings, "getCharacterEffectiveStanding", characterID =>
    ({ standing: hostile && Number(characterID) === LOCAL_HOSTILE ? -10 : 0 }));
  const hostility = require("../src/services/character/factionHostilityRuntime");
  hostility._reset();
  afterCase(t, () => hostility._reset());
  w.advanceUntil(() => w.miner().lowsecExpedition.status === "mining");
  const f = w.miner(), systemID = f.currentSystemID, scene = w.space.ensureScene(systemID);
  assert.equal(Number(w.world.getSolarSystemByID(systemID).security) < 0.45, lowsec, "the belt system's band");
  assert.equal(f.materialized, false, "the wing is virtual before the hostile comes in");
  assert.ok(f.spawnGroupID, "a real spawn group (a fixture without one falls back to transit)");
  overrideScene(t, scene, "broadcastAddBalls", () => {});
  afterCase(t, () => { scene.sessions.clear(); w.universe.machines.cleanupPhysicalFlight(f); });
  // His ship sits at a gate of the system (the escape reads it by srcID; a missing ship would end the episode).
  const gate = scene.staticEntities.find(s => s.kind === "stargate");
  assert.ok(gate);
  const ship = { itemID: LOCAL_SHIP, kind: "ship", typeID: 12015, session: { characterID: LOCAL_HOSTILE },
    position: { ...gate.position }, radius: 50 };
  const realGet = scene.getEntityByID.bind(scene);
  t.mock.method(scene, "getEntityByID", id => (id === LOCAL_SHIP && scene.sessions.has(LOCAL_HOSTILE) ? ship : realGet(id)));
  const arrivals = [];
  const onArrived = event => { if (event?.flight === f) arrivals.push(event.reason); };
  afterCase(t, w.universe.pilots.events.on("livingFlightArrived", onArrived));
  const enter = () => {
    scene.sessions.set(LOCAL_HOSTILE, { characterID: LOCAL_HOSTILE });
    pilotEvents().emitPlayerEvent("playerEnteredSystem", ship, systemID, null, w.now);
  };
  const leave = () => {
    pilotEvents().emitPlayerEvent("playerLeftSystem", ship, systemID, w.now);
    scene.sessions.delete(LOCAL_HOSTILE);
  };
  // Steps one minute at a time until the wing is on the grid, IN PLACE (holding at its belt, no arrival event).
  const materialize = () => {
    const site = f.lowsecExpedition.site;
    for (let i = 0; i < 5 && !f.materialized; i++) w.step();
    assert.equal(f.materialized, true, "the wing materialized");
    assert.equal(f.currentSystemID, site.systemID);
    assert.equal(f.missionJourney?.stage, "holding", "at its belt, a mission_holding wing");
    assert.equal(f.phase, "mission_holding");
    assert.deepEqual(arrivals, [], "in place: no gate/belt arrival event");
    return w.now;
  };
  const tick = () => { w.now += 1000; w.universe.journeys.tick(w.space, f, w.now); };
  const localLines = () => pilotLines.filter(line => line.flightID === f.flightID && line.to === "alerted" && line.reason === "local");
  return Object.assign(w, { f, systemID, scene, ship, enter, leave, materialize, tick, pilotLines, localLines, flee });
}

test("local sign W1: a hostile in local before a mining-trip wing materializes -> the wing is warned within 5 s and flees", { skip }, t => {
  const e = localSignWing(t);
  e.enter();
  assert.equal(e.localLines().length, 0, "nothing in space yet to warn");
  const at = e.materialize();
  for (let i = 0; i < 5 && e.localLines().length === 0; i++) e.tick();
  assert.equal(e.localLines().length, 1, "alerted reason=local on the wing");
  assert.equal(e.localLines()[0].extra?.src, LOCAL_HOSTILE);
  assert.ok(e.now - at <= 5000, "within 5 s of the materialize");
  for (let i = 0; i < 10 && !e.flee.some(line => line.includes(`flight=${e.f.flightID} `) && /reason=mission-fleeing-to-/.test(line)); i++) e.tick();
  assert.ok(e.flee.some(line => line.includes(`flight=${e.f.flightID} `) && /reason=mission-fleeing-to-/.test(line)),
    "a mission-escape decision: " + JSON.stringify(e.flee));
  assert.equal(e.f.missionJourney.physicalStage, "fleeing", "it does not mine on");
  assert.equal(e.localLines().length, 1, "one warning");
});

test("local sign C1: the player in local is neutral -> no warning when the wing materializes", { skip }, t => {
  const e = localSignWing(t, { hostile: false });
  e.enter();
  e.materialize();
  for (let i = 0; i < 10; i++) e.tick();
  assert.equal(e.localLines().length, 0);
  assert.notEqual(e.f.missionJourney.physicalStage, "fleeing");
});

test("local sign C2: highsec with the hostile in local -> no LOCAL warning (lawful space)", { skip }, t => {
  const e = localSignWing(t, { lowsec: false });
  e.enter();
  e.materialize();
  for (let i = 0; i < 10; i++) e.tick();
  assert.equal(e.localLines().length, 0);
});

test("local sign C3: the hostile left the system before the wing materializes -> no warning", { skip }, t => {
  const e = localSignWing(t);
  e.enter();
  e.leave();
  assert.equal(e.universe.pilots.warnings.hostilesInLocal(e.systemID), null, "his local fact is gone");
  e.scene.sessions.set(920000999, { characterID: 920000999 });     // a neutral observer keeps the wing in space
  e.materialize();
  for (let i = 0; i < 10; i++) e.tick();
  assert.equal(e.localLines().length, 0);
});
