"use strict";
if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") throw Error("SCRATCH_STORE_REQUIRED");
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const fixturePath = process.argv[2], mode = process.argv[3];
const ambient = "../../src/space/npc/ambientTraffic/";
const { buildGasFixture, closeFixture } = require("./gasHarvestingFixture.cjs");

(async () => {
  let f, saved;
  if (mode === "loss") f = buildGasFixture(path.dirname(fixturePath), { units: 1000, wanted: 7 });
  else {
    saved = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
    const universeStore = require(ambient + "livingUniverseState"), economyStore = require(ambient + "livingEconomyState");
    const state = universeStore.readState({ strict: true }), economyState = economyStore.readState({ strict: true });
    const economy = require(ambient + "livingEconomyRuntime").createLivingEconomyRuntime({
      marketDaemonClient: new Proxy({}, { get() { return () => { throw Error("FORBIDDEN_TEST_MARKET_ACCESS"); }; } }),
    });
    const space = require("../../src/space/runtime");
    const runtime = require(ambient + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: space,
      livingEconomyRuntime: economy, config: { miningMissionsEnabled: true, livingEconomyEnabled: true } });
    runtime._testing.setRuntimeStateForTest(state, saved.tick);
    runtime._testing.setRouteDefinitionsForTest([saved.route]);
    economy._testing.setRuntimeStateForTest(economyState, saved.tick);
    const flight = state.flights[saved.flightID], miner = state.actors[saved.minerID];
    const ledger = runtime.machines.getCorporationStockLedger(); ledger.factionAccess.configure(state);
    f = { state, economyState, universeStore, economyStore, economy, space, runtime, flight, miner, ledger,
      site: { instanceID: saved.siteID }, cloud: { cloudID: saved.cloudID, typeID: saved.typeID },
      destination: { stationID: saved.stationID }, supplier: miner.corporationID, systemID: flight.currentSystemID };
  }
  const { state, economyState, universeStore, economyStore, runtime, flight, miner, ledger, space, site, cloud, destination } = f;
  for (const method of ["writeState", "flushDurably"]) {
    const original = universeStore[method];
    universeStore[method] = (...args) => {
      const result = original(...args);
      if (result?.success !== true) console.error("GAS_NATIVE_FENCE=" + JSON.stringify({ method, result }));
      return result;
    };
  }
  const dungeon = require("../../src/services/dungeon/dungeonRuntime");
  const nativeStore = require("../../src/space/npc/nativeNpcStore");
  const { itemNameByTypeID } = require("../../src/space/npc/governance/doctrineAuthoring");
  const sourceRemaining = () => dungeon.getInstance(site.instanceID).spawnState.miningRockRemainingByID[cloud.cloudID];
  const held = () => (miner.miningHold?.ore || []).reduce((sum, row) => sum + row.quantity, 0);
  const stationReady = () => ledger.factionResources.available(500001, cloud.typeID, destination.stationID);
  const kitGrants = () => ledger.factionResources.listCustody().filter(row => row.authority === "living-universe-mining-kits").length;
  function nativeCycle(startAt) {
    const scene = space.ensureScene(f.systemID);
    // A pilot on the grid keeps the native hulls in the scene. Until #334 the support hull's running
    // command bursts pinned the flight as 'combat' and held it there with nobody watching.
    scene.sessions.set(99090909, { characterID: 99090909 });
    const materialized = require("../../src/services/dungeon/dungeonUniverseSiteService")
      .ensureSiteContentsMaterialized(scene, dungeon.getInstance(site.instanceID), { nowMs: startAt, broadcast: false });
    assert.equal(materialized.success, true, JSON.stringify(materialized));
    const target = scene.getEntityByID(cloud.cloudID); assert.ok(target?.gasPersistentSource);
    // Position the real issued hulls beside the real cloud for the native-cycle
    // check. Production journey travel is independently covered by the trip test.
    const sortie = runtime.createExternalTravelPorts().getFlightSortieActors(flight);
    assert.ok(sortie.includes(miner), "a legitimate replacement belongs to the working sortie");
    const spawned = sortie.map(actor => {
      const row = require("../../src/space/npc/nativeNpcService").spawnNativeNpcEntityInSystem(f.systemID, {
        profileQuery: actor.profileID, entityType: "npc", transient: true, runtimeKind: "nativeAmbient",
        anchorEntity: target, operatorKind: "livingUniverse",
        cargoOverride: runtime.createExternalTravelPorts().getMiningCargo(flight, actor),
        broadcast: false, skipInitialBehaviorTick: true, loadoutSeed: flight.flightID,
        ownerIDOverride: actor.pilot.characterID, corporationIDOverride: actor.corporationID, warFactionIDOverride: actor.factionID });
      assert.equal(row.success, true, JSON.stringify(row));
      row.data.entity.position = { ...target.position,
        x: target.position.x + Number(target.radius || 0) + Number(row.data.entity.radius || 0) + 500 };
      return row.data;
    });
    assert.equal(runtime.machines.adoptSpawnedFlight(scene, flight, { data: { spawned } }), true);
    const entity = scene.getEntityByID(miner.liveEntityID), mining = require("../../src/services/mining/miningRuntime");
    const locked = scene.finalizeTargetLock(entity, target, { nowMs: startAt });
    assert.equal(locked.success, true, JSON.stringify(locked));
    const effects = nativeStore.listNativeModulesForEntity(entity.itemID).map(module => ({
      moduleID: module.moduleID, moduleFlagID: module.flagID, targetID: cloud.cloudID, miningEffect: true }));
    const effect = effects.find(row => mining.prepareMiningCycleBoundary(entity, row, startAt).data?.snapshot.family === "gas");
    assert.ok(effect, "actual issued gas fitting has a native harvesting cycle");
    const snapshot = mining.prepareMiningCycleBoundary(entity, effect, startAt).data.snapshot;
    const tick = startAt + snapshot.durationMs;
    const before = sourceRemaining();
    const mineable = require("../../src/services/mining/miningRuntimeState").getMineableState(scene, cloud.cloudID);
    assert.equal(mineable.remainingQuantity, before, "native and off-grid readers share the same authored finite quantity");
    const cycle = mining.executeMiningCycle(scene, entity, effect, tick);
    assert.equal(cycle.success, true, JSON.stringify(cycle));
    const units = cycle.data.transferredQuantity;
    // Owner decision C (7 Oct): seven requested units no longer cap a partial
    // hold. This real cycle must transfer its full fitted amount from the source.
    assert.equal(units, Math.min(before, Math.floor(snapshot.miningAmountM3 / mineable.unitVolume)));
    assert.ok(units > 0); assert.equal(held(), units);
    assert.equal(sourceRemaining(), before - units - cycle.data.wastedQuantity);
    assert.equal(nativeStore.listNativeCargoForEntity(entity.itemID).filter(row => !row.moduleID && row.typeID === cloud.typeID)
      .reduce((sum, row) => sum + row.quantity, 0), units);
    assert.equal(flight.gasExpedition.gasMiningCursor[miner.actorID], tick - flight.gasExpedition.miningStartedAtMs);
    runtime.machines.capturePhysicalMiningCargo(space, { ...flight.gasExpedition.site, resourceFamily: "gas" }, flight, tick);
    assert.equal(held(), units, "native handover preserves ordinary gas outside the ore category");
    assert.equal(flight.gasExpedition.gasMiningCursor[miner.actorID], tick - flight.gasExpedition.miningStartedAtMs);
    return { entity, units, tick, scene, effect, snapshot, wastedQuantity: cycle.data.wastedQuantity };
  }
  let result;
  if (mode === "loss") {
    let tick = f.now;
    for (let i = 0; i < 60 && flight.gasExpedition.status !== "mining"; i++) {
      runtime.journeys.tick(space, flight, tick); runtime.gasHarvesting.tick(tick);
      tick = Math.max(tick + 1000, flight.nextTransitionAtMs || tick);
    }
    assert.equal(flight.gasExpedition.status, "mining", JSON.stringify(flight.gasExpedition));
    const native = nativeCycle(flight.gasExpedition.miningStartedAtMs);
    const { entity, units } = native; tick = Math.ceil(native.tick);
    const resolve = require(ambient + "livingDeploymentFits").createDeploymentFitResolver(require("../../src/space/npc/npcData"));
    // This fixture deliberately retains a saved Hulk until its real loss. The
    // owner's 5 Oct replacement is a Mackinaw, so finite factory output must
    // supply that new hull/ore fit; old Hulk spares cannot board the clone.
    const replacement = require("../../src/_secondary/multiRoleMiningFits").replacementFit(miner, {
      getFits: require("../../src/space/npc/governance/multiRoleMiningDoctrineCatalog").getMiningFits,
      profileID: require(ambient + "ambientTrafficNpcCatalog").getLivingProfileID, resolveFit: resolve });
    const lostHull = itemNameByTypeID(miner.shipTypeID);
    assert.equal(lostHull, "Hulk");
    assert.equal(itemNameByTypeID(replacement.shipTypeID), "Mackinaw");
    assert.equal(ledger.deployments.credit({ corporationID: miner.corporationID, stationID: miner.homeStationID,
      token: "fixture-factory-replacement-mackinaw", authority: "manufacturing",
      items: replacement.deploymentItems }).success, true);
    const kit = require("../../src/_secondary/multiRoleMiningFits").kitItems(miner, "gas", resolve);
    assert.equal(ledger.deployments.credit({ corporationID: miner.corporationID, stationID: miner.homeStationID,
      token: "fixture-factory-replacement-gas-kit", authority: "manufacturing", items: kit }).success, true);
    const lostToken = miner.stockReservationID, pilotID = miner.pilot.characterID;
    const destroyed = require("../../src/space/npc/nativeNpcWreckService").destroyNativeNpcEntityWithWreck(f.systemID, entity);
    assert.equal(destroyed.success, true, JSON.stringify(destroyed));
    runtime.capsuleerOutcomes.tick(tick, { budgetMs: 1000 });
    runtime.capsuleerOutcomes.tick(tick + 60000, { budgetMs: 1000 });
    assert.equal(ledger.deployments.getIssue(miner.corporationID, lostToken).status, "lost");
    assert.equal(miner.losses, 1); assert.equal(held(), 0); assert.equal(stationReady(), 0);
    const wreckID = destroyed.data.wreck.wreckID;
    const wreckUnits = nativeStore.listNativeWreckItemsForWreck(wreckID).filter(row => row.typeID === cloud.typeID && !row.moduleID)
      .reduce((sum, row) => sum + row.quantity, 0);
    assert.equal(wreckUnits, units);
    assert.equal(Object.values(flight.gasExpedition.cargoLossReceipts).reduce((sum, value) => sum + value, 0), units);
    assert.equal(miner.pilot.characterID, pilotID); assert.ok(miner.capsuleerRecovery);
    result = { lostHull, units, wreckUnits, sourceRemaining: sourceRemaining(), kitGrants: kitGrants() };
    fs.writeFileSync(fixturePath, JSON.stringify({ ...result, route: f.route, tick, pilotID, lostToken,
      siteID: site.instanceID, cloudID: cloud.cloudID, typeID: cloud.typeID,
      flightID: flight.flightID, minerID: miner.actorID, stationID: destination.stationID }));
  } else {
    runtime.machines.cleanupPhysicalFlight(flight);
    runtime.capsuleers.migrate(saved.tick);
    const recovery = runtime.capsuleers.get(miner); assert.ok(recovery);
    let tick = recovery.readyAtMs;
    for (let step = 0; step < 30 && miner.capsuleerRecovery; step++) {
      tick = recovery.readyAtMs + step * 60000 + 1;
      runtime.capsuleerGroups.tick(tick, { budgetMs: 1000 });
      runtime.journeys.tick(space, flight, tick);
      runtime.capsuleers.tick(tick, { budgetMs: 1000 });
    }
    for (let step = 0; step < 30 && flight.capsuleerGroupRecovery; step++) {
      tick += 60000;
      runtime.capsuleerGroups.tick(tick, { budgetMs: 1000 });
      runtime.journeys.tick(space, flight, tick);
    }
    assert.equal(flight.capsuleerGroupRecovery, undefined, JSON.stringify(runtime.capsuleerGroups.get(flight)));
    for (let step = 0; step < 30 && (flight.missionJourney?.status !== "arrived" ||
        Number(flight.missionJourney.destination?.anchorID) !== Number(flight.gasExpedition.site.anchorID)); step++) {
      tick = Math.max(tick + 60000, flight.nextTransitionAtMs || tick);
      runtime.journeys.tick(space, flight, tick);
    }
    assert.equal(flight.missionJourney.status, "arrived");
    assert.equal(Number(flight.missionJourney.destination.anchorID), Number(flight.gasExpedition.site.anchorID));
    assert.equal(miner.pilot.characterID, saved.pilotID);
    assert.equal(ledger.deployments.getIssue(miner.corporationID, saved.lostToken).status, "lost");
    assert.equal(miner.capsuleerRecovery, undefined, JSON.stringify(runtime.capsuleers.get(miner)));
    const replacementHull = itemNameByTypeID(miner.shipTypeID);
    assert.equal(replacementHull, "Mackinaw", "the same clone boards its finite current-tier replacement after restart");
    assert.equal(flight.missionJourney.casualties.includes(miner.actorID), false);
    const rejoinedFit = miner.miningFitRole; assert.equal(rejoinedFit, "gas");
    assert.equal(held(), 0); assert.equal(stationReady(), 0);
    assert.equal(sourceRemaining(), saved.sourceRemaining, "cloning and return travel harvest no gas");
    runtime.gasHarvesting.tick(tick);
    assert.equal(flight.gasExpedition.status, "mining");
    assert.equal(flight.gasExpedition.miningStartedAtMs, tick, "the whole wing resumes work only after returning to the source");
    assert.equal(Number(flight.gasExpedition.gasMiningCursor[miner.actorID]) || 0, 0);
    const native = nativeCycle(tick); tick = Math.ceil(native.tick);
    assert.equal(stationReady(), 0, "fresh cargo stays aboard until the real delivery arrival");
    // This fixture advances native cycles itself. The new full-hold/source-end
    // rule needs the remaining cycles as well as the first verified cycle;
    // merely ticking journeys does not execute physical harvesting modules.
    const nativeMining = require("../../src/services/mining/miningRuntime");
    let nativeTripWasted = native.wastedQuantity;
    const movement = { approaches: 0, steps: 0, maxGap: 0 };
    // The live gas runtime registers the native mining fleet (minePhysical) that steers the hull.
    if (!flight.miningFleetID) runtime.gasHarvesting.tick(tick);
    assert.ok(flight.miningFleetID, "the real gas runtime registers the native mining fleet");
    for (let step = 0; step < 128 && sourceRemaining() > 0; step++) {
      const before = sourceRemaining(); tick += native.snapshot.durationMs;
      // Stock 261108.1 shrinks a gas cloud's radius linearly with its remaining quantity (the
      // client's ComputeRadiusFromQuantity), so the surface recedes from the hull. Real movement,
      // no teleport (TO/CPL gas ruling): while the surface is beyond the harvester's reach, the
      // production fleet tick (miningRuntime.tickScene -> tickMiningFleet) orders the approach and
      // scene ticks move the hull, inside the time between two cycles.
      const cloudNow = native.scene.getEntityByID(native.effect.targetID);
      const reach = native.snapshot.maxRangeMeters;
      const gap = () => Math.hypot(native.entity.position.x - cloudNow.position.x,
        native.entity.position.y - cloudNow.position.y, native.entity.position.z - cloudNow.position.z) -
        Number(native.entity.radius || 0) - Number(cloudNow.radius || 0);
      if (gap() > reach) {
        movement.approaches += 1; movement.maxGap = Math.max(movement.maxGap, Math.round(gap()));
        let moveAt = tick - native.snapshot.durationMs;
        while (gap() > reach && moveAt + 250 < tick) {
          moveAt += 250;
          nativeMining.tickScene(native.scene, moveAt);
          native.scene.tick(moveAt);
          movement.steps += 1;
        }
      }
      assert.ok(gap() <= reach, `the LU gas miner is back inside its ${reach} m reach of the receding cloud: ` +
        `${Math.round(gap())} m, fleet ${flight.miningFleetID || "unregistered"}, mode ${native.entity.mode}`);
      const cycle = nativeMining.executeMiningCycle(native.scene, native.entity, native.effect, tick);
      assert.equal(cycle.success, true, JSON.stringify(cycle));
      assert.equal(sourceRemaining(), before - cycle.data.transferredQuantity - cycle.data.wastedQuantity);
      nativeTripWasted += cycle.data.wastedQuantity;
      runtime.machines.capturePhysicalMiningCargo(space, { ...flight.gasExpedition.site, resourceFamily: "gas" }, flight, tick);
    }
    assert.equal(sourceRemaining(), 0, "the replacement clears the requested gas before returning");
    runtime.gasHarvesting.tick(tick);
    assert.ok(flight.miningFleetID, "the real gas runtime registers the native mining fleet");
    const miningFleets = require("../../src/services/mining/miningNpcOperations");
    miningFleets.tickScene(native.scene, tick);
    assert.equal(miningFleets.getManagedMiningFleet(flight.miningFleetID,
      { operatorKind: "living_universe", operatorID: flight.flightID }).readyToReturn, true,
      "the native fleet signals completion when its requested gas is depleted");
    runtime.gasHarvesting.tick(tick); // the runtime sees the finished fleet while the pilot still watches
    native.scene.sessions.delete(99090909); // then the pilot leaves; the trip home is off-grid as before
    const trip = flight.gasExpedition;
    for (let step = 0; step < 60 && stationReady() === 0; step++) {
      runtime.journeys.tick(space, flight, tick);
      assert.equal(flight.missionJourney?.casualties.includes(miner.actorID) || false, false,
        "travel must not revive an old casualty when a native ID is reused");
      runtime.gasHarvesting.tick(tick);
      await f.economy._testing.processPendingMiningDeposits(state, new Map(), tick);
      tick = Math.max(tick + 60000, flight.nextTransitionAtMs || tick);
    }
    const newlyHarvested = (flight.miningManifest.ore || []).filter(row => row.typeID === cloud.typeID)
      .reduce((sum, row) => sum + row.quantity, 0);
    assert.ok(newlyHarvested >= native.units, "the later work keeps the verified native cycle aboard");
    assert.equal(saved.sourceRemaining - sourceRemaining(), newlyHarvested + nativeTripWasted,
      "every unit from the continued native trip is assigned to held gas or native module waste exactly once");
    assert.equal(stationReady(), newlyHarvested, JSON.stringify({ operation: flight.gasExpedition || trip,
      journey: flight.missionJourney, manifest: flight.miningManifest, held: held(),
      materialized: flight.materialized, phase: flight.phase, lastError: flight.lastError }));
    const custody = ledger.factionResources.listCustody().filter(row => String(row.token).startsWith("gas-deposit:"));
    assert.equal(custody.length, 1);
    for (let step = 0; step < 3; step++) runtime.gasHarvesting.tick(tick + step * 60000);
    assert.equal(stationReady(), newlyHarvested);
    for (let step = 0; step < 120 && flight.gasExpedition; step++) {
      tick = Math.max(tick + 60000, flight.nextTransitionAtMs || tick);
      runtime.journeys.tick(space, flight, tick); runtime.gasHarvesting.tick(tick);
    }
    assert.equal(flight.gasExpedition, undefined, "the cloned pilot's wing completes its actual home return");
    for (let step = 0; step < 20 && miner.miningFitRole !== "ore"; step++) {
      runtime.machines.shouldHoldFlightAwaitingStock(flight, tick); tick += 60000;
    }
    assert.equal(miner.miningFitRole, "ore", "finite home recovery restores the replacement pilot's ore fit");
    assert.equal(state.actors[flight.actorIDs[1]].miningFitRole, "ore");
    assert.equal(stationReady(), newlyHarvested);
    result = { replacementHull, losses: miner.losses, fit: miner.miningFitRole, rejoinedFit, phase: runtime.capsuleers.get(miner).phase,
      holdUnits: held(), newlyHarvested, sourceRemaining: sourceRemaining(),
      stationReady: stationReady(), custodyCount: custody.length, kitGrants: kitGrants(), movement };
  }
  assert.equal(universeStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(universeStore.flushDurably().success, true);
  assert.equal(economyStore.writeState(economyState, { force: true, fullRewrite: true }).success, true);
  assert.equal(economyStore.flushDurably().success, true);
  await closeFixture();
  process.stdout.write("GAS_NATIVE_RESULT=" + JSON.stringify(result) + "\n");
})().catch(error => { console.error(error); process.exitCode = 1; });
