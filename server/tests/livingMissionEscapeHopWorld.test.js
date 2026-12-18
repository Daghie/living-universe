"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// LU Mining I2.7 (a): a jump back is neither a completed nor a cut-short hop. A wing on its second
// belt hop jumps into a transit system a player is in, is shot beside the arrival gate, jumps BACK,
// later flies the hop again, and the hop's ore is credited once at home. Fixture: miningHopSecondBeltWorld.
const root = "../src/space/npc/ambientTraffic/";

function hopWing(t) {
  const adapter = require(root + "livingLowsecExpeditionRuntime"), original = adapter.createExpeditionRuntime;
  const recovery = require(root + "livingCapsuleerRecovery"), originalRecovery = recovery.createLivingCapsuleerRecovery;
  let ports, recoveryPorts; const deposits = [];
  t.mock.method(adapter, "createExpeditionRuntime", d => { ports = d; return original(d); });
  t.mock.method(recovery, "createLivingCapsuleerRecovery", d => { recoveryPorts = d; return originalRecovery(d); });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    config: { miningMissionsEnabled: true },
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
      // As the economy: a record that is not closed cannot be deposited.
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
  const oreTypeID = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Brimful Zeolites");
  const trips = require(root + "livingLowsecExpeditions"), permission = require(root + "livingLowsecExpeditionPermission");
  const custody = require(root + "livingFlightAssignments");
  const miner = Object.values(state.flights).find(f => f.family === "miner" && f.homeFactionID === 500003 && f.tier === "specialist");
  assert.ok(miner); assert.equal(ports.supplied(miner), true);
  const bases = require(root + "livingTerritories").forState(state);
  for (const f of Object.values(state.flights)) {
    if (f.family === "miner" && f !== miner) f.missionID = "fixture-other-work";
    // The played failure was beyond the guard's ordinary patrol area. A
    // one-jump escort can otherwise pass the fallback territory check even
    // with broken expedition authority, hiding the final-transit refusal.
    if (trips.isEscortFlight(f) && (f.currentSystemID === miner.currentSystemID ||
        bases.baseFor(f)?.operatingSystemIDs?.includes(miner.currentSystemID))) f.missionID = "fixture-other-work";
  }
  const origin = miner.currentSystemID;
  const candidate = universe.expeditions.listSites(oreTypeID, miner.homeCorporationID).find(row =>
    permission.plan(world, miner.homeFactionID, origin, row.systemID, 32, oreTypeID)?.length > 1);
  assert.ok(candidate, "native finite Gneiss discovery includes a tier-4 miner");
  // Independent breadth-first distance oracle; production copies only the chosen path.
  const authority = require(root + "livingLowsecCorridors").forWorld(world);
  const rights = require(root + "livingEmpireTerritory").forWorld(world);
  const legal = id => !authority.excludes(id) && (authority.classify(id) === "highsec"
    ? rights.permits(miner.homeFactionID, id) : authority.classify(id) === "lowsec");
  const distance = new Map([[origin, 0]]), queue = [origin];
  for (let i = 0; i < queue.length; i++) for (const next of authority.graph.get(queue[i]) || []) {
    if (!distance.has(next) && legal(next)) { distance.set(next, distance.get(queue[i]) + 1); queue.push(next); }
  }
  const escorts = Object.values(state.flights).filter(f => trips.isEscortFlight(f) &&
    f.homeFactionID === miner.homeFactionID && f.phase === "docked" && !f.securityAssignment &&
    custody.unreserved(f) && ports.supplied(f) && distance.has(f.currentSystemID));
  assert.ok(escorts.length); const nearest = Math.min(...escorts.map(f => distance.get(f.currentSystemID)));
  assert.ok(nearest > 0);
  let result;
  for (let pass = 0; pass < 100; pass++) {
    result = universe.expeditions.claim({ missionID: "native-empire-request", corporationID: miner.homeCorporationID,
      systemID: candidate.systemID, typeID: oreTypeID, requestedUnits: 100, nowMs: now + pass });
    if (result.success || result.errorMsg !== "ESCORT_ROUTE_SEARCH_PENDING") break;
  }
  assert.equal(result.success, true, result.errorMsg); assert.equal(result.data.flightID, miner.flightID);
  const minerID = miner.flightID, escortID = miner.lowsecExpedition.escortFlightID;
  let escort = state.flights[escortID];
  assert.equal(escort.lowsecExpedition.rendezvousSystemIDs.length - 1, nearest);
  const escortHome = structuredClone(escort.missionJourney.home), minerHome = miner.operationalBaseStationID;
  for (const id of escort.missionJourney.systemIDs) assert.equal(legal(id), true);
  const outbound = miner.lowsecExpedition.systemIDs;
  const gate = world.getStargatesForSystem(origin).find(g => Number(g.destinationSolarSystemID) === outbound[1]);
  assert.equal(miner.lowsecExpedition.meeting.anchorID, Number(gate.itemID));
  recoveryPorts.casualty(escort, { lossID: "meeting-loss-notification" }, now + 1);
  assert.equal(miner.capsuleerGroupRecovery, undefined,
    "an escort casualty notification before meeting cannot send the waiting VIP into combat fallback");
  assert.equal(escort.capsuleerGroupRecovery, undefined, "this notification has no missing native escort crew");
  universe.machines.tickVirtual(space, universe.plan.getRouteDefinition(miner.routeID), miner, now + 1000);
  assert.equal(miner.phase, "docked"); assert.equal(Boolean(miner.missionJourney), false);
  assert.equal(custody.unreserved(miner), false);
  const storage = require(root + "livingUniverseState");
  assert.equal(storage.writeState({ ...state, updatedAtMs: now + 1000 }).success, true);
  assert.equal(storage.flushDurably().success, true);
  state = storage.readState(); universe._testing.setRuntimeStateForTest(state, now + 1000);
  universe._testing.recoverLoadedState(state, now + 1000);
  escort = state.flights[escortID];
  assert.deepEqual(escort.missionJourney.home, escortHome);
  assert.equal(state.flights[minerID].lowsecExpedition.escortFlightID, escortID);
  assert.equal(state.flights[minerID].phase, "docked");
  function advanceUntil(predicate) {
    for (let i = 0; !predicate() && i < 1000; i++) {
      now += 60000;
      for (const id of [minerID, escortID]) {
        const f = state.flights[id];
        for (let step = 0; f.missionJourney && f.nextTransitionAtMs <= now && step < 64; step++)
          assert.equal(require(root + "livingTerritorialPopulation").runFlight(state, f,
            universe.plan.getRouteDefinition(f.routeID), world, f.nextTransitionAtMs,
            () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false), true,
            `${f.flightID} must pass the scheduled territory gate: ${f.lastTransitionReason}`);
      }
      if (escort.currentSystemID !== origin && state.flights[minerID].lowsecExpedition.status === "rendezvous")
        assert.equal(state.flights[minerID].phase, "docked");
      universe.expeditions.tick(now);
    }
    assert.ok(predicate(), JSON.stringify(state.flights[minerID].lowsecExpedition));
  }
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "outbound");
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "mining");
  const op = state.flights[minerID].lowsecExpedition, first = op.site, home = op.systemIDs[0];
  const pathBetween = (from, to) => {
    const parents = new Map([[from, null]]), line = [from];
    for (let i = 0; i < line.length && !parents.has(to); i++) for (const id of authority.graph.get(line[i]) || [])
      if (!parents.has(id) && legal(id)) { parents.set(id, line[i]); line.push(id); }
    if (!parents.has(to)) return null;
    const result = []; for (let id = to; id != null; id = parents.get(id)) result.push(id);
    return result.reverse();
  };
  const belt = systemID => world.getAsteroidBeltsForSystem(systemID)[0]?.itemID;
  const miningActor = state.actors[state.flights[minerID].actorIDs.find(id => state.actors[id].role === "miner")];
  // Write a hop as prepare(moving) does for both halves of the wing, then ask both journeys to divert.
  function hop(next, legs, units, sequence, divert = true) {
    miningActor.miningHold = { ore: [{ typeID: oreTypeID, quantity: units, volume: 5 }], volumeM3: units * 5 };
    state.flights[minerID].miningManifest = { cycleID: "hop-probe", ore: [{ typeID: oreTypeID, quantity: units, volume: 5 }],
      completedAtMs: 0, siteSequence: sequence, siteTravelPending: true, startedAtMs: now, depositedAtMs: 0, depositStatus: null };
    for (const flight of [state.flights[minerID], escort]) {
      const row = flight.lowsecExpedition;
      row.status = "outbound"; row.site = { ...next }; row.miningSiteRoutes = structuredClone(legs);
      row.systemIDs = [...legs.homeSystemIDs];
    }
    for (const id of divert ? [minerID, escortID] : []) {
      const diverted = ports.journeys.divert(id, op.ownerID, { systemID: next.systemID, anchorID: next.anchorID }, now, false);
      assert.equal(diverted.success, true, `${id} must be allowed to hop belts: ${diverted.errorMsg}`);
    }
  }
  // Played bundle 13: the first hop works; the second leaves the wing on the first hop's road, which
  // none of the second hop's saved legs cover. Pick belts that reproduce that geometry.
  const candidates = [...distance.keys()].filter(id => id !== first.systemID && id !== home && legal(id) && belt(id));
  let plan;
  for (const second of candidates) {
    const hopPath = pathBetween(first.systemID, second), homePath = pathBetween(home, second);
    if (!hopPath || !homePath || homePath.includes(first.systemID) || hopPath.length < 3) continue;
    const third = candidates.map(systemID => ({ systemID, hopPath: pathBetween(second, systemID),
      homePath: pathBetween(home, systemID) }))
      .filter(row => row.systemID !== second && row.hopPath && row.homePath &&
        ![...row.hopPath, ...row.homePath, ...homePath, ...(op.rendezvousSystemIDs || []),
          ...(escort.lowsecExpedition.rendezvousSystemIDs || []), ...(escort.lowsecExpedition.escortHomeSystemIDs || [])]
          .includes(first.systemID))
      .sort((a, b) => a.hopPath.length - b.hopPath.length || a.systemID - b.systemID)[0];
    if (third) { plan = { second: { systemID: second, hopPath, homePath }, third }; break; }
  }
  assert.ok(plan, "two further belt systems reproduce the second-hop geometry");
  const second = { systemID: plan.second.systemID, dutyAnchorID: belt(plan.second.systemID), anchorID: belt(plan.second.systemID) };
  hop(second, { systemIDs: plan.second.hopPath, homeSystemIDs: plan.second.homePath, previousHomeSystemIDs: [...op.systemIDs] }, 333, 1);
  const transit = plan.second.hopPath[1];
  return { universe, ports, world, space, deposits, minerID, escortID, get escort() { return state.flights[escortID]; },
    get state() { return state; }, get now() { return now; }, set now(v) { now = v; },
    transit, second, advanceUntil, miningActor, oreTypeID, home, first };
}

