"use strict";
// 28 Oct 14:24 (Fresh Bundle 11, Utopia): the owner killed Archangels Wreathe flight_0906, a
// capsuleer pilot. The server log credited the kill, but the /losses row read killerCharacterID 0.
// A capsuleer's native death is booked by the capsuleer outcome intake, not by the physical-loss
// sweep that consumes the killmail's staged credit, so the credit was never read. Fixture copied
// from factionStartingStockCapsuleerWorld.test.js (which stays unchanged), trimmed to the loss.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("a player's kill of a capsuleer hauler is credited on its loss row", { skip, timeout: 170000 }, t => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const credits = require("../src/space/npc/ambientTraffic/livingKillCreditLedger");
  const space = require("../src/space/runtime");
  const nativeOwners = require("../src/_secondary/capsuleerRecovery/nativeOwners");
  const T1 = 1_700_000_000_000, HOUR = 3_600_000, KILLER = 92000101;
  const economy = {
    shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
    actorCarriesFreight: () => false, getFlightCargo: () => [],
    registerReplacementLoss: () => [], registerSalvageOpportunity() {},
  };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: true,
      livingConflictEnabled: false, livingUniverseMaterializationsPerTick: 10 } });
  const state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  runtime.machines.getCorporationStockLedger().clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, T1).issued, 1000);
  credits._reset();
  t.after(() => credits._reset());

  // One issued pilot with a current-world character, alone on a journey at its home dock.
  const actor = Object.values(state.actors).find(a => a.role === "miner" && a.factionID === 500001);
  assert.ok(actor);
  const home = { stationID: actor.homeStationID, systemID: actor.homeSystemID };
  actor.pilot = { characterID: 990100002, characterName: "Kill credit pilot" };
  const parent = state.flights[actor.flightID];
  parent.actorIDs = parent.actorIDs.filter(id => id !== actor.actorID);
  const flight = { ...structuredClone(parent), flightID: "kill-credit-capsuleer",
    actorIDs: [actor.actorID], family: "miner", routeID: "kill-credit-home",
    homeStationID: home.stationID, homeSystemID: home.systemID,
    currentSystemID: home.systemID, currentNodeIndex: 0, phase: "docked",
    materialized: false, entityIDs: [], nextTransitionAtMs: T1 + 2,
    miningManifest: null, missionJourney: null };
  actor.flightID = flight.flightID; actor.currentSystemID = home.systemID;
  state.flights[flight.flightID] = flight;
  runtime._testing.setRuntimeStateForTest(state, T1 + 2);
  const route = { routeID: flight.routeID, kind: "duty", systemIDs: [home.systemID],
    stationID: home.stationID, dutyAnchorID: home.stationID };
  runtime._testing.setRouteDefinitionsForTest([route]);
  const scene = space.ensureScene(home.systemID);
  scene.broadcastAddBalls = () => {};
  scene.sessions.set("kill-credit-observer", {});
  t.after(() => {
    const remaining = state.flights[flight.flightID];
    if (remaining) runtime.machines.cleanupPhysicalFlight(remaining);
    scene.sessions.delete("kill-credit-observer");
  });
  const now = T1 + HOUR;
  const assigned = runtime.journeys.assign(flight.flightID, { ownerID: "kill-credit-trip", kind: "mining",
    destination: { systemID: home.systemID, anchorID: home.stationID } }, now);
  assert.equal(assigned.success, true, assigned.errorMsg);
  runtime.journeys.tick(space, flight, now);
  runtime.journeys.tick(space, flight, now + 5000);
  assert.equal(flight.materialized, true, flight.lastError);
  const entity = scene.getEntityByID(actor.liveEntityID); assert.ok(entity);
  assert.equal(nativeOwners.register(entity, runtime.capsuleerOutcomes), true);

  // The real order: native destruction prepares and confirms the capsuleer outcome; the
  // killmail stages the player's credit just after, in the same weapon cycle; the outcome
  // intake books the loss on a later living pass.
  const lossAt = now + 7000;
  t.mock.method(scene, "getCurrentSimTimeMs", () => lossAt);
  const destroyed = require("../src/space/npc/nativeNpcWreckService").destroyNativeNpcEntityWithWreck(
    home.systemID, entity, { scene, destructionReason: "combat" });
  assert.equal(destroyed.success, true, destroyed.errorMsg);
  assert.equal(credits.recordPlayerKillCredit(actor.actorID, KILLER, lossAt), true);
  runtime.capsuleerOutcomes.tick(lossAt + 100, { budgetMs: 1000 });
  assert.equal(runtime.capsuleerOutcomes.get(entity.itemID).phase, "complete");

  const rows = (state.shipLossLog || []).filter(row => row.actorID === actor.actorID);
  assert.equal(rows.length, 1, "the loss is booked once");
  assert.equal(rows[0].killerCharacterID, KILLER, "the player who landed the final blow is credited");
  assert.equal(credits.peekKillCredit(actor.actorID), 0, "the staged credit was consumed");
  assert.equal(state.metrics.playerCreditedPhysicalLosses, 1);
});
