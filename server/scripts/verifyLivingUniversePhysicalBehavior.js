"use strict";

process.env.EVEJS_SKIP_NPC_STARTUP = "1";
process.env.EVEJS_LIVING_UNIVERSE_ENABLED = "false";
process.env.EVEJS_LIVING_ECONOMY_ENABLED = "false";

const assert = require("assert/strict");

const spaceRuntime = require("../src/space/runtime");
const miningNpcOperations = require("../src/services/mining/miningNpcOperations");
const livingUniverseRuntime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const npcEquipment = require("../src/space/npc/npcEquipment");
const livingCorporationStock = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const factionProductionOwners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const npcData = require("../src/space/npc/npcData");
const { LIVING_UNIVERSE_GROUPS } = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
const config = require("../src/config");

function addVectors(left, right) {
  return {
    x: Number(left.x || 0) + Number(right.x || 0),
    y: Number(left.y || 0) + Number(right.y || 0),
    z: Number(left.z || 0) + Number(right.z || 0),
  };
}

function scaleVector(vector, scalar) {
  return {
    x: Number(vector.x || 0) * scalar,
    y: Number(vector.y || 0) * scalar,
    z: Number(vector.z || 0) * scalar,
  };
}

function attachObserver(scene, key) {
  scene.sessions.set(key, {
    characterID: 0,
    _space: {
      systemID: scene.systemID,
      shipID: 0,
    },
  });
}

function cloneMovementState(entity) {
  return {
    position: { ...entity.position },
    targetPoint: { ...entity.targetPoint },
    mode: String(entity.mode || ""),
    targetEntityID: Number(entity.targetEntityID || 0),
    followRange: Number(entity.followRange || 0),
    orbitDistance: Number(entity.orbitDistance || 0),
  };
}

function prepareIceMovementFixture(state) {
  // Small current plans need not place an ice wing. Add four fixture pilots
  // with the authored ice fits before genesis, using an existing Caldari crew's
  // authorized employer and home. This fixture places them at Halaima after travel.
  const sourceFlight = Object.values(state.flights).find((candidate) => (
    candidate.family === "miner" && candidate.homeFactionID === 500001 &&
    candidate.miningSupportProfile && candidate.actorIDs.length === 4
  ));
  assert.ok(sourceFlight, "the ice movement fixture needs an authorized Caldari mining crew");
  const flight = structuredClone(sourceFlight);
  flight.flightID = "verification_ice_flight";
  const firstActorNumber = Math.max(...Object.keys(state.actors).map((actorID) => (
    Number(actorID.split("_").at(-1))
  ))) + 1;
  flight.actorIDs = [];
  const group = npcData.getNpcSpawnGroup(LIVING_UNIVERSE_GROUPS.minerIce);
  const profiles = group.entries.flatMap((entry) => (
    Array.from({ length: entry.count }, () => npcData.getNpcProfile(entry.profileID))
  ));
  assert.equal(profiles.length, sourceFlight.actorIDs.length);
  profiles.forEach((profile, index) => {
    const actor = structuredClone(state.actors[sourceFlight.actorIDs[index]]);
    actor.actorID = `living_actor_${String(firstActorNumber + index).padStart(4, "0")}`;
    actor.flightID = flight.flightID;
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    assert.equal(governance.role, actor.role, "ice fits must retain the crew's authored roles");
    Object.assign(actor, {
      profileID: profile.profileID, shipTypeID: profile.shipTypeID,
      doctrineID: governance.doctrineID, equipmentBand: governance.equipmentBand,
      miningProfile: governance.miningProfile || null,
      miningSupportProfile: governance.miningSupportProfile || null,
      pilotSkills: governance.pilotSkills || [], droneBay: governance.droneBay || [],
      survivabilityProfile: governance.survivabilityProfile || null,
      fallbackDoctrineID: null,
    });
    state.actors[actor.actorID] = actor;
    flight.actorIDs.push(actor.actorID);
  });
  flight.spawnGroupID = LIVING_UNIVERSE_GROUPS.minerIce;
  flight.routeID = "ice_halaima";
  flight.resourceFamily = "ice";
  const supportActor = flight.actorIDs.map((actorID) => state.actors[actorID])
    .find((actor) => actor.role === "mining_support");
  assert.equal(supportActor.miningSupportProfile.supportClass, "orca");
  flight.miningSupportProfile = supportActor.miningSupportProfile;
  state.flights[flight.flightID] = flight;
  assert.ok(Object.keys(state.actors).length <= state.populationSize,
    "the movement fixture must remain within its small population ceiling");
  return flight;
}