const ATTACKER = 9001;
test("a jump back on the second hop is not a completed or cut-short hop: the hop's ore is credited once at home", { skip }, t => {
  const w = hopWing(t);
  const minerID = w.minerID, miner = () => w.state.flights[minerID];
  const manifestBefore = JSON.stringify(miner().miningManifest);
  assert.equal(miner().miningManifest.completedAtMs, 0, "the hop record is open");
  // A player sits in the first transit system of the hop road: the wing jumps in there under a cloak.
  const scene = w.space.ensureScene(w.transit);
  scene.sessions.set(920000999, { characterID: 920000999 });
  scene.broadcastAddBalls = () => {};
  t.after(() => scene.sessions.clear());
  // Walks the wing's own schedule and stops the moment it has jumped in (the cloak window is seconds).
  const hasArrival = () => miner().currentSystemID === w.transit && miner().materialized &&
    Boolean(w.universe.presence.policy.getGateArrival(minerID));
  for (let i = 0; i < 1000 && !hasArrival(); i++) {
    w.now += 60000;
    for (const id of [minerID, w.escortID]) {
      const f = w.state.flights[id];
      for (let k = 0; f.missionJourney && f.nextTransitionAtMs <= w.now && k < 64 && !hasArrival(); k++)
        require(root + "livingTerritorialPopulation").runFlight(w.state, f, w.universe.plan.getRouteDefinition(f.routeID), w.world,
          f.nextTransitionAtMs, () => w.universe.journeys.tick(w.space, f, f.nextTransitionAtMs), () => false);
    }
    if (hasArrival()) break;
    w.universe.expeditions.tick(w.now);
  }
  const arrival = w.universe.presence.policy.getGateArrival(minerID);
  assert.ok(arrival && arrival.gateID, "the jump-in recorded its arrival gate");
  const cursorAtArrival = miner().missionJourney.cursor;
  assert.ok(cursorAtArrival >= 1);
  const hulls = () => miner().entityIDs.map(id => scene.getEntityByID(id));
  const attacker = { itemID: ATTACKER, kind: "ship", position: { ...hulls()[0].position }, radius: 50 };
  const realGet = scene.getEntityByID.bind(scene);
  scene.getEntityByID = id => id === ATTACKER ? attacker : realGet(id);
  const ctl = require("../src/space/npc/npcService").getControllerByEntityID(hulls()[0].itemID);
  let now = Math.max(w.now, miner().missionJourney.readyAtMs || 0) - 2500;
  const tick = () => { now += 1000; ctl.lastAggressedAtMs = now - 500; ctl.lastAggressorID = ATTACKER;
    w.universe.journeys.tick(w.space, miner(), now); };
  tick();
  const gate = scene.getEntityByID(arrival.gateID);
  assert.ok(gate, "the arrival gate is on the grid");
  for (const e of hulls()) { e.position = { x: gate.position.x + (Number(gate.radius) || 0) + 1000, y: gate.position.y, z: gate.position.z }; }
  tick(); tick();
  assert.equal(miner().missionJourney.cursor, cursorAtArrival - 1, "it jumped back one step on the same saved path");
  assert.equal(miner().materialized, false);
  assert.equal(miner().missionJourney.status, "outbound");
  assert.equal(JSON.stringify(miner().miningManifest), manifestBefore, "the hop record is untouched: not completed, not cut short");
  // The player goes; the wing waits out the 10-minute avoidance, flies the hop again, mines and goes home.
  scene.sessions.clear();
  w.now = now;
  w.advanceUntil(() => miner().lowsecExpedition.status === "mining");
  assert.equal(miner().currentSystemID, w.second.systemID, "the hop was re-flown to the second belt");
  w.advanceUntil(() => miner().lowsecExpedition.status === "complete");
  assert.equal(w.deposits.length, 1, "the hop's ore is credited once");
  assert.ok(w.deposits[0] >= 333, "the 333 units carried across the hop are in the credit");
  assert.equal(miner().phase, "docked");
});
test.after(() => require("../src/gameStore").shutdown("mission-escape-hop-test"));
