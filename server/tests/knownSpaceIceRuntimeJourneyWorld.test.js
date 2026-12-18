"use strict";

require("./helpers/testEnv")({ livingEconomy: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { finishPendingSave, waitForSave } = require("./helpers/finishPending");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? reference.requireTables([
  "dungeonAuthority", "dungeonClientContent",
]) || false : linked.reason;
const world = require("./helpers/livingWorld");

// This is deliberately a movement -> durable station-custody test. It never
// substitutes successful market credit or claims the daemon/live-client gate.
test("an ore wing refits at home, travels, materializes, mines finite ice and deposits at Halaima", { skip }, async () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const universeStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const economyStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const space = require("../src/space/runtime");
  const npcData = require("../src/space/npc/npcData");
  const miningState = require("../src/services/mining/miningRuntimeState");
  const resourceSites = require("../src/services/mining/miningResourceSiteService");
  const dungeonUniverse = require("../src/services/dungeon/dungeonUniverseRuntime");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("lu_miner_specialist_ore_v1");
  const profile = npcData.getNpcProfile(profileID);
  assert.ok(profile, "authored multi-role Hulk profile is required");
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const destination = catalog.getStation(60000880);
  assert.equal(destination.corporationID, 1000009);
  assert.equal(destination.factionID, 500001);
  const systemID = destination.systemID;
  const typeID = catalog.TRADE_GOODS.find(row => row.typeName === "White Glaze" || row.name === "White Glaze")?.typeID;
  assert.ok(typeID, "White Glaze must resolve by name in the real economy catalog");
  const supplier = 98190101;
  const now = Date.now();
  const economy = createLivingEconomyRuntime({
    marketDaemonClient: new Proxy({}, { get() { return () => { throw Error("FORBIDDEN_TEST_MARKET_ACCESS"); }; } }),
  });
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config: { miningMissionsEnabled: true, livingUniverseMaterializationsPerTick: 2 } });
  const actor = world.actor("ice-world-pilot", { ...governance, skillTier: "specialist",
    flightID: "ice-world-flight", role: "miner", profileID, shipTypeID: profile.shipTypeID,
    primaryShipTypeID: profile.shipTypeID, corporationID: supplier, factionID: 500001,
    homeStationID: destination.stationID, currentSystemID: systemID,
    pilot: { characterID: 990001 } });
  const supportProfileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_mining_support_porpoise_v2");
  const supportProfile = npcData.getNpcProfile(supportProfileID);
  const support = world.actor("ice-world-support", {
    ...npcData.getNpcLoadout(supportProfile.loadoutID).governance, skillTier: "competent",
    role: "mining_support", profileID: supportProfileID, shipTypeID: supportProfile.shipTypeID,
    flightID: actor.flightID, corporationID: supplier, factionID: 500001,
    homeStationID: destination.stationID, currentSystemID: systemID, pilot: { characterID: 990002 } });
  const flight = world.flight("ice-world-flight", [actor, support], { family: "miner", routeID: "ice_halaima",
    homeCorporationID: supplier, homeFactionID: 500001, homeStationID: destination.stationID,
    operationalBaseStationID: destination.stationID, empireTerritoryRevision: 1,
    currentSystemID: systemID, currentNodeIndex: 0, direction: 1, phase: "docked",
    entityIDs: [], materialized: false, nextTransitionAtMs: now });
  const { state } = world.installUniverse({ runtime, actors: [actor, support], flights: [flight], nowMs: now,
    corporateTerritories: {
      rules: { empireTerritoryRevision: 1, hosting: [{ corporationID: supplier,
        stationID: destination.stationID, ownerCorporationID: destination.corporationID,
        reason: "Explicit same-faction Halaima mining fixture permission" }] },
      corporations: [{ corporationID: supplier, factionID: 500001, specialty: "mining", bases: [{ stationID: destination.stationID,
        systemID, kind: "headquarters", specialty: "mining", operatingSystemIDs: [systemID] }] }],
    } });
  const { state: economyState } = world.installEconomy({ runtime: economy, nowMs: now });
  assert.equal(universeStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(universeStore.flushDurably().success, true);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2,
    "both real complete fits must be issued before the flight departs");
  assert.ok(actor.stockReservationID);
  const oreToken = actor.stockReservationID;

  dungeonUniverse.ensureSystemUniversePersistentSites(systemID, {
    nowMs: now, includeMining: true, includeBroad: false, reason: "ice-world-regression",
  });
  const scene = space.ensureScene(systemID);
  // A system may define more than one rotating ice field while only one
  // generation is persisted as live. Select the same live generation that
  // production discovery sees; an arbitrary authored definition can share
  // entity IDs with another rotation and is not claimable merely because a
  // row with that ID exists under a different belt.
  const liveField = definition => {
    const persisted = miningState.readPersistedSystemEntities(systemID);
    const members = (definition.members || []).map(member => {
      const row = persisted[String(member.entityID)] || null;
      return {
        ...member,
        remainingQuantity: row && Number(row.beltID) === Number(definition.siteID) &&
          Number(row.siteInstanceID) === Number(definition.instanceID) &&
          Number(row.yieldTypeID) === Number(member.yieldTypeID)
          ? Math.max(0, Math.trunc(Number(row.remainingQuantity) || 0))
          : 0,
      };
    });
    return { ...definition, members };
  };
  const field = resourceSites.listSeededDungeonMiningSiteDefinitions(systemID)
    .filter(row => row.family === "ice")
    .map(liveField)
    .find(row => row.members.some(member => member.yieldTypeID === typeID &&
      member.remainingQuantity >= 2));
  assert.ok(field, "Halaima must have a live generated White Glaze field with finite supply");
  const quantity = () => {
    const rows = miningState.readPersistedSystemEntities(systemID);
    return field.members.filter(member => member.yieldTypeID === typeID)
      .reduce((sum, member) => {
        const row = rows[String(member.entityID)] || null;
        return sum + (row && Number(row.beltID) === Number(field.siteID) &&
          Number(row.siteInstanceID) === Number(field.instanceID) &&
          Number(row.yieldTypeID) === Number(typeID)
          ? Math.max(0, Number(row.remainingQuantity) || 0)
          : 0);
      }, 0);
  };
  const before = quantity();
  assert.ok(before >= 2, "real persisted field supply is required; test does not mint cargo");
  const route = { routeID: "ice_halaima", kind: "duty", systemID,
    systemIDs: [systemID], stationID: destination.stationID,
    endpointStationIDs: [destination.stationID], dutyAnchorID: field.siteID,
    resourceFamily: "ice", generatedResourceSite: true };
  runtime._testing.setRouteDefinitionsForTest([route]);
  flight.roleWorkContracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts")
    .buildFlightDeclarations(["miner", "mining_support"], route, {
      stationID: destination.stationID,
      hostingFamily: flight.family,
    });
  const request = { missionID: "MM-ice-world", corporationID: 1000009, factionID: 500001,
    stationID: destination.stationID, destinationStationID: destination.stationID,
    destinationSystemID: systemID, typeID, typeName: "White Glaze", requestedUnits: 2,
    resourceFamily: "ice", dynamicIceJourney: true, nowMs: now,
    icePlan: { flightID: flight.flightID, systemID, field, instanceID: field.instanceID,
      rotationIndex: field.rotationIndex, routeID: "ice_halaima" } };
  const reserved = runtime.missions.claimMinerFlightForMission(flight.flightID, request.missionID, typeID, request);
  assert.equal(reserved.success, true, JSON.stringify(reserved));
  assert.equal(flight.missionID, request.missionID, "exercise the real reservation-before-journey order");
  const claimed = await finishPendingSave(() => runtime.missions.claimKnownSpaceIce(request), {
    accept: result => !/^MINING_REFIT_(INTENT|PROJECTION|COMPLETION)_PENDING$/.test(result?.errorMsg || ""),
    label: "ice wing refit",
  });
  assert.equal(claimed.success, true, JSON.stringify(claimed));
  assert.equal(actor.miningFitRole, "ice"); assert.equal(support.miningFitRole, "ice");
  assert.notEqual(actor.stockReservationID, oreToken);
  assert.equal(ledger.deployments.getIssue(supplier, oreToken).status, "returned");
  const token = actor.stockReservationID;
  const oldBroadcast = scene.broadcastAddBalls;
  scene.broadcastAddBalls = () => {};
  scene.sessions.set(999999, {});
  let tick = now;
  const receipts = new Map();
  function captureAccounting() {
    const manifest = flight.miningManifest;
    if (manifest?.virtualTransactionID && manifest.virtualMiningAccounting)
      receipts.set(manifest.virtualTransactionID, structuredClone(manifest.virtualMiningAccounting));
  }
  try {
    for (let i = 0; i < 6 && !flight.materialized; i++) {
      runtime.journeys.tick(space, flight, tick);
      await waitForSave("npcRuntimeState", "miningRuntimeState");
      tick = Math.max(tick + 1000, Number(flight.nextTransitionAtMs) || tick);
    }
    assert.equal(flight.materialized, true, flight.lastError);
    assert.ok(scene.getEntityByID(actor.liveEntityID), "real native hull must exist");
    const miningEntityID = actor.liveEntityID;
    assert.equal(Object.keys(economyState.miningDeposits).length, 0, "departure must not credit cargo");
    // Remove only the synthetic observer. Production travel performs the
    // physical-to-virtual handover; no actor coordinates or cargo are changed.
    scene.sessions.delete(999999);
    for (let i = 0; i < 96 && !flight.knownSpaceIceExpedition?.depositID; i++) {
      runtime.journeys.tick(space, flight, tick);
      captureAccounting();
      runtime.expeditions.tick(tick);
      await waitForSave("npcRuntimeState", "miningRuntimeState");
      captureAccounting();
      tick = Math.max(tick + 60_000, Number(flight.nextTransitionAtMs) || tick);
    }
    const operation = flight.knownSpaceIceExpedition;
    assert.ok(operation?.depositID, JSON.stringify({ error: flight.lastError, operation, journey: flight.missionJourney }));
    const deposit = economyState.miningDeposits[operation.depositID];
    assert.ok(deposit);
    assert.equal(flight.currentSystemID, systemID);
    assert.equal(deposit.arrivalStationID, destination.stationID);
    assert.equal(deposit.destinationStationID, destination.stationID);
    assert.equal(deposit.corporationID, 1000009);
    assert.equal(deposit.supplierCorporationID, supplier);
    assert.equal(deposit.custodyMode, "mission-destination");
    const custody = economy._testing.listUncreditedCustodyStock().filter(row =>
      row.stationID === destination.stationID && row.typeID === typeID && row.corporationID === 1000009);
    assert.equal(custody.length, 1);
    assert.ok(custody[0].quantity > 0);
    assert.ok(miningEntityID > 0, "the observed physical hull identity must be retained through handover");
    const accounting = flight.miningManifest.virtualMiningAccounting;
    assert.ok(accounting, "off-grid completion must retain durable depletion accounting");
    assert.ok(receipts.size > 0);
    for (const receipt of receipts.values()) {
      assert.equal(receipt.unassignedDepletedUnits, 0,
        "every accepted field unit must be assigned to yield or explicit mining waste");
      assert.equal(receipt.depletedUnits + receipt.criticalUnits,
        receipt.transferredUnits + receipt.wastedUnits,
        "every interval must conserve depletion, critical yield, transfer and waste");
    }
    // Owner decision C (7 Oct): fill the holds across repeated work intervals,
    // instead of stopping at two requested blocks. Retain every exact balance.
    const total = key => [...receipts.values()].reduce((sum, receipt) => sum + receipt[key], 0);
    assert.equal(before - quantity(), total("depletedUnits"),
      "durable field debit must match all accepted depletion receipts of the trip");
    assert.equal(custody[0].quantity, total("transferredUnits"),
      "station custody must match the durable transferred yield");
    const remainingAfterTrip = quantity();
    const replayed = dungeonUniverse.ensureSystemUniversePersistentSites(systemID, {
      nowMs: tick + 1, force: true, debounceMs: 0, includeMining: true,
      includeBroad: false, reason: "ice-world-same-generation-replay",
    });
    assert.equal(replayed.success, true);
    assert.equal(quantity(), remainingAfterTrip,
      "reconciling the same live field generation must not respawn depleted ice");
    assert.equal(actor.stockReservationID, token, "travel must not mint or replace the issued fit");
    assert.equal(economyStore.writeState(economyState, { force: true, fullRewrite: true }).success, true);
    assert.equal(economyStore.flushDurably().success, true);
    await waitForSave();
    assert.deepEqual(economyStore.readState().miningDeposits[operation.depositID], deposit);
    assert.equal(operation.deliveryID, null, "durable deposit is not a settled market receipt");
  } finally {
    scene.sessions.delete(999999);
    runtime.machines.cleanupPhysicalFlight(flight);
    scene.broadcastAddBalls = oldBroadcast;
  }
});
