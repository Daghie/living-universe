"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { createFixtureSaveRetry } = require("./helpers/retryBusyFixtureSave");

// The case's own setup saves (5,000 pilots) can outlast the 5 s sync fence on a busy disk. Only the setup is
// replayed, and only for a save flagged busy/timedOut; everything after it runs once.
const retrySetup = (t, setup) => createFixtureSaveRetry(t, {
  resetFixture: () => require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger().clear(),
  resetTables: ["livingCorporationStock"],
})(setup);

// Each case queues its corporation-stock rows for the persistence worker; the next case's first sync fence has a fixed
// 5 s contract, so on a loaded host the worker can still be busy and the case fails FLUSH_ERROR (#704/#633). Let the
// worker finish off the game thread before the next case starts; the fence contract itself is not touched.
test.afterEach(async () => {
  if (skip) return;
  await require("../src/gameStore").waitForDirtyTableFlushes();
});

// Played bundle 13 (#330): after a second belt hop every small rare-ore wing sat in a transit
// system, held each minute by the territory gate, until its trip limit, with the ore never credited.
async function secondHop(t, mode) {
  const root = "../src/space/npc/ambientTraffic/";
  const adapter = require(root + "livingLowsecExpeditionRuntime"), original = adapter.createExpeditionRuntime;
  const recovery = require(root + "livingCapsuleerRecovery"), originalRecovery = recovery.createLivingCapsuleerRecovery;
  let ports, recoveryPorts; const deposits = [];
  t.mock.method(adapter, "createExpeditionRuntime", d => { ports = d; return original(d); });
  t.mock.method(recovery, "createLivingCapsuleerRecovery", d => { recoveryPorts = d; return originalRecovery(d); });
  let { universe, now, state, world, space, oreTypeID, permission, miner, origin, authority, legal, distance, minerID, escortID, escort } = await retrySetup(t, () => {
    const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
      config: { miningMissionsEnabled: true },
      livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [],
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
    const flushed = storage.flushDurably();
    // A save that only timed out is thrown as its code, so the setup is replayed; any other failure fails here.
    if (!flushed.success && (flushed.busy === true || flushed.timedOut === true)) throw new Error(flushed.errorMsg);
    assert.equal(flushed.success, true);
    state = storage.readState(); universe._testing.setRuntimeStateForTest(state, now + 1000);
    universe._testing.recoverLoadedState(state, now + 1000);
    escort = state.flights[escortID];
    assert.deepEqual(escort.missionJourney.home, escortHome);
    assert.equal(state.flights[minerID].lowsecExpedition.escortFlightID, escortID);
    assert.equal(state.flights[minerID].phase, "docked");
    return { universe, now, state, world, space, oreTypeID, permission, miner, origin, authority, legal, distance, minerID, escortID, escort };
  });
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
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "mining");
  assert.equal(state.flights[minerID].currentSystemID, second.systemID);
  assert.equal(escort.currentSystemID, second.systemID);
  const road = [...state.flights[minerID].missionJourney.systemIDs];
  const third = { systemID: plan.third.systemID, dutyAnchorID: belt(plan.third.systemID), anchorID: belt(plan.third.systemID) };
  hop(third, { systemIDs: plan.third.hopPath, homeSystemIDs: plan.third.homePath,
    previousHomeSystemIDs: [...plan.second.homePath] }, 733, 2, mode !== "never");
  // The precondition the played wings were in: the road the wing stands on is no longer one of its saved legs.
  assert.equal(permission.permits(state.flights[minerID], road, world), false);
  const docked = () => {
    assert.equal(state.flights[minerID].currentSystemID, home);
    assert.equal(state.flights[minerID].phase, "docked", "the order is credited at the home dock");
    assert.equal(escort.currentSystemID, home, "the escort comes home with the miner");
  };
  if (mode === "illegal") {
    // The next belt is on no saved leg any more: that hop road is not legal, so the parked wing stays where it is.
    for (const flight of [state.flights[minerID], escort]) {
      Object.assign(flight.lowsecExpedition, { systemIDs: [...plan.second.homePath], miningSiteRoutes: {
        systemIDs: [second.systemID], homeSystemIDs: [...plan.second.homePath], previousHomeSystemIDs: [...plan.second.homePath] } });
      assert.equal(permission.route(flight, second.systemID, third.systemID), null);
      assert.ok(flight.missionJourney.pending, "the refused hop is still pending");
    }
    // Ten minutes of scheduled entries, whatever the gate answers: neither half moves toward that belt.
    for (let minute = 0; minute < 10; minute++) {
      now += 60000;
      for (const id of [minerID, escortID]) {
        const f = state.flights[id];
        for (let step = 0; f.missionJourney && f.nextTransitionAtMs <= now && step < 64; step++)
          require(root + "livingTerritorialPopulation").runFlight(state, f, universe.plan.getRouteDefinition(f.routeID), world,
            f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
      }
    }
    for (const flight of [state.flights[minerID], escort]) {
      assert.equal(flight.currentSystemID, second.systemID, `${flight.flightID} does not take an illegal hop road`);
      assert.equal(flight.missionJourney.destination.systemID, second.systemID);
    }
  }
  if (mode !== "forward") {
    // The hop cannot go on: at the trip limit the wing still leaves that road, goes home and is credited.
    now = op.startedAtMs + 3 * 3600000 + 1;
    universe.expeditions.tick(now);
    advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "complete");
    assert.deepEqual(deposits, [733], "the ore aboard is deposited once at home");
    assert.equal(state.flights[minerID].lowsecExpedition.deliveredUnits, 733);
    docked();
    return;
  }
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "mining");
  assert.equal(state.flights[minerID].currentSystemID, third.systemID, "the wing reaches the next belt");
  assert.equal(escort.currentSystemID, third.systemID, "the escort stays with the miner");
  assert.equal(escort.lowsecExpedition.status, "outbound");
  // The wing mines out its stay at the new belt, goes home, docks and is credited once.
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status !== "mining");
  assert.equal(escort.currentSystemID, state.flights[minerID].currentSystemID, "the escort leaves with the miner");
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "complete");
  assert.equal(deposits.length, 1, "the ore aboard is deposited once at home");
  assert.ok(deposits[0] > 733, "the new belt added ore to the 733 units carried in");
  assert.equal(state.flights[minerID].lowsecExpedition.deliveredUnits, deposits[0]);
  docked();
}

test.after(() => require("../src/gameStore").shutdown("native-empire-second-hop-test"));
test("a rendezvous wing that hops a second time leaves the transit system, mines the next belt and is credited at home",
  { skip }, t => secondHop(t, "forward"));
test("a rendezvous wing whose second hop never starts still goes home at the trip limit and is credited",
  { skip }, t => secondHop(t, "never"));
test("a rendezvous wing whose second hop road is not legal stays put, then goes home at the trip limit and is credited",
  { skip }, t => secondHop(t, "illegal"));
