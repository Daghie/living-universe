"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("S1, native death, frozen clone home, restart and retirement keep one ammo allowance and finite fits", {
  skip, timeout: 170000,
}, t => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const { createDeploymentFitResolver } = require("../src/space/npc/ambientTraffic/livingDeploymentFits");
  const npcData = require("../src/space/npc/npcData");
  const resolveFit = createDeploymentFitResolver(npcData);
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const native = require("../src/space/npc/nativeNpcStore");
  const nativeOwners = require("../src/_secondary/capsuleerRecovery/nativeOwners");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const T1 = 1_700_000_000_000, HOUR = 3_600_000;
  const economy = {
    shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
    actorCarriesFreight: () => false, getFlightCargo: () => [],
    registerReplacementLoss: () => [], registerSalvageOpportunity() {},
  };
  const options = { spaceRuntime: space, livingEconomyRuntime: economy,
    config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: true,
      livingConflictEnabled: false, livingUniverseMaterializationsPerTick: 10 },
  };
  let runtime = createLivingUniverseRuntime(options);
  let state = runtime.plan.buildPopulationPlan(1000, T1);
  runtime._testing.setRuntimeStateForTest(state, T1);
  let ledger = runtime.machines.getCorporationStockLedger(); ledger.clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, T1).issued, 1000);
  const ammoPlans = () => [...new Set(Object.values(state.actors).map(a => a.factionID))]
    .sort((a, b) => a - b).map(id => ledger.factionResources.getStartingAmmo(id));
  const ammoCredits = () => ledger.factionResources.listCustody()
    .filter(op => op.authority === "faction-starting-ammo").sort((a, b) => a.token.localeCompare(b.token));
  const frozenPlans = ammoPlans(), frozenCredits = ammoCredits();
  assert.equal(frozenPlans.length, 9);
  assert.ok(frozenCredits.length > 0);
  const allowanceUnchanged = () => {
    assert.deepEqual(ammoPlans(), frozenPlans);
    assert.deepEqual(ammoCredits(), frozenCredits);
  };
  const noGrant = result => {
    assert.equal(result.granted, 0); assert.equal(result.recovered, 0);
    assert.equal(result.itemsGranted, 0); assert.equal(result.ammoGranted, 0);
    allowanceUnchanged();
  };

  // Reuse one slot at another authorized home. The intact old issue becomes
  // an orphan return, so the actual S1 classifier grants this slot once.
  let actor = Object.values(state.actors).find(a => a.role === "miner" && a.factionID === 500001);
  assert.ok(actor);
  const slot = actor.actorID;
  const originalHome = { stationID: actor.homeStationID, systemID: actor.homeSystemID };
  const displacedHome = Object.values(state.actors).find(a => a.factionID === actor.factionID &&
    a.homeStationID !== originalHome.stationID);
  assert.ok(displacedHome);
  const correctionHome = { stationID: displacedHome.homeStationID, systemID: displacedHome.homeSystemID };
  const oldIssue = actor.stockReservationID;
  state.createdAtMs = T1 + HOUR;
  // Population planning leaves character creation to materialization. Give
  // this reused slot its current-world character before testing continuity.
  actor.pilot = { characterID: 990100001, characterName: "Ammo recovery pilot" };
  Object.assign(actor, { homeStationID: correctionHome.stationID, homeSystemID: correctionHome.systemID,
    stockLocationStationID: correctionHome.stationID, stockDrawn: false, stockReservationID: null,
    stockGeneration: 0, shipEquipment: null, shipCondition: null, remainingDroneBay: null });
  runtime._testing.setRuntimeStateForTest(state, T1 + HOUR);
  const correction = runtime.machines.ensureCorporationStockGenesis(state, T1 + HOUR + 1);
  assert.equal(correction.recovered, 1);
  assert.equal(ledger.deployments.getIssue(actor.corporationID, oldIssue).status, "returned");
  const s1 = ledger.factionResources.listCustody().filter(op => op.authority === "living-universe-fit-recovery");
  assert.equal(s1.length, 1); assert.equal(s1[0].actorID, slot);
  allowanceUnchanged();

  // Give the actual issued miner a one-pilot journey at its corrected home.
  // Veldspar exists in native cargo and the authoritative mining hold.
  const parent = state.flights[actor.flightID];
  parent.actorIDs = parent.actorIDs.filter(id => id !== slot);
  const flight = { ...structuredClone(parent), flightID: "ammo-capsuleer-native",
    actorIDs: [slot], family: "miner", routeID: "ammo-capsuleer-home",
    homeStationID: correctionHome.stationID, homeSystemID: correctionHome.systemID,
    currentSystemID: correctionHome.systemID, currentNodeIndex: 0, phase: "docked",
    materialized: false, entityIDs: [], nextTransitionAtMs: T1 + HOUR + 2,
    miningManifest: null, missionJourney: null };
  actor.flightID = flight.flightID; actor.currentSystemID = correctionHome.systemID;
  state.flights[flight.flightID] = flight;
  runtime._testing.setRuntimeStateForTest(state, T1 + HOUR + 2);
  const route = { routeID: flight.routeID, kind: "duty", systemIDs: [correctionHome.systemID],
    stationID: correctionHome.stationID, dutyAnchorID: correctionHome.stationID };
  runtime._testing.setRouteDefinitionsForTest([route]);
  const scene = space.ensureScene(correctionHome.systemID);
  scene.broadcastAddBalls = () => {};
  scene.sessions.set("ammo-capsuleer-observer", {});
  t.after(() => {
    const remaining = state.flights[flight.flightID];
    if (remaining) runtime.machines.cleanupPhysicalFlight(remaining);
    scene.sessions.delete("ammo-capsuleer-observer");
  });
  const now = T1 + HOUR + 10000;
  const assigned = runtime.journeys.assign(flight.flightID, { ownerID: "ammo-native-trip", kind: "mining",
    destination: { systemID: correctionHome.systemID, anchorID: correctionHome.stationID } }, now);
  assert.equal(assigned.success, true, assigned.errorMsg);
  runtime.journeys.tick(space, flight, now);
  runtime.journeys.tick(space, flight, now + 5000);
  assert.equal(flight.materialized, true, flight.lastError);
  const entity = scene.getEntityByID(actor.liveEntityID); assert.ok(entity);
  const ore = catalog.getGood(require("../src/space/npc/governance/doctrineAuthoring")
    .itemTypeIDByName("Veldspar")); assert.ok(ore);
  const cargoID = native.allocateCargoID({ transient: true });
  assert.equal(cargoID.success, true, cargoID.errorMsg);
  const cargo = native.upsertNativeCargo({ cargoID: cargoID.data,
    entityID: entity.itemID, moduleID: 0, flagID: 5, typeID: ore.typeID,
    categoryID: 25, itemName: ore.name, quantity: 7 }, { transient: true });
  assert.equal(cargo.success, true, cargo.errorMsg);
  actor.miningHold = { ore: [{ typeID: ore.typeID, quantity: 7, volume: ore.volume }], volumeM3: 7 * ore.volume };
  flight.miningManifest = { ore: structuredClone(actor.miningHold.ore), startedAtMs: now };
  const identity = structuredClone(actor.pilot), lostToken = actor.stockReservationID,
    lostGeneration = actor.stockGeneration, entityID = entity.itemID;
  assert.equal(nativeOwners.register(entity, runtime.capsuleerOutcomes), true);
  const lossAt = now + 7000;
  // Native destruction reads the scene's simulation clock, not caller options.
  t.mock.method(scene, "getCurrentSimTimeMs", () => lossAt);
  const destroyed = require("../src/space/npc/nativeNpcWreckService").destroyNativeNpcEntityWithWreck(
    correctionHome.systemID, entity, { scene, destructionReason: "combat" });
  assert.equal(destroyed.success, true, destroyed.errorMsg);
  assert.equal(runtime.capsuleerOutcomes.get(entityID).phase, "confirmed");
  // Change the future home after native removal but before loss intake.
  actor.homeStationID = originalHome.stationID; actor.homeSystemID = originalHome.systemID;
  runtime.capsuleerOutcomes.tick(lossAt, { budgetMs: 1000 });
  const outcome = runtime.capsuleerOutcomes.get(entityID);
  assert.equal(outcome.phase, "complete", outcome.blocker);
  assert.equal(actor.capsuleerRecovery.homeStationID, correctionHome.stationID);
  assert.equal(actor.currentSystemID, correctionHome.systemID);
  assert.equal(actor.losses, 1); assert.deepEqual(actor.pilot, identity);
  assert.equal(ledger.deployments.getIssue(actor.corporationID, lostToken).status, "lost");
  assert.deepEqual(actor.miningHold.ore, []);
  assert.equal(flight.missionJourney.hulls[slot], undefined);
  assert.equal(native.getStoredNativeHull(entityID), null);
  assert.deepEqual(native.listNativeCargoForEntity(entityID), []);
  assert.equal(ledger.factionResources.available(actor.factionID, ore.typeID), 0);
  noGrant(runtime.machines.ensureCorporationStockGenesis(state, lossAt + 1));
  assert.equal(actor.stockDrawn, false, "startup cannot board a recovering clone at its changed home");

  // Reload real split population rows and reconstruct the stock/recovery owners.
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  state = stateStore.readState({ strict: true });
  runtime = createLivingUniverseRuntime(options);
  runtime._testing.setRuntimeStateForTest(state, lossAt + 2);
  runtime._testing.setRouteDefinitionsForTest([route]);
  ledger = runtime.machines.getCorporationStockLedger();
  runtime.capsuleers.migrate(lossAt + 2);
  actor = state.actors[slot];
  const durableLoss = ledger.deployments.getIssue(actor.corporationID, lostToken);
  assert.equal(durableLoss.status, "lost"); assert.ok(durableLoss.lossSettlement.receiptID);
  assert.equal(runtime.capsuleers.get(actor).homeStationID, correctionHome.stationID);
  allowanceUnchanged();
  const beforeDraw = new Map(ledger.factionResources.listBalances().map(row =>
    [`${row.factionID}:${row.stationID}:${row.typeID}`, row.available]));
  scene.sessions.delete("ammo-capsuleer-observer");
  const readyAt = runtime.capsuleers.get(actor).readyAtMs;
  runtime.capsuleers.tick(readyAt + 1, { budgetMs: 1000 });
  assert.equal(actor.stockDrawn, true);
  assert.equal(actor.homeStationID, originalHome.stationID, "the future home remains changed");
  assert.deepEqual(actor.pilot, identity);
  const replacement = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
  assert.equal(replacement.stationID, correctionHome.stationID);
  assert.equal(replacement.status, "issued"); assert.equal(actor.stockGeneration, lostGeneration + 1);
  for (const item of replacement.items) {
    const key = `${actor.factionID}:${correctionHome.stationID}:${item.typeID}`;
    assert.equal(ledger.factionResources.available(actor.factionID, item.typeID, correctionHome.stationID),
      beforeDraw.get(key) - item.quantity, "replacement spends finite old-home stock");
  }
  // b30 capsuleer fence: the rejoin saves nothing of its own and waits for a later
  // persist. Nothing persists in this test, so the cap fallback (one sync save) completes it.
  assert.equal(runtime.capsuleers.get(actor).phase, "rejoining");
  const doneAt = readyAt + 1 + runtime._testing.capsuleerFenceForTest().capMs();
  runtime.capsuleers.tick(doneAt, { budgetMs: 1000 });
  assert.equal(runtime.capsuleers.get(actor).phase, "complete");
  assert.equal(runtime.capsuleers.status().fence.fallbacks, 1);
  assert.deepEqual(actor.miningHold.ore, []);
  noGrant(runtime.machines.ensureCorporationStockGenesis(state, doneAt + 1));
  assert.deepEqual(ledger.deployments.getIssue(actor.corporationID, lostToken), durableLoss);
  assert.deepEqual(ledger.factionResources.listCustody().filter(op => op.authority === "living-universe-fit-recovery"), s1);

  // Population reconciliation creates a new retirement identity. Settle the
  // actual predecessor issues before allowing successors to draw from stock.
  const retiring = Object.values(state.actors).find(a => a.role === "manufacturer" && a.factionID === 500020);
  assert.ok(retiring);
  state.flights[retiring.flightID].retirementOperationID = "ammo-retirement";
  const retiringState = runtime.plan.reconcilePopulationPlan(state, 1000, doneAt + 2).state;
  const supply = createDeploymentSupply({ getLedger: () => ledger, resolveFit,
    getReserveDepth: () => 2, getSkillTier: () => "", markActorDirty() {} });
  for (const record of Object.values(retiringState.retirements)) {
    for (const id of record.outgoingActorIDs) {
      const result = supply.returnHeldFit(retiringState.actors[id], record, doneAt + 3);
      assert.equal(result.success, true, result.errorMsg); assert.equal(result.status, "returned");
    }
    record.heldEquipment.forEach(row => { row.status = "returned"; });
    record.state = "equipment_returned"; record.equipmentSettledAtMs = doneAt + 3;
  }
  state = runtime.plan.reconcilePopulationPlan(retiringState, 1000, doneAt + 4).state;
  const successors = Object.values(state.actors).filter(a => a.retirementReplacementOperationID);
  assert.ok(successors.length > 0);
  assert.ok(successors.some(a => a.manufacturerWorkplacePredecessorActorID === retiring.actorID));
  assert.ok(successors.every(a => a.stockGrantEligible === false));
  runtime._testing.setRuntimeStateForTest(state, doneAt + 4);
  noGrant(runtime.machines.ensureCorporationStockGenesis(state, doneAt + 5));
  for (const successor of successors) {
    assert.equal(ledger.deployments.getIssue(successor.corporationID, `pilot-genesis:${successor.actorID}`), null);
    assert.equal(successor.stockDrawn, true);
    assert.equal(ledger.deployments.getIssue(successor.corporationID, successor.stockReservationID).status, "issued");
  }
  assert.deepEqual(ledger.factionResources.listCustody().filter(op => op.authority === "living-universe-fit-recovery"), s1);
});
