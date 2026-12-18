"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("fresh empire specialist requests meet at a native gate, survive reload, and release reusable escorts at the VIP's home", { skip }, t => {
  const root = "../src/space/npc/ambientTraffic/";
  const adapter = require(root + "livingLowsecExpeditionRuntime"), original = adapter.createExpeditionRuntime;
  const recovery = require(root + "livingCapsuleerRecovery"), originalRecovery = recovery.createLivingCapsuleerRecovery;
  let ports, recoveryPorts;
  t.mock.method(adapter, "createExpeditionRuntime", d => { ports = d; return original(d); });
  t.mock.method(recovery, "createLivingCapsuleerRecovery", d => { recoveryPorts = d; return originalRecovery(d); });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    config: { miningMissionsEnabled: true },
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [],
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
      notifyMiningArrival(f) { f.miningManifest.depositStatus = "delivered"; return true; } },
  });
  let now = 1800000000000, state = universe.plan.buildPopulationPlan(5000, now);
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger(); stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  const world = require("../src/space/worldData"), space = require("../src/space/runtime");
  const oreTypeID = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Gneiss");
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
  assert.equal(state.flights[minerID].currentSystemID, origin);
  assert.equal(escort.currentSystemID, origin);
  assert.deepEqual(escort.missionJourney.home, escortHome);
  assert.equal(state.flights[minerID].missionJourney.home.anchorID, minerHome);
  advanceUntil(() => state.flights[minerID].lowsecExpedition.status === "complete");
  assert.equal(state.flights[minerID].phase, "docked");
  assert.equal(state.flights[minerID].currentSystemID, origin);
  const deliveredUnits = state.flights[minerID].lowsecExpedition.deliveredUnits;
  advanceUntil(() => escort.lowsecExpedition.status === "complete");
  const meeting = require("../src/_secondary/empireMiningRendezvous");
  assert.equal(escort.currentSystemID, origin); assert.equal(meeting.standby(escort), true);
  assert.deepEqual(escort.missionJourney.home, escortHome);
  assert.equal(storage.writeState({ ...state, updatedAtMs: now }).success, true);
  assert.equal(storage.flushDurably().success, true);
  state = storage.readState(); universe._testing.setRuntimeStateForTest(state, now);
  universe._testing.recoverLoadedState(state, now); escort = state.flights[escortID];
  assert.equal(meeting.standby(escort), true);
  const next = universe.expeditions.claim({ missionID: "native-second-request", corporationID: miner.homeCorporationID,
    systemID: candidate.systemID, typeID: oreTypeID, requestedUnits: 100, nowMs: now });
  assert.equal(next.success, true, next.errorMsg);
  assert.equal(state.flights[next.data.flightID].lowsecExpedition.escortFlightID, escortID);
  assert.deepEqual(escort.missionJourney.home, escortHome);
  universe.expeditions.release(next.data.flightID, "native-second-request", now);
  advanceUntil(() => escort.lowsecExpedition.status === "complete");
  assert.equal(escort.currentSystemID, escortHome.systemID); assert.equal(custody.unreserved(escort), true);
  assert.equal(universe.expeditions.release(next.data.flightID, "native-second-request", now), true);
  assert.equal(state.flights[next.data.flightID].lowsecExpedition, undefined,
    "the mission collector clears a finished pairing before a later escort casualty");
  // Restore the other real fresh-world crews for a concurrent cap check. The
  // previous fixture holds only isolated the first pairing; no ships are added.
  for (const f of Object.values(state.flights)) if (f.missionID === "fixture-other-work") f.missionID = null;
  const targets = universe.expeditions.listSites(oreTypeID, miner.homeCorporationID);
  const open = () => Object.values(state.flights).filter(f => f.family === "miner" && f.homeFactionID === miner.homeFactionID &&
    f.lowsecExpedition && !["complete", "cancelled", "lost"].includes(f.lowsecExpedition.status));
  // MINING-REACH r2 (owner 6 Dec 2026): the shipped idle cap is 8 (total 12, four request
  // trips on top). This row books six trips and expects the seventh refused, so pin the idle
  // part to 2 (total 6) around the block, save/restore like lowsecExpeditions.test.js.
  const config = require("../src/config");
  const previousIdleExpeditions = config.livingEconomyLowsecIdleExpeditions;
  config.livingEconomyLowsecIdleExpeditions = 2;
  try {
    assert.equal(trips.maxExpeditionsPerFaction(), 6, "the pinned idle cap leaves six trips per faction");
    for (let index = 0; index < 6; index++) {
      let booked;
      for (const target of targets) {
        for (let pass = 0; pass < 100; pass++) {
          booked = universe.expeditions.claim({ missionID: `native-cap-${index}`, corporationID: miner.homeCorporationID,
            typeID: oreTypeID, systemID: target.systemID, requestedUnits: 100, nowMs: ++now });
          if (booked.success || booked.errorMsg !== "ESCORT_ROUTE_SEARCH_PENDING") break;
        }
        if (booked.success) break;
      }
      assert.equal(booked?.success, true, booked?.errorMsg);
      assert.equal(open().length, index + 1);
    }
    assert.equal(universe.expeditions.claim({ missionID: "native-cap-seventh", corporationID: miner.homeCorporationID,
      typeID: oreTypeID, systemID: targets[0].systemID, requestedUnits: 100, nowMs: ++now }).errorMsg, "EXPEDITION_LIMIT");
    assert.equal(open().length, 6);
  } finally {
    config.livingEconomyLowsecIdleExpeditions = previousIdleExpeditions;
  }
  assert.equal(storage.writeState({ ...state, updatedAtMs: now }).success, true);
  assert.equal(storage.flushDurably().success, true);
  assert.deepEqual(Object.values(storage.readState().flights).filter(f => f.family === "miner" &&
    f.homeFactionID === miner.homeFactionID && f.lowsecExpedition &&
    !["complete", "cancelled", "lost"].includes(f.lowsecExpedition.status)).map(f => f.flightID), open().map(f => f.flightID));
  for (const id of escort.actorIDs) {
    state.actors[id].capsuleerRecovery = { phase: "home" }; state.actors[id].stockDrawn = false;
  }
  recoveryPorts.casualty(escort, { lossID: "completed-escort-loss" }, now);
  assert.ok(escort.capsuleerGroupRecovery, "native crew recovery still handles the lost escort itself");
  assert.equal(state.flights[minerID].capsuleerGroupRecovery, undefined,
    "a completed or cancelled pairing cannot commit its released miner to another combat fallback");
  t.diagnostic(JSON.stringify({ minerID, escortID, nearestLegalJumps: nearest, origin,
    destination: candidate.systemID, deliveredUnits, concurrentTrips: open().map(f => f.flightID), seventh: "EXPEDITION_LIMIT" }));
  require("../src/gameStore").shutdown("native-empire-meeting-test");
});