function runVerification() {
  if (spaceRuntime._tickHandle) {
    clearInterval(spaceRuntime._tickHandle);
  }
  const now = Date.now();
  // Use the current territory plan: legacy geography can place specialist
  // pilots at bases that cannot authorize their finite initial fit grant.
  const state = livingUniverseRuntime.plan.buildPopulationPlan(400, now);
  const iceFlight = prepareIceMovementFixture(state);
  for (const flight of Object.values(state.flights)) {
    flight.nextTransitionAtMs = now + 3_600_000;
  }
  livingUniverseRuntime._testing.setRuntimeStateForTest(state);
  // The suite shares one store, and genesis belongs to the population that
  // claimed it. Reset this disposable ledger so each fixture pilot draws a
  // finite initial fit even when another script already completed genesis.
  livingCorporationStock.getDefaultCorporationStockLedger(config).clear();
  const genesis = livingUniverseRuntime.machines.ensureCorporationStockGenesis(state, now);
  const ledger = livingCorporationStock.getDefaultCorporationStockLedger(config);
  assert.equal(genesis.granted, Object.keys(state.actors).length);
  assert.equal(genesis.issued, Object.keys(state.actors).length);
  assert.equal(genesis.deficits, 0);
  for (const actor of Object.values(state.actors)) {
    const employer = factionProductionOwners.getEmployer(actor.corporationID);
    if (employer) assert.equal(ledger.factionAccess.authorize(employer, actor.homeStationID), true,
      `${actor.actorID} has an unauthorized initial grant base`);
  }
  const touchedFlights = [];
  const touchedScenes = [];
  const results = {
    stationDeparture: false,
    naturalAlignment: false,
    gateArrival: false,
    observedVirtualCrossing: false,
    miningEffectBinding: false,
    npcEntityEffectBinding: false,
    miningDuty: false,
    miningHoldCustody: false,
  };

  const nativeNpcPresentation = {
    itemID: 980000000001,
    typeID: 21983,
    kind: "ship",
    nativeNpc: true,
    slimCategoryID: 11,
  };
  // The other native-NPC shape: a real player hull with real fitted guns,
  // presented as category 6. The client builds a PlayerShip for it and files
  // its turret sets under each fitted module's itemID, so its FX must bind to
  // the module the way a capsuleer's does. Alliance-war fleets are these.
  const nativeNpcPlayerHullPresentation = {
    itemID: 980050000150,
    typeID: 24688,
    kind: "ship",
    nativeNpc: true,
    categoryID: 6,
    slimCategoryID: 6,
    modules: [[980150000913, 3090, 27]],
  };
  const combatBinding = spaceRuntime._testing.resolveSpecialFxOptionsForEntityForTesting(
    nativeNpcPresentation.itemID,
    {
      moduleID: 980100000001,
      moduleTypeID: 10678,
      weaponFamily: "hybridTurret",
    },
    nativeNpcPresentation,
    "effects.HybridFired",
  );
  const miningBinding = spaceRuntime._testing.resolveSpecialFxOptionsForEntityForTesting(
    nativeNpcPresentation.itemID,
    {
      moduleID: 980100000001,
      moduleTypeID: 483,
      useFittedModuleSpecialFxBinding: true,
    },
    nativeNpcPresentation,
    "effects.Mining",
  );
  const boosterBinding = spaceRuntime._testing.resolveSpecialFxOptionsForEntityForTesting(
    nativeNpcPresentation.itemID,
    {
      moduleID: 980100000002,
      moduleTypeID: 10836,
    },
    nativeNpcPresentation,
    "effects.ShieldBoosting",
  );
  const assistanceBinding =
    spaceRuntime._testing.resolveSpecialFxOptionsForEntityForTesting(
      nativeNpcPresentation.itemID,
      {
        moduleID: 980100000003,
        moduleTypeID: 3586,
      },
      nativeNpcPresentation,
      "effects.ShieldTransfer",
    );
  const syntheticWarpScrambleEffect =
    spaceRuntime._testing.resolveGenericModuleActivationEffectForTesting(
      {
        itemID: 980000000001000,
        typeID: nativeNpcPresentation.typeID,
        npcSyntheticHullModule: true,
      },
      {
        typeID: nativeNpcPresentation.typeID,
      },
      "warpScrambleForEntity",
    );
  const playerHullTurretBinding =
    spaceRuntime._testing.resolveSpecialFxOptionsForEntityForTesting(
      nativeNpcPlayerHullPresentation.itemID,
      {
        moduleID: 980150000913,
        moduleTypeID: 3090,
        weaponFamily: "hybridTurret",
      },
      nativeNpcPlayerHullPresentation,
      "effects.ProjectileFired",
    );
  assert.equal(combatBinding.moduleID, nativeNpcPresentation.itemID);
  assert.equal(combatBinding.moduleTypeID, nativeNpcPresentation.typeID);
  // Never a bare int: turrets.StandardWeapon.__init__ does
  // `ABILITY_SLOT_ID_KEY in trigger.graphicInfo` and TypeErrors out of the
  // whole effect, which is how a fleet fires with no turrets and no tracers.
  assert.equal(combatBinding.graphicInfo, null);
  // A native NPC in a real player hull keeps the fitted module binding, or
  // `shipBall.modules.get(moduleID)` misses and no turret is ever drawn.
  assert.equal(playerHullTurretBinding.moduleID, 980150000913);
  assert.equal(playerHullTurretBinding.moduleTypeID, 3090);
  assert.equal(playerHullTurretBinding.graphicInfo, undefined);
  assert.equal(miningBinding.moduleID, 980100000001);
  assert.equal(miningBinding.moduleTypeID, 483);
  assert.equal(miningBinding.graphicInfo, undefined);
  assert.equal(boosterBinding.moduleID, nativeNpcPresentation.itemID);
  assert.equal(boosterBinding.moduleTypeID, nativeNpcPresentation.typeID);
  assert.equal(boosterBinding.graphicInfo, 395);
  assert.equal(assistanceBinding.moduleID, nativeNpcPresentation.itemID);
  assert.equal(assistanceBinding.moduleTypeID, nativeNpcPresentation.typeID);
  assert.equal(assistanceBinding.graphicInfo, 3586);

  // miningBinding above hands the flag in by hand, which is what let a broken
  // live path pass: every mining FX broadcast composes its options from
  // buildMiningSpecialFxTimingOptions, so the flag has to come from there.
  // Without it a Strip Miner activation goes out as moduleTypeID=<hull> with
  // the module type as a bare int in graphicInfo, and the V24 client raises
  // TypeError instead of drawing the beam.
  const miningTimingOptions =
    spaceRuntime._testing.buildMiningSpecialFxTimingOptionsForTesting(
      { miningEffect: true, durationMs: 45_000, startedAtMs: now },
      now,
      { includeElapsed: false },
    );
  assert.equal(miningTimingOptions.useFittedModuleSpecialFxBinding, true);
  assert.deepEqual(
    spaceRuntime._testing.buildMiningSpecialFxTimingOptionsForTesting(
      { miningEffect: false },
      now,
    ),
    {},
  );
  const stripMinerBinding =
    spaceRuntime._testing.resolveSpecialFxOptionsForEntityForTesting(
      nativeNpcPresentation.itemID,
      {
        moduleID: 980100000004,
        moduleTypeID: 17482,
        ...miningTimingOptions,
      },
      nativeNpcPresentation,
      "effects.Laser",
    );
  assert.equal(stripMinerBinding.moduleID, 980100000004);
  assert.equal(stripMinerBinding.moduleTypeID, 17482);
  assert.equal(stripMinerBinding.graphicInfo, undefined);
  results.miningEffectBinding = true;
  assert.equal(syntheticWarpScrambleEffect.name, "warpScrambleForEntity");
  assert.equal(syntheticWarpScrambleEffect.guid, "effects.WarpScramble");
  const entityEwarModules = npcEquipment.getNpcHostileModules({
    itemID: 980000000002,
    typeID: 94177,
    groupID: 446,
    categoryID: 11,
    kind: "ship",
    nativeNpc: true,
    fittedItems: [],
  });
  assert.ok(entityEwarModules.length >= 2);
  const entityEwarModuleIDs = entityEwarModules.map((entry) => entry.moduleItem.itemID);
  assert.equal(entityEwarModuleIDs.every(Number.isSafeInteger), true);
  assert.equal(new Set(entityEwarModuleIDs).size, entityEwarModuleIDs.length);
  for (const entry of entityEwarModules) {
    const resolvedEffect =
      spaceRuntime._testing.resolveGenericModuleActivationEffectForTesting(
        entry.moduleItem,
        entry.moduleItem,
        entry.effectName,
      );
    assert.ok(resolvedEffect);
    assert.notEqual(resolvedEffect.guid, "effects.Laser");
  }
  results.npcEntityEffectBinding = true;

  try {
    const departureFlight = Object.values(state.flights).find((flight) => (
      flight.family === "hauler" && flight.actorIDs.length === 3 &&
      flight.actorIDs.every((actorID) => state.actors[actorID].role === "hauler")
    ));
    assert.ok(departureFlight, "a three-hauler freight fleet must exist");
    departureFlight.routeID = "jita_maurasi";
    const departureRoute = livingUniverseRuntime.plan.getRouteDefinition(departureFlight.routeID);
    const jitaScene = spaceRuntime.ensureScene(30000142);
    assert.ok(jitaScene);
    attachObserver(jitaScene, "living-universe-departure-observer");
    touchedScenes.push([jitaScene, "living-universe-departure-observer"]);
    touchedFlights.push(departureFlight);
    // The distributed-origin population may have reached Jita from Maurasi.
    // This fixture specifically exercises a new outbound Jita departure.
    departureFlight.currentNodeIndex = 0;
    departureFlight.currentSystemID = 30000142;
    departureFlight.direction = 1;
    departureFlight.phase = livingUniverseRuntime.PHASE.DOCKED;
    departureFlight.nextTransitionAtMs = now;
    // A recorded pickup is a real reason to depart without cargo. This fixture
    // exercises formation movement, while freight admission is tested separately.
    departureFlight.freightReposition = { status: "enroute", targetStationID: departureRoute.endpointStationIDs[1],
      reason: "verification-pickup" };
    livingUniverseRuntime.machines.tickVirtual(
      spaceRuntime,
      departureRoute,
      departureFlight,
      now,
    );
    assert.equal(departureFlight.materialized, true, departureFlight.lastError);
    assert.equal(departureFlight.phase, livingUniverseRuntime.PHASE.STATION_DEPARTURE);
    // An empty pickup sails one freighter; the other two remain docked with
    // their issued fits. Check the sortie, not just the wing's roster size.
    assert.equal(departureFlight.entityIDs.length, 1);
    assert.deepEqual(departureFlight.entityIDs.map((entityID) => (
      jitaScene.getEntityByID(entityID).livingUniverseActorID
    )), departureFlight.actorIDs.slice(0, 1));
    for (const actorID of departureFlight.actorIDs.slice(1)) {
      assert.equal(state.actors[actorID].liveEntityID, 0,
        "an unused pickup freighter must remain docked");
    }
    for (const id of departureFlight.entityIDs) {
      const member = jitaScene.getEntityByID(id);
      assert.equal(member.npcEngagementPosture, member.npcRole === "escort" ? "responder" : "bystander");
    }
    const departureEntity = jitaScene.getEntityByID(departureFlight.leadEntityID);
    assert.ok(departureEntity);
    const departureActor = state.actors[departureFlight.actorIDs[0]];
    assert.equal(departureEntity.livingUniverseActorID, departureActor.actorID);
    assert.equal(departureEntity.corporationID, departureActor.corporationID);
    assert.equal(departureEntity.warFactionID, departureActor.factionID);
    assert.match(departureEntity.itemName, new RegExp(departureActor.corporationName));
    assert.equal(String(departureEntity.mode).toUpperCase(), "GOTO");
    results.stationDeparture = true;

    departureEntity.position = addVectors(
      departureFlight.poweredUndock.origin,
      scaleVector(departureEntity.direction, departureFlight.poweredUndock.clearanceMeters + 1_000),
    );
    departureFlight.nextTransitionAtMs = now;
    livingUniverseRuntime.machines.tickPhysical(
      spaceRuntime,
      departureRoute,
      departureFlight,
      now + 1_000,
    );
    assert.equal(departureFlight.phase, livingUniverseRuntime.PHASE.ALIGNING);
    assert.ok(departureFlight.warpPlan);
    for (const order of departureFlight.warpPlan.orders) {
      order.issueAtMs = now;
    }
    departureFlight.nextTransitionAtMs = now + 120_000;
    livingUniverseRuntime.machines.tickPhysical(
      spaceRuntime,
      departureRoute,
      departureFlight,
      now + 2_000,
    );
    assert.equal(departureFlight.phase, livingUniverseRuntime.PHASE.WARPING_TO_GATE);
    // EveJS 261028: the warp order waits in the scene's movement queue until the next Destiny tick.
    assert.ok(jitaScene.hasQueuedWarpOrder(departureEntity) || departureEntity.mode === "WARP");
    results.naturalAlignment = true;
    departureEntity.conditionState.armorDamage = 0.25;
    livingUniverseRuntime.machines.cleanupPhysicalFlight(departureFlight);
    // The production scheduler resets this counter once per server tick. This
    // verifier invokes two independent visibility slices synchronously, so
    // reset the test runtime between them when the live cap is one spawn batch.
    livingUniverseRuntime._testing.setRuntimeStateForTest(state);

    departureFlight.currentNodeIndex = 1;
    departureFlight.currentSystemID = 30000140;
    departureFlight.direction = 1;
    departureFlight.phase = livingUniverseRuntime.PHASE.VIRTUAL_TRANSIT;
    departureFlight.nextTransitionAtMs = now;
    const maurasiScene = spaceRuntime.ensureScene(30000140);
    attachObserver(maurasiScene, "living-universe-arrival-observer");
    touchedScenes.push([maurasiScene, "living-universe-arrival-observer"]);
    livingUniverseRuntime.machines.tickVirtual(
      spaceRuntime,
      departureRoute,
      departureFlight,
      now + 3_000,
    );
    assert.equal(
      departureFlight.materialized,
      true,
      `gate arrival failed: ${JSON.stringify({
        phase: departureFlight.phase,
        lastError: departureFlight.lastError,
        systemID: departureFlight.currentSystemID,
        canMaterialize: livingUniverseRuntime.machines.canMaterialize(departureFlight),
        physicalBudget: livingUniverseRuntime.getStatus().physicalBudget,
      })}`,
    );
    assert.equal(departureFlight.phase, livingUniverseRuntime.PHASE.GATE_ARRIVAL);
    assert.equal(departureFlight.entityIDs.length, 1);
    const arrivalEntity = maurasiScene.getEntityByID(departureFlight.leadEntityID);
    // EveJS 261028: an ingress is a queued warp order, then a Ball in mode WARP; there is no
    // sessionlessWarpIngress state.
    assert.ok(arrivalEntity &&
      (maurasiScene.hasQueuedWarpOrder(arrivalEntity) || arrivalEntity.mode === "WARP"));
    assert.equal(arrivalEntity.conditionState.armorDamage, 0.25,
      "virtualizing a surviving ship must not repair its armor");
    results.gateArrival = true;
    livingUniverseRuntime.machines.cleanupPhysicalFlight(departureFlight);

    const crossingFlight = Object.values(state.flights).find((flight) => (
      flight.family === "hauler" &&
      String(flight.logisticsProfile && flight.logisticsProfile.logisticsClass || "") === "secure"
    ));
    assert.ok(crossingFlight, "Jita-Tama crossing flight must exist");
    crossingFlight.routeID = "jita_tama";
    livingUniverseRuntime._testing.setRuntimeStateForTest(state);
    const crossingRoute = livingUniverseRuntime.plan.getRouteDefinition(crossingFlight.routeID);
    const niyabainenScene = spaceRuntime.ensureScene(30000143);
    attachObserver(niyabainenScene, "living-universe-crossing-observer");
    touchedScenes.push([niyabainenScene, "living-universe-crossing-observer"]);
    touchedFlights.push(crossingFlight);
    crossingFlight.currentNodeIndex = 1;
    crossingFlight.currentSystemID = 30000143;
    crossingFlight.direction = 1;
    crossingFlight.phase = livingUniverseRuntime.PHASE.VIRTUAL_CROSSING;
    crossingFlight.nextTransitionAtMs = now + 120_000;
    livingUniverseRuntime.machines.tickVirtual(
      spaceRuntime,
      crossingRoute,
      crossingFlight,
      now + 4_000,
    );
    assert.equal(crossingFlight.materialized, true);
    assert.equal(crossingFlight.phase, livingUniverseRuntime.PHASE.GATE_ARRIVAL);
    assert.ok(niyabainenScene.getEntityByID(crossingFlight.leadEntityID));
    results.observedVirtualCrossing = true;
    livingUniverseRuntime.machines.cleanupPhysicalFlight(crossingFlight);

    const minerFlight = Object.values(state.flights).find((flight) => (
      flight.family === "miner" &&
      flight.miningSupportProfile &&
      flight.resourceFamily === "ore" &&
      flight.riskBand === "highsec"
    ));
    assert.ok(minerFlight, "a supported high-security mining flight must exist");
    // Production resets the materialization budget every one-second scheduler
    // tick. This isolated verifier advances three separate lifecycle moments
    // synchronously, so start a fresh scheduler budget for mining duty.
    livingUniverseRuntime._testing.setRuntimeStateForTest(state);
    const minerRoute = livingUniverseRuntime.plan.getRouteDefinition(minerFlight.routeID);
    const miningScene = spaceRuntime.ensureScene(minerRoute.systemID);
    attachObserver(miningScene, "living-universe-mining-observer");
    touchedScenes.push([miningScene, "living-universe-mining-observer"]);
    const originalMiningBroadcastAddBalls = miningScene.broadcastAddBalls.bind(miningScene);
    const broadcastMiningMovementByEntityID = new Map();
    miningScene.broadcastAddBalls = (entities, ...args) => {
      for (const entity of Array.isArray(entities) ? entities : []) {
        broadcastMiningMovementByEntityID.set(entity.itemID, cloneMovementState(entity));
      }
      return originalMiningBroadcastAddBalls(entities, ...args);
    };
    touchedFlights.push(minerFlight);
    minerFlight.phase = livingUniverseRuntime.PHASE.DUTY;
    minerFlight.currentNodeIndex = 0;
    minerFlight.currentSystemID = minerRoute.systemID;
    minerFlight.nextTransitionAtMs = now + 300_000;
    livingUniverseRuntime.machines.tickVirtual(
      spaceRuntime,
      minerRoute,
      minerFlight,
      now + 4_000,
    );
    assert.equal(minerFlight.materialized, true);
    assert.equal(minerFlight.phase, livingUniverseRuntime.PHASE.DUTY_LIVE);
    assert.equal(minerFlight.entityIDs.length, 4);
    const registeredFleet = miningNpcOperations.getMiningFleetsForSystem(minerRoute.systemID).find(
      (fleet) => fleet.fleetID === minerFlight.miningFleetID,
    );
    assert.ok(registeredFleet, "materialized miner wing must register with the real mining runtime");
    const miningAnchor = miningScene.getEntityByID(registeredFleet.activeAsteroidID);
    assert.ok(miningAnchor && miningAnchor.kind === "asteroid",
      "a mining wing must arrive at a real rock");
    assert.equal(Number(miningAnchor.beltID), Number(minerFlight.miningManifest.beltID));
    for (const entityID of minerFlight.entityIDs) {
      const entity = miningScene.getEntityByID(entityID);
      assert.ok(entity, `materialized mining entity ${entityID} must exist`);
      assert.deepEqual(
        broadcastMiningMovementByEntityID.get(entityID),
        cloneMovementState(entity),
        "mining ships must not change authoritative movement state after AddBalls",
      );
      assert.equal(String(entity.mode).toUpperCase(), "STOP");
      assert.equal(Number(entity.targetEntityID), Number(miningAnchor.itemID));
    }
    miningScene.broadcastAddBalls = originalMiningBroadcastAddBalls;
    const expectedMinerEntityIDs = minerFlight.actorIDs
      .map((actorID) => state.actors[actorID])
      .filter((actor) => actor.role === "miner")
      .map((actor) => actor.liveEntityID);
    assert.deepEqual(registeredFleet.minerEntityIDs, expectedMinerEntityIDs);
    assert.equal(expectedMinerEntityIDs.length, 3);
    assert.equal(registeredFleet.onGridSupport, false,
      "LU miners retain their own ore; the command ship boosts without hauling jetcans");
    assert.equal(registeredFleet.haulerEntityIDs.length, 1);
    assert.ok(expectedMinerEntityIDs.every((entityID) => {
      const entity = miningScene.getEntityByID(entityID);
      return entity && entity.npcMiningSupportBonus &&
        entity.npcMiningSupportBonus.sourceEntityID > 0;
    }), "materialized miners must receive their authored command-ship support bonus");
    const supportEntity = miningScene.getEntityByID(registeredFleet.haulerEntityIDs[0]);
    assert.ok(supportEntity, "supported mining flight must materialize its command ship");
    assert.ok(
      supportEntity.fittedItems.some((moduleItem) => Number(moduleItem.typeID) === 24348),
      "mining command ship must fit a Small Tractor Beam I",
    );
    const cargoMiner = miningScene.getEntityByID(expectedMinerEntityIDs[0]);
    // Fill against the *entity's* skilled hold.
    // `getNpcCargoCapacityM3ForTypeID` without a skill map returns
    // the literal SDE base by contract, and this hull's authored skills lift
    // its ore hold above that -- so filling to the base left the miner reading
    // not-full.
    const cargoQuantity = Math.ceil(
      miningNpcOperations.getNpcCargoCapacityM3(cargoMiner, 35_000) /
      0.1,
    );
    miningNpcOperations.appendNpcMiningCargo(cargoMiner, 1230, cargoQuantity);
    const supportHooks = {
      buildNpcPseudoSession(entity) {
        return {
          characterID: Number(entity.pilotCharacterID || entity.characterID || 0),
          corporationID: Number(entity.corporationID || 0),
          allianceID: Number(entity.allianceID || 0),
          _space: {
            systemID: Number(entity.systemID || 0),
            shipID: Number(entity.itemID || 0),
          },
        };
      },
    };
    miningNpcOperations._testing.processOnGridMiningSupport(
      miningScene,
      registeredFleet,
      now + 6_000,
      supportHooks,
    );
    // Stationary LU mining keeps ore in each pilot's hold. The generic
    // support-hauling path must neither jettison nor transfer that custody.
    assert.equal(registeredFleet.jetcansCreated, 0);
    assert.equal(registeredFleet.jetcansCollected, 0);
    assert.equal(Object.keys(registeredFleet.jetcanRecordsByID).length, 0);
    assert.equal(miningNpcOperations.getNpcOreCargoSummary(cargoMiner).quantity, cargoQuantity);
    assert.equal(miningNpcOperations.getNpcOreCargoSummary(supportEntity).quantity, 0);
    const expectedHolds = minerFlight.actorIDs.map((actorID) => {
      const actor = state.actors[actorID];
      return actor.liveEntityID === cargoMiner.itemID ? [[1230, cargoQuantity]] : [];
    });
    livingUniverseRuntime.machines.capturePhysicalMiningCargo(
      spaceRuntime, minerRoute, minerFlight, now + 6_000,
    );
    assert.deepEqual(minerFlight.actorIDs.map((actorID) => (
      livingUniverseRuntime.machines.getActorMiningHold(state.actors[actorID])
        .map((entry) => [entry.typeID, entry.quantity])
    )), expectedHolds, "a physical handoff must preserve each pilot's own hold");
    assert.deepEqual(minerFlight.miningManifest.ore.map((entry) => [entry.typeID, entry.quantity]),
      [[1230, cargoQuantity]], "the manifest must count the retained ore exactly once");
    results.miningHoldCustody = true;
    results.miningDuty = true;
    livingUniverseRuntime.machines.cleanupPhysicalFlight(minerFlight);

    livingUniverseRuntime._testing.setRuntimeStateForTest(state);
    const iceRoute = livingUniverseRuntime.plan.getRouteDefinition(iceFlight.routeID);
    const iceScene = spaceRuntime.ensureScene(iceRoute.systemID);
    attachObserver(iceScene, "living-universe-ice-observer");
    touchedScenes.push([iceScene, "living-universe-ice-observer"]);
    const iceSiteReconcile = spaceRuntime.reconcileUniverseSitesForAwakeScene(iceScene, {
      synchronousUniverseSiteReconcile: true,
      force: true,
      nowMs: now + 5_000,
    });
    assert.equal(iceSiteReconcile.success, true);
    touchedFlights.push(iceFlight);
    iceFlight.phase = livingUniverseRuntime.PHASE.DUTY;
    iceFlight.currentNodeIndex = 0;
    iceFlight.currentSystemID = iceRoute.systemID;
    for (const actorID of iceFlight.actorIDs) {
      state.actors[actorID].currentSystemID = iceRoute.systemID;
    }
    iceFlight.nextTransitionAtMs = now + 300_000;
    livingUniverseRuntime.machines.tickVirtual(
      spaceRuntime,
      iceRoute,
      iceFlight,
      now + 5_000,
    );
    assert.equal(
      iceFlight.materialized,
      true,
      `ice flight did not materialize: ${iceFlight.lastError || "unknown"}; anchor=${Boolean(iceScene.getEntityByID(iceRoute.dutyAnchorID))}`,
    );
    assert.equal(iceFlight.phase, livingUniverseRuntime.PHASE.DUTY_LIVE);
    assert.ok(iceScene.getEntityByID(iceRoute.dutyAnchorID), "generated ice-site anchor is missing");
    assert.ok(
      iceScene.staticEntities.filter((entity) => entity.miningYieldKind === "ice").length >= 12,
      "Halaima must materialize its deterministic White Glaze field",
    );
    const iceFleet = miningNpcOperations.getMiningFleetsForSystem(iceRoute.systemID).find(
      (fleet) => fleet.fleetID === iceFlight.miningFleetID,
    );
    assert.ok(iceFleet, "materialized ice wing must register with the real mining runtime");
    assert.equal(iceFleet.minerEntityIDs.length, 3);
    assert.ok(iceFleet.minerEntityIDs.every((entityID) => (
      iceScene.getEntityByID(entityID).npcMiningSupportBonus.supportClass === "orca"
    )));
    results.iceDuty = true;
    livingUniverseRuntime.machines.cleanupPhysicalFlight(iceFlight);

    return {
      success: true,
      ...results,
      departureEntityCount: 1,
      freightRosterCount: departureFlight.actorIDs.length,
      miningEntityCount: minerFlight.actorIDs.length,
      iceEntityCount: iceFlight.actorIDs.length,
    };
  } finally {
    for (const flight of touchedFlights) {
      if (flight.materialized) {
        livingUniverseRuntime.machines.cleanupPhysicalFlight(flight);
      }
    }
    for (const [scene, key] of touchedScenes) {
      scene.sessions.delete(key);
    }
  }
}

if (require.main === module) {
  console.log(JSON.stringify(runVerification(), null, 2));
}

module.exports = {
  runVerification,
};
