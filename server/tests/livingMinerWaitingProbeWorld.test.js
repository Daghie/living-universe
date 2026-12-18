"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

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
  let now = 1800000000000, state = universe.plan.buildPopulationPlan(5000, now);
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger(); stock.factionAccess.configure(state);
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

// #364 observation guard (does not reproduce the reported defect): miner journey in stage 'waiting', materialised in place, awake controller. Log MODE + command owners 20 s.
test("waiting-stage miner in place with awake controller remains mode-stable", { skip }, t => {
  const w = wing(t);
  t.mock.method(Date, "now", () => w.now);
  w.advanceUntil(() => w.miner().lowsecExpedition.status === "mining");
  const f = w.miner(), scene = w.space.ensureScene(f.currentSystemID);
  scene.sessions.set(920000999, { characterID: 920000999 });
  scene.broadcastAddBalls = () => {};
  t.after(() => { scene.sessions.clear(); w.universe.machines.cleanupPhysicalFlight(f); });
  w.step(); w.step();
  assert.equal(f.materialized, true);
  const npc = require("../src/space/npc/npcService"), loop = require("../src/space/npc/npcBehaviorLoop");
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(scene);
  const ids = f.entityIDs.slice(), j = f.missionJourney, out = [];
  const L = s => out.push(s);
  for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) { c.runtimeKind = "nativeCombat"; c.lastAggressedAtMs = w.now - 90_000; c.lastAggressorID = 9001; } }
  // what the escape resume leaves behind: journey waiting, ready now
  j.stage = "waiting"; j.readyAtMs = w.now; f.phase = "mission_waiting"; j.physicalStage = null;
  const own = () => new Error().stack.split("\n").slice(2, 8).map(l => (l.match(/at (\S+)/) || [])[1]).filter(Boolean).join("<");
  for (const m of ["stop", "gotoPoint", "gotoDirection", "followBall", "orbit"]) {
    const real = port[m];
    t.mock.method(port, m, (en, ...rest) => { if (ids.includes(en?.itemID)) L(`CMD t=${w.now} ship=${en.itemID} ${m} owner=${own()}`); return real.call(port, en, ...rest); });
  }
  const last = {}; let flips = 0;
  const prof = ids.map(id => { const c = npc.getControllerByEntityID(id); return { id, leash: c?.behaviorProfile?.leashRangeMeters, ret: c?.behaviorProfile?.returnToHomeWhenIdle, ovr: c?.behaviorOverrides && JSON.stringify(c.behaviorOverrides).slice(0, 160) }; });
  L("PROFILES " + JSON.stringify(prof));
  const snapshot = () => ids.map(id => {
    const c = npc.getControllerByEntityID(id), e = scene.getEntityByID(id);
    return { id, kind: c?.runtimeKind, think: c?.lastBehaviorTickAtMs, next: c?.nextThinkAtMs,
      sceneNow: scene.getCurrentSimTimeMs(), travelUntil: e?.flightTravelUntilMs,
      escapeUntil: e?.flightEscapeUntilMs, owns: require("../src/space/npc/npcEngagementPolicy").flightOwnsMovement(e, scene.getCurrentSimTimeMs(), scene),
      manualOrder: c?.manualOrder, target: c?.targetID, lockTargets: e?.targets,
      lastAggressor: c?.lastAggressorID, autoAggro: c?.behaviorOverrides?.autoAggro };
  });
  L("INITIAL " + JSON.stringify(snapshot()));
  for (let sec = 0; sec < 24; sec++) {
    for (let q = 0; q < 4; q++) {
      w.now += 250; scene.tick(w.now);
      const live = ids.filter(id => scene.getEntityByID(id));
      for (const id of live) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
      loop.tickControllersByEntityID(scene, live, w.now);
      for (const id of live) { const m = scene.getEntityByID(id).mode; if (last[id] !== m) { if (last[id]) flips++; L(`MODE t=${w.now} ship=${id} ${last[id]}->${m}`); last[id] = m; } }
    }
    if (f.nextTransitionAtMs <= w.now) w.universe.journeys.tick(w.space, f, w.now);
    if (sec % 4 === 0) L(`JOURNEY t=${w.now} stage=${j.stage} phys=${j.physicalStage} phase=${f.phase} landed=${ids.every(id => String(scene.getEntityByID(id)?.mode).toUpperCase() !== "WARP")}`);
  }
  L("FINAL " + JSON.stringify(snapshot()));
  L("FLIPS " + flips);
  assert.equal(flips, 0, out.join("\n"));
  for (const id of ids) assert.equal(npc.getControllerByEntityID(id).lastBehaviorTickAtMs, w.now);
});
test.after(() => require("../src/gameStore").shutdown("d2-waiting-probe"));
