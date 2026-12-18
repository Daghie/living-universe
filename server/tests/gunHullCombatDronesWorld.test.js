"use strict";
// Frozen gun-hull drone spec, W1/W1b. Adapted from the LU Fights D1 row helper;
// actor bays come solely from the fresh plan and normal stock genesis.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
const ANGEL = 500011;
const DRAMIEL_DOCTRINES = new Set(fs.readFileSync(path.join(__dirname,
  "fixtures/gunHullDrones/FITS-drones-for-gun-hulls-20261103.csv"), "utf8").trim().split(/\r?\n/)
  .slice(1).map(line => line.split(",")).filter(row => row[2] === "Dramiel").map(row => row[1]));

// TO 65c81e8a d1-result 3(i): in A3 T-ESC and A4 early employer departure (and R-STAY, which uses the same attacker
// helper and failed its same assert once in d3) the attacker gets ONE turret cycle before the employer leaves, and
// that cycle's hit is a single roll from the process-wide common/random source (laserTurrets.js:96-156), seeded from the
// clock. Unseeded, the roll can miss and the row never sees the attacker's real damage. These rows seed that same source
// through its existing seam (as helpers/livingEngagementTimingWorld.js:39 does), right before the attacker starts. No
// hit, miss or damage is stubbed and no assert changes. Disclosed: each row proves the timing for this one seeded roll,
// not across rolls.
const ATTACKER_ROLL_SEED = "b21-gunhull-attacker-first-cycle";
function seedAttackerRoll(t) {
  const random = require("../src/common/random");
  const previous = random.getRandomSeed();
  random.setRandomSeed(ATTACKER_ROLL_SEED);
  t.after(() => random.setRandomSeed(previous));
}

function stageAngelWing(t, clock, { legacyEmptyBay = false } = {}) {
  const space = require("../src/space/runtime");
  const npc = require("../src/space/npc/npcService");
  const drones = require("../src/services/drone/droneRuntime");
  const ops = require("../src/services/mining/miningNpcOperations");
  const fightLoss = require("../src/space/combat/fightLossRecord");
  const hostility = require("../src/services/character/factionHostilityRuntime");
  hostility._reset();
  t.after(() => hostility._reset());
  t.mock.method(Date, "now", () => clock.now);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space,
    // Pair the wing at the fixture's fixed clock before advancing combat.
    config: { miningMissionsEnabled: true, livingUniversePirateMiningSliceMs: 0 },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [], getPirateMiningShortfalls: () => [],
    },
  });
  const state = universe.plan.buildPopulationPlan(1000, clock.now);
  const pairs = Object.values(state.flights).filter(f => f.homeFactionID === ANGEL && f.pirateMining?.resource === "moon")
    .map(miner => [miner, Object.values(state.flights).find(f => f.pirateMiningEscort &&
      f.homeCorporationID === miner.homeCorporationID && f.currentSystemID === miner.currentSystemID)])
    .filter(([, escort]) => escort);
  assert.ok(pairs.length, "the real population has an Angel mining wing with its own escort");
  const [miner, escort] = pairs[0];
  // This legacy-plan helper normally seats generic Merlins. Select the frozen
  // regional Dramiel profile before stock genesis, preserving the planned crew,
  // employer and route. Its entire bay/skills come from the authored catalog.
  const doctrineID = "regional_angels_piratestandard_1_v1";
  const doctrine = require("../src/space/npc/governance/regionalTrafficDoctrineCatalog")
    .getRegionalTrafficDoctrines().find(d => d.doctrineID === doctrineID);
  const profileID = require(root + "ambientTrafficNpcCatalog").getLivingProfileID(doctrineID);
  for (const id of escort.actorIDs) Object.assign(state.actors[id], {
    doctrineID, profileID, shipTypeID: doctrine.shipTypeID, equipmentBand: doctrine.equipmentBand,
    droneBay: legacyEmptyBay ? [] : structuredClone(doctrine.droneBay), pilotSkills: structuredClone(doctrine.pilotSkills),
  });
  state.flights = Object.fromEntries([miner, escort].map(f => [f.flightID, f]));
  const actorIDs = new Set([miner, escort].flatMap(f => f.actorIDs));
  state.actors = Object.fromEntries(Object.entries(state.actors).filter(([id]) => actorIDs.has(id)));
  universe._testing.setRuntimeStateForTest(state, clock.now);
  const stock = universe.machines.getCorporationStockLedger();
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, clock.now).deficits, 0);
  universe.expeditions.dispatchPirates(clock.now);
  assert.equal(miner.lowsecExpedition?.escortFlightID, escort.flightID,
    "the native dispatcher pairs the Angel mining wing with its escort");
  const step = () => {
    clock.now += 60_000;
    for (const f of [miner, escort]) {
      for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= clock.now && i < 64; i++) {
        require(root + "livingTerritorialPopulation").runFlight(state, f,
          universe.plan.getRouteDefinition(f.routeID), require("../src/space/worldData"),
          f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
      }
    }
    universe.expeditions.tick(clock.now);
  };
  for (let i = 0; miner.lowsecExpedition.status !== "mining" && i < 1000; i++) step();
  assert.equal(miner.lowsecExpedition.status, "mining", JSON.stringify(miner.lowsecExpedition));
  const priorScene = space.scenes.get(miner.currentSystemID);
  if (priorScene) {
    assert.equal(priorScene.sessions.size, 0, "the previous fixture released its sessions");
    const disposed = space.disposeScene(priorScene.systemID, { refreshStargates: false });
    assert.equal(disposed.success, true, disposed.errorMsg);
  }
  const scene = space.ensureScene(miner.currentSystemID);
  t.mock.method(scene, "getCurrentSimTimeMs", () => clock.now);
  scene.sessions.set(920000999, { characterID: 920000999 });
  t.mock.method(scene, "broadcastAddBalls", () => {});
  t.after(() => {
    scene.sessions.clear();
    for (const f of [miner, escort]) for (const id of f.entityIDs || []) {
      drones.cleanupManagedTransientNpcDroneFlightsForController(scene, id,
        { nowMs: clock.now, reason: "gun-hull-test-cleanup", forgetStock: true });
    }
    for (const f of [miner, escort]) universe.machines.cleanupPhysicalFlight(f);
    fightLoss._testing.stopSweepTimer();
  });
  step(); step();
  assert.equal(miner.materialized, true, "the passive pilot brings the miner onto the grid");
  assert.equal(escort.materialized, true, "the passive pilot brings its escort onto the grid");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const rifter = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === "Rifter" && x.published);
  const victim = scene.getEntityByID(miner.entityIDs[0]);
  const player = space._testing.buildShipEntityForTesting({ characterID: 920000999, corporationID: 1000035 }, {
    itemID: 9988400012777, typeID: rifter.typeID, groupID: rifter.groupID, categoryID: 6,
    spaceState: { position: { ...victim.position, x: victim.position.x + 8000 }, mode: "STOP" }, radius: 50 },
  miner.currentSystemID);
  player.session = { characterID: 920000999 };
  scene.dynamicEntities.set(player.itemID, player);
  scene.sessions.set(920000999, { characterID: 920000999, _space: { shipID: player.itemID } });
  t.after(() => scene.dynamicEntities.delete(player.itemID));
  // Every drone wing the sweep puts into space, with what it was sent at.
  const launches = [];
  const nativeOrders = [], seenNativeOrders = new Set();
  const nativeClients = [], nativeReplacements = [];
  const nativeStayVisits = [], nativeStayCancels = [];
  const timingOwner = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
  const cancel = timingOwner.cancel;
  t.mock.method(timingOwner, "cancel", function (controller, ...args) {
    const before = timingOwner.inspect(controller);
    const result = cancel.call(this, controller, ...args);
    const after = timingOwner.inspect(controller);
    if (before?.nativeStayStage === 1 && after?.nativeStayStage >= 2 && nativeStayCancels.length < 12) {
      nativeStayCancels.push({ atMs: clock.now, hullID: before.entityID,
        rawOrder: controller.manualOrder?.type, rawUUID: controller.manualOrder?.orderID,
        targetBefore: before.targetID, commandBefore: before.commandID,
        frames: new Error().stack.split("\n").filter(frame => frame.includes("/src/")).slice(0, 4)
          .map(frame => frame.replace(/.*\/server\//, "")) });
    }
    return result;
  });
  const nativeOwner = require("../src/_secondary/capsuleerRecovery/nativeOwners")
    .get(scene.getEntityByID(escort.entityIDs[0]));
  if (typeof nativeOwner?.engagementDefenseClient === "function") {
    const lookup = nativeOwner.engagementDefenseClient;
    t.mock.method(nativeOwner, "engagementDefenseClient", function (s, hull, target, ownerID) {
      const result = lookup.call(this, s, hull, target, ownerID);
      if (hull.itemID === escort.entityIDs[0] && nativeClients.length < 12) {
        nativeClients.push({ atMs: clock.now, ownerID, clientID: result?.itemID || 0,
          guardFlight: hull.livingUniverseFlightID, minerFlight: miner.flightID,
          guardOperation: { owner: escort.lowsecExpedition?.ownerID,
            escort: escort.lowsecExpedition?.escortFlightID,
            miner: escort.lowsecExpedition?.minerFlightID, status: escort.lowsecExpedition?.status },
          minerOperation: { owner: miner.lowsecExpedition?.ownerID, escort: miner.lowsecExpedition?.escortFlightID },
          clients: miner.entityIDs.map(id => { const e = s.getEntityByID(id);
            return { id, mode: e?.mode, pending: Boolean(e?.pendingWarp),
              command: e?.warpState?.nativeWarpCommand,
              active: require("../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp(e) }; }) });
      }
      return result;
    });
  }
  if (typeof nativeOwner?.engagementDefenseClientID === "function") {
    const lookup = nativeOwner.engagementDefenseClientID;
    t.mock.method(nativeOwner, "engagementDefenseClientID", function (scene, hull, target, controller, record, now) {
      const stageBefore = record.nativeStayStage;
      const result = lookup.call(this, scene, hull, target, controller, record, now);
      if (hull.itemID === escort.entityIDs[0] && nativeStayVisits.length < 12) {
        nativeStayVisits.push({ atMs: clock.now, now, sceneSimTimeMs: scene.simTimeMs,
          sceneWallclockAtMs: scene.lastWallclockTickAt, hullID: hull.itemID,
          targetID: target?.itemID, result, stageBefore, stageAfter: record.nativeStayStage,
          rawOrder: controller.manualOrder?.type, rawUUID: controller.manualOrder?.orderID,
          nativeUUID: record.nativeCommandID, phase: record.droneAtMs,
          targetPresent: Boolean(target && scene.getEntityByID(target.itemID) === target),
          targetDead: Boolean(target?.destroyed || target?.destroying),
          hullPending: Boolean(hull.pendingWarp), hullWarp: Boolean(hull.warpState),
          c1Fight: hull.c1Fight, combatEscape: hull.combatEscape,
          c1Leaving: hull.c1Leaving, flightEscapeUntilMs: hull.flightEscapeUntilMs,
          hullBubble: hull.bubbleID, targetBubble: target?.bubbleID });
      }
      return result;
    });
  }
  // Observation only: preserve every actual native call, result and fixture
  // input. Both public NPC export objects may be used by native producers.
  for (const api of new Set([npc, require("../src/space/npc")])) {
    const issue = api.issueManualOrder;
    t.mock.method(api, "issueManualOrder", function (id, order, ...args) {
      const before = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming
        .inspect(npc.getControllerByEntityID(id));
      const result = issue.call(this, id, order, ...args);
      if (escort.entityIDs.includes(Number(id)) && seenNativeOrders.size &&
          (order?.type === "follow" || order?.type === "resume") && nativeReplacements.length < 12) {
        const hull = scene.getEntityByID(id), target = hull && scene.getEntityByID(before?.nativeTargetID);
        nativeReplacements.push({ atMs: clock.now, hullID: Number(id), order, resultID: result?.orderID,
          beforeStage: before?.nativeStayStage, beforeUUID: before?.nativeCommandID,
          beforeOrder: before?.commandID, targetPresent: Boolean(target), targetDead: Boolean(target?.destroyed || target?.destroying),
          parentBubble: hull?.bubbleID, targetBubble: target?.bubbleID,
          targetDistance: hull?.position && target?.position ? Math.hypot(hull.position.x-target.position.x,
            hull.position.y-target.position.y, hull.position.z-target.position.z) : null,
          frames: new Error().stack.split("\n").filter(frame => frame.includes("/src/")).slice(0, 5)
            .map(frame => frame.replace(/.*\/server\//, "")) });
      }
      if (escort.entityIDs.includes(Number(id)) && order?.type === "attack" && nativeOrders.length < 18) {
        const controller = npc.getControllerByEntityID(id);
        const currentID = controller?.manualOrder?.orderID;
        if (currentID && !seenNativeOrders.has(currentID)) {
          seenNativeOrders.add(currentID);
          const record = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming.inspect(controller);
          const frames = new Error().stack.split("\n").filter(frame => frame.includes("/src/") &&
            !/npcService\.js|npcBehaviorLoop\.js|npc\/index\.js/.test(frame)).slice(0, 3)
            .map(frame => frame.replace(/.*\/server\//, ""));
          nativeOrders.push({ atMs: clock.now, hullID: Number(id), targetID: order.targetID,
            currentID, resultID: result?.orderID, receiptAtSetterReturn: record?.nativeCommandID,
            type: controller?.manualOrder?.type, movementMode: controller?.manualOrder?.movementMode,
            orbitDistanceMeters: controller?.manualOrder?.orbitDistanceMeters,
            keepLock: controller?.manualOrder?.keepLock, frames });
        }
      }
      return result;
    });
  }
  const timingGates = new Map();
  const prepare = drones.prepareLivingDroneOpening;
  if (typeof prepare === "function") t.mock.method(drones, "prepareLivingDroneOpening", function (s, hull, target, now, ...rest) {
    const gate = prepare.call(this, s, hull, target, now, ...rest);
    if (escort.entityIDs.includes(hull.itemID)) {
      const controller = npc.getControllerByEntityID(hull.itemID);
      const old = timingGates.get(hull.itemID);
      const clientLead = s.getEntityByID(miner.leadEntityID);
      const intent = require("../src/space/npc/npcOrders").resolveOrderIntent(controller?.manualOrder);
      const firstVisits = old?.firstVisits || [];
      if (firstVisits.length < 6) firstVisits.push({ atMs: clock.now,
        followDefense: gate.followDefense, ready: gate.ready, phase: gate.record?.droneAtMs,
        rawOrderID: controller?.manualOrder?.orderID, nativeReceipt: gate.record?.nativeCommandID,
        intentKind: intent.kind, lanes: intent.lanes,
        clientMode: clientLead?.mode, clientWarp: Boolean(clientLead?.pendingWarp || clientLead?.warpState),
        clientMaterialized: miner.materialized, clientLeadID: miner.leadEntityID });
      timingGates.set(hull.itemID, { count: (old?.count || 0) + 1, atMs: clock.now,
        firstVisits,
        targetID: target?.itemID, targetNative: target?.nativeNpc, ready: gate.ready,
        record: Boolean(gate.record), followDefense: gate.followDefense,
        order: controller?.manualOrder?.type,
        rawOrderID: controller?.manualOrder?.orderID,
        rawMovement: controller?.manualOrder?.movementMode,
        rawOrbit: controller?.manualOrder?.orbitDistanceMeters,
        nativeReceipt: gate.record?.nativeCommandID,
        nativeClientFlight: gate.record?.nativeClientFlightID,
        nativeClientProjection: gate.record?.nativeClientProjectionID,
        nativeOwner: gate.record?.nativeOwnerID,
        clientLeadID: miner.leadEntityID, clientMaterialized: miner.materialized,
        clientMode: s.getEntityByID(miner.leadEntityID)?.mode,
        clientWarp: Boolean(s.getEntityByID(miner.leadEntityID)?.pendingWarp || s.getEntityByID(miner.leadEntityID)?.warpState),
        parentOwner: Boolean(require("../src/_secondary/capsuleerRecovery/nativeOwners").get(hull)),
        sameClientOwner: Boolean(clientLead) &&
          require("../src/_secondary/capsuleerRecovery/nativeOwners").get(hull) ===
          require("../src/_secondary/capsuleerRecovery/nativeOwners").get(clientLead),
        interaction: require("../src/space/destiny/identity/interactionScope").canEntitiesInteractLocally(hull, target),
        // Passive flags only: escapeDropsTarget can end native C1 state or walk the wing.
        c1Fight: hull.c1Fight, combatEscape: hull.combatEscape,
        c1Leaving: hull.c1Leaving, flightEscapeUntilMs: hull.flightEscapeUntilMs,
        parentWarp: Boolean(hull.pendingWarp || hull.warpState),
        phase: gate.record?.droneAtMs, episodeTarget: gate.record?.targetID });
    }
    return gate;
  });
  const peak = { drones: 0, entities: 0, reservedGlobal: 0, reservedSystem: 0 };
  const spawn = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", (s, controller, target, entries, options) => {
    const result = spawn(s, controller, target, entries, options);
    launches.push({ controllerID: controller?.itemID, targetID: target?.itemID,
      targetFlightID: target?.livingUniverseFlightID || null, success: result?.success === true,
      droneTypes: (result?.droneEntityIDs || []).map(id => s.getEntityByID(id)?.typeID),
      droneEntityIDs: result?.droneEntityIDs || [], ...(result?.errorMsg ? { errorMsg: result.errorMsg } : {}) });
    return result;
  });
  const losses = [];
  const recordLoss = fightLoss.recordCombatLoss;
  t.mock.method(fightLoss, "recordCombatLoss", loss => { losses.push(loss); return recordLoss(loss); });
  const tick = () => {
    clock.now += 1000;
    universe.expeditions.tick(clock.now);
    ops.tickScene(scene, clock.now, { autoMineEnabled: true });
    require("../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(scene,
      [...miner.entityIDs, ...escort.entityIDs], clock.now);
    universe.machines.syncFlightDroneEngagement(space, clock.now);
    drones.tickScene(scene, clock.now);
    scene.tick(clock.now);
    const entities = scene.getDynamicEntities();
    const budget = require("../src/space/npc/npcPhysicalBudget").getStatus();
    peak.entities = Math.max(peak.entities, entities.length);
    peak.drones = Math.max(peak.drones, entities.filter(e => e.kind === "drone").length);
    peak.reservedGlobal = Math.max(peak.reservedGlobal, budget.reservedShips);
    peak.reservedSystem = Math.max(peak.reservedSystem, budget.reservedBySystem[miner.currentSystemID] || 0);
  };
  return { space, npc, universe, state, miner, escort, scene, launches, losses, tick, player, peak, timingGates, nativeOrders, nativeClients, nativeStayVisits, nativeStayCancels, nativeReplacements };
}

function freshDramiels(w) {
  return w.escort.actorIDs.map(id => w.state.actors[id]).filter(a => DRAMIEL_DOCTRINES.has(a.doctrineID));
}
function expectArmedDramiels(w) {
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const actors = freshDramiels(w);
  assert.ok(actors.length, "the actual escort has a frozen-list Dramiel");
  for (const actor of actors) {
    assert.deepEqual(actor.droneBay.map(({ typeID, quantity }) => ({ typeID, quantity })),
      [{ typeID: itemTypeIDByName("Warrior I"), quantity: 3 }],
      `${actor.doctrineID} carries its three stock-issued Warrior I`);
    const issue = w.universe.machines.getCorporationStockLedger().deployments
      .getIssue(actor.corporationID, actor.stockReservationID);
    assert.equal(issue.items.find(i => i.typeID === itemTypeIDByName("Warrior I"))?.quantity, 3);
  }
}
function evidence(w, clock, startedAt) {
  return { elapsedMs: clock.now - startedAt, sceneSimTimeMs: w.scene.simTimeMs,
    sceneWallclockAtMs: w.scene.lastWallclockTickAt, fixtureClockMs: clock.now,
    dramiels: freshDramiels(w).map(a => ({ actorID: a.actorID, doctrineID: a.doctrineID,
      droneBay: a.droneBay, stockDrawn: a.stockDrawn, token: a.stockReservationID })),
    minerEntityIDs: w.miner.entityIDs, escortEntityIDs: w.escort.entityIDs,
    timing: w.escort.entityIDs.map(id => {
      const hull = w.scene.getEntityByID(id), controller = w.npc.getControllerByEntityID(id);
      return { id, targetID: controller?.currentTargetID, preferredTargetID: controller?.preferredTargetID,
        order: controller?.manualOrder, locks: w.scene.getTargetsForEntity(hull),
        pending: w.scene.getSortedPendingTargetLocks(hull), role: hull.npcRole,
        escape: hull.combatEscape, fight: hull.c1Fight, mode: hull.mode,
        surfaceDistance: w.scene.getEntitySurfaceDistance(hull, w.player),
        opening: fs.existsSync(path.join(__dirname, "../src/_secondary/livingCombatPilots/engagementTiming.js"))
          ? require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming.inspect(controller) : null };
    }),
    timingGates: [...w.timingGates.values()], nativeOrders: w.nativeOrders, nativeClients: w.nativeClients,
    nativeStayVisits: w.nativeStayVisits, nativeStayCancels: w.nativeStayCancels, nativeReplacements: w.nativeReplacements,
    peak: w.peak, budget: require("../src/space/npc/npcPhysicalBudget").getStatus(),
    escortFollowTargets: w.escort.entityIDs.map(id => w.npc.getControllerByEntityID(id)?.manualOrder)
      .filter(o => o?.type === "follow").map(o => o.targetID), launches: w.launches };
}

test("W1: a fresh Dramiel escort launches its stock-issued Warrior I at an NPC attacking its client", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const victim = w.scene.getEntityByID(w.miner.entityIDs[0]);
  const attacker = require("./helpers/nativeDroneDefenseAttacker")(t, w, clock, victim);
  const { hostile } = attacker;
  attacker.start();
  const startedAt = clock.now;
  for (let second = 0; second < 30; second++) attacker.tick();
  attacker.proveDamage();
  const launched = w.launches.filter(row => row.success && w.escort.entityIDs.includes(row.controllerID) && row.targetID === hostile.itemID);
  console.log("GUNHULL_W1_NPC_EVIDENCE", JSON.stringify(evidence(w, clock, startedAt)));
  assert.ok(launched.length > 0, "a fresh Dramiel launches its Warrior I against the attacker");
  const warrior = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Warrior I");
  assert.ok(launched.every(row => row.droneTypes.length === 3 && row.droneTypes.every(id => id === warrior)));
  expectArmedDramiels(w);
});

test("A3 T-ESC: an actual employer-defense grant cannot be inherited by an ordinary same-hostile command", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const victim = w.scene.getEntityByID(w.miner.entityIDs[0]);
  const attacker = require("./helpers/nativeDroneDefenseAttacker")(t, w, clock, victim);
  seedAttackerRoll(t);
  attacker.start();
  for (let tick = 0; tick < 30 && !w.launches.some(row => row.success); tick++) attacker.tick();
  attacker.proveDamage();
  const launch = w.launches.find(row => row.success);
  assert.ok(launch, "a real native employer-defense wing is already out");
  const hull = w.scene.getEntityByID(launch.controllerID);
  const controller = w.npc.getControllerByEntityID(hull.itemID);
  const timing = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
  assert.equal(timing.inspect(controller).followDefense, true);
  assert.equal(w.scene.getTargetsForEntity(hull).includes(attacker.hostile.itemID), false,
    "the demonstrated native grant preceded its real parent lock");
  assert.equal(w.npc.issueManualOrder(hull.itemID, { type: "attack", targetID: attacker.hostile.itemID,
    movementMode: "stop" }).success, true);
  const gate = require("../src/services/drone/droneRuntime").prepareLivingDroneOpening(
    w.scene, hull, attacker.hostile, clock.now);
  assert.equal(gate.ready, false);
  assert.equal(gate.record.followDefense, false);
  assert.equal(gate.record.completed & 8, 0);
  const actor = w.state.actors[hull.livingUniverseActorID];
  const stockBefore = JSON.stringify(actor.droneBay);
  const result = require("../src/services/drone/droneRuntime").spawnTransientNpcDroneWing(
    w.scene, hull, attacker.hostile, actor.droneBay, { nowMs: clock.now });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "LU_DRONE_OPENING_PENDING",
    "the actual generic native spawner cannot mint a fresh employer grant for a manual replacement");
  assert.equal(timing.inspect(controller).followDefense, false);
  assert.equal(timing.inspect(controller).completed & 8, 0);
  assert.equal(JSON.stringify(actor.droneBay), stockBefore);
  console.log("B21_A3_NATIVE_TO_ORDINARY", JSON.stringify({ hullID: hull.itemID,
    clientID: victim.itemID, hostileID: attacker.hostile.itemID, ready: gate.ready,
    followDefense: gate.followDefense, record: timing.inspect(controller) }));
});

test("A4 early employer departure: genuine defense stays paced, then recalls and physically rejoins", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const victim = w.scene.getEntityByID(w.miner.entityIDs[0]);
  const attacker = require("./helpers/nativeDroneDefenseAttacker")(t, w, clock, victim);
  const timing = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
  const drones = require("../src/services/drone/droneRuntime");
  const activeWarp = require("../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp;
  const records = () => w.escort.entityIDs.map(id => timing.inspect(w.npc.getControllerByEntityID(id)));
  // TO 65c81e8a (type 3; the :486 condition is unchanged): name each guard's real drone arm moment (the last unarmed
  // ready("drone") call, engagementTiming.js:364-372) and the flight's offensive commits (flight.droneAtMs/hullAtMs =
  // commit + 600, :376-382) in the :486 message. Pass-through observation wrappers; they change no call or result.
  // TO amendment (type 3): firstLegalVisitAt = each guard's first ready("drone") call at or after the native command.
  // droneRuntime.js:4301 reaches ready() only after the :4285-4300 gates pass, so this is the visit where the test
  // observes those gates pass (nothing is hand-set).
  const droneArmAt = new Map(), offensiveCommits = [], firstLegalVisitAt = new Map();
  const timingReady = timing.ready, timingCommit = timing.commit;
  t.mock.method(timing, "ready", function (record, phase, nowMs, ...rest) {
    if (phase === "drone" && record && w.escort.entityIDs.includes(record.entityID) && !(record.armed & 8))
      droneArmAt.set(record.entityID, nowMs);
    const nativeCommandAt = w.nativeOrders.find(r => r.targetID === attacker.hostile.itemID)?.atMs;
    if (phase === "drone" && record && w.escort.entityIDs.includes(record.entityID) && nativeCommandAt !== undefined &&
        nowMs >= nativeCommandAt && !firstLegalVisitAt.has(record.entityID)) firstLegalVisitAt.set(record.entityID, nowMs);
    return timingReady.call(this, record, phase, nowMs, ...rest);
  });
  t.mock.method(timing, "commit", function (record, phase, nowMs, ...rest) {
    const done = timingCommit.call(this, record, phase, nowMs, ...rest);
    if (done && phase !== "lock" && record && w.escort.entityIDs.includes(record.entityID))
      offensiveCommits.push({ hullID: record.entityID, phase, atMs: nowMs });
    return done;
  });
  const children = () => w.scene.getDynamicEntities().filter(e => e.kind === "drone" &&
    w.escort.entityIDs.includes(Number(e.controllerID)));
  const initialBays = new Map(w.escort.actorIDs.map(id => [id, (w.state.actors[id].droneBay || [])
    .map(({ typeID, quantity }) => ({ typeID, quantity }))]));
  const issuedBays = new Map(), issueTokens = new Map();
  for (const id of w.escort.actorIDs) {
    const actor=w.state.actors[id],types=new Set(initialBays.get(id).map(row=>Number(row.typeID)));
    const issue=w.universe.machines.getCorporationStockLedger().deployments.getIssue(actor.corporationID,actor.stockReservationID);
    assert.ok(issue&&issue.actorID===id);
    assert.equal(issue.status,"issued");
    issueTokens.set(id,actor.stockReservationID);
    issuedBays.set(id,issue.items.filter(row=>types.has(Number(row.typeID))&&row.quantity>0)
      .map(({typeID,quantity})=>({typeID:Number(typeID),quantity:Number(quantity)})).sort((a,b)=>a.typeID-b.typeID));
  }
  const launches = [], weaponRequests = [], droneHits = [], warps = [], lockRequests = [], moduleRequests = [], attackRequests = [];
  for(const api of new Set([w.npc,require("../src/space/npc")])) {
    const issue=api.issueManualOrder;
    t.mock.method(api,"issueManualOrder",function(id,order,...args){
      const result=issue.call(this,id,order,...args);
      if(w.escort.entityIDs.includes(Number(id))&&order?.type==="attack")
        attackRequests.push({atMs:clock.now,hullID:Number(id),targetID:Number(order.targetID),
          success:result?.success===true,orderID:result?.orderID||null});
      return result;
    });
  }
  const addTarget=w.scene.addTarget;
  t.mock.method(w.scene,"addTarget",function(session,targetID,...args){
    const result=addTarget.call(this,session,targetID,...args),hullID=Number(session?._space?.shipID);
    if(w.escort.entityIDs.includes(hullID))lockRequests.push({atMs:clock.now,hullID,targetID:Number(targetID),success:result?.success === true});
    return result;
  });
  const spawn = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", function (scene, parent, target, ...args) {
    const result = spawn.call(this, scene, parent, target, ...args);
    if (w.escort.entityIDs.includes(parent?.itemID) && target?.itemID === attacker.hostile.itemID)
      launches.push({ atMs: clock.now, hullID: parent.itemID, success: result.success,
        count: result.droneEntityIDs?.length || 0, employerActiveWarp: activeWarp(victim) });
    return result;
  });
  const activate = w.scene.activateGenericModule;
  t.mock.method(w.scene, "activateGenericModule", function (session, item, effect, options) {
    const parent = w.scene.getEntityByID(Number(session?._space?.shipID));
    const locked = parent && w.scene.getTargetsForEntity(parent).includes(Number(options?.targetID));
    const result = activate.call(this, session, item, effect, options);
    if(w.escort.entityIDs.includes(parent?.itemID))moduleRequests.push({atMs:clock.now,hullID:parent.itemID,
      targetID:Number(options?.targetID||0),moduleID:item.itemID,activationHint:options?.activationHint,success:result?.success === true});
    if (w.escort.entityIDs.includes(parent?.itemID) && options?.activationHint === "weapon")
      weaponRequests.push({ atMs: clock.now, hullID: parent.itemID, moduleID: item.itemID,
        targetID: options.targetID, locked, success: result.success });
    return result;
  });
  const damage = w.space.droneInterop.applyWeaponDamageToTarget;
  t.mock.method(w.space.droneInterop, "applyWeaponDamageToTarget", function (scene, source, target, ...args) {
    const result = damage.call(this, scene, source, target, ...args);
    const applied = w.space.droneInterop.getAppliedDamageAmount(result?.damageResult);
    if (source?.kind === "drone" && w.escort.entityIDs.includes(Number(source.controllerID)) &&
        target?.itemID === attacker.hostile.itemID && applied > 0)
      droneHits.push({ atMs: clock.now, droneID: source.itemID, applied });
    return result;
  });
  const warp = w.scene.warpDynamicEntityToPoint;
  t.mock.method(w.scene, "warpDynamicEntityToPoint", function (entity, ...args) {
    if (w.escort.entityIDs.includes(entity?.itemID)) warps.push({ atMs: clock.now,
      hullID: entity.itemID, stage: timing.inspect(w.npc.getControllerByEntityID(entity.itemID))?.nativeStayStage });
    return warp.call(this, entity, ...args);
  });
  seedAttackerRoll(t);
  attacker.start();
  for (let visit = 0; visit < 30 && !w.nativeOrders.some(r => r.targetID === attacker.hostile.itemID); visit++)
    attacker.tick();
  attacker.proveDamage();
  const commandAt = w.nativeOrders.find(r => r.targetID === attacker.hostile.itemID)?.atMs;
  assert.ok(commandAt, "the real native Protection producer supplied the command clock");
  const employerActiveAt = activeWarp(victim) ? clock.now : 0;
  assert.ok(employerActiveAt && employerActiveAt >= commandAt && employerActiveAt - commandAt < 600,
    "the employer is in actual native warp before minimum readiness, rather than only requesting it");
  assert.deepEqual(launches, [], "no drone dispatch before the minimum readiness");
  assert.deepEqual(weaponRequests, [], "ordinary guns have not completed their real parent locks");
  const armed = records();
  assert.equal(armed.length, 3);
  assert.ok(armed.every(r => r.followDefense && r.droneAtMs >= commandAt + 600 && r.droneAtMs <= commandAt + 1200),
    "all capable current native guards pay their command-time readiness: " + JSON.stringify({ commandAt,
      guards: armed.map(r => ({ hullID: r.entityID, followDefense: r.followDefense,
        armAt: droneArmAt.has(r.entityID) ? droneArmAt.get(r.entityID) - commandAt : null,
        firstLegalVisitAt: firstLegalVisitAt.has(r.entityID) ? firstLegalVisitAt.get(r.entityID) - commandAt : null,
        droneAt: r.droneAtMs - commandAt })),
      flightCommits: offensiveCommits.map(c => ({ ...c, atMs: c.atMs - commandAt })) }));
  // #363 (D3, CPL contract): per guard, the observed arm moment (the unarmed ready("drone") call) and its reason. command = armed at
  // or after the native command; upgrade = a kept bit armed BEFORE it by this hull's own observed ready() call. HARD rules:
  // droneAtMs - armAt in [600,1200] (MINIMUM + WIDTH of the drone phase), and armAt >= command unless the reason is upgrade;
  // the final droneAtMs >= command + 600 above stays the lower bound for both.
  for (const r of armed) {
    const armAt = droneArmAt.get(r.entityID);
    assert.ok(armAt !== undefined, `#363: guard ${r.entityID} has an observed drone arm moment`);
    const reason = armAt >= commandAt ? "command" : "upgrade";
    const why = JSON.stringify({ hullID: r.entityID, reason, armAt: armAt - commandAt, droneAt: r.droneAtMs - commandAt });
    assert.ok(r.droneAtMs - armAt >= 600 && r.droneAtMs - armAt <= 1200, "#363: droneAtMs - armAt is in [600,1200] " + why);
    assert.equal(reason, "command", "#363: this fixture's guards arm at their own first legal opening after the command " + why);
  }
  let goneAt = 0, endedAt = 0;
  const boundary = () => {
    if (!goneAt && (!w.scene.getEntityByID(attacker.hostile.itemID) || attacker.hostile.destroyed)) goneAt = clock.now;
    if (!endedAt && records().every(r => (r.nativeStayStage === 4 || r.nativeStayStage === 5))) endedAt = clock.now;
  };
  while (clock.now < commandAt + 30_000) {
    attacker.tick();
    boundary();
  }
  const first = new Map();
  for (const row of launches.filter(r => r.success && r.count)) if (!first.has(row.hullID)) first.set(row.hullID, row);
  const starts = [...first.values()].map(r => r.atMs).sort((a, b) => a - b);
  assert.ok(first.size >= 2, "the unchanged30s positive contains multiple actual native wings");
  assert.ok(starts[0] - commandAt >= 600 && starts.at(-1) <= commandAt + 30_000);
  assert.ok(starts.slice(1).every((at, i) => at - starts[i] >= 600));
  assert.ok([...first.values()].some(r => r.employerActiveWarp), "the real launch opportunity survives employer warp");
  assert.ok(droneHits.some(r => r.atMs <= commandAt + 30_000), "native drones deal genuine outgoing damage within30s");
  assert.ok(weaponRequests.every(r => r.locked), "every native gun request retained its real completed parent lock");
  assert.ok(w.nativeOrders.length < 18 && w.nativeReplacements.length < 12, "bounded native observers did not reach their recording caps");
  assert.ok(w.nativeReplacements.every(r => r.beforeStage >= 2), "no native follow/resume reaches a still-active guard");
  assert.ok(warps.every(r => r.stage >= 2), "no active guard warps after the employer during its stay");
  for (let visit = 0; visit < 60 && !endedAt; visit++) {
    attacker.tick();
    boundary();
  }
  assert.ok(!w.scene.getEntityByID(attacker.hostile.itemID) || attacker.hostile.destroyed,
    "the actual still-present attacker dies through native outgoing combat");
  assert.ok(goneAt && endedAt >= goneAt && endedAt - goneAt <= 2000,
    "every native guard commits END and obtains a real return owner within the existing2s bound");
  assert.equal(children().length, 0, "actual recall leaves zero owned drones in space");
  for (const id of w.escort.entityIDs) {
    const hull = w.scene.getEntityByID(id), controller = w.npc.getControllerByEntityID(id);
    assert.notEqual(controller.manualOrder?.orderID, timing.inspect(controller).nativeCommandID);
    assert.equal(w.scene.getTargetsForEntity(hull).includes(attacker.hostile.itemID), false);
    assert.equal(w.scene.getSortedPendingTargetLocks(hull).some(r => r.targetID === attacker.hostile.itemID), false);
    assert.equal([...hull.activeModuleEffects.values()].some(e => e.targetID === attacker.hostile.itemID), false);
  }
  const recalledStock=[];
  for (const id of w.escort.actorIDs) {
    const actor=w.state.actors[id],expected=issuedBays.get(id);
    assert.deepEqual((actor.droneBay || []).map(({ typeID, quantity }) => ({ typeID, quantity })), initialBays.get(id));
    assert.equal(actor.stockReservationID,issueTokens.get(id));
    const issue=w.universe.machines.getCorporationStockLedger().deployments.getIssue(actor.corporationID,actor.stockReservationID);
    assert.ok(issue&&issue.actorID===id);
    assert.equal(issue.status,"issued");
    const types=new Set(expected.map(row=>row.typeID));
    const stillIssued=issue.items.filter(row=>types.has(Number(row.typeID))&&row.quantity>0)
      .map(({typeID,quantity})=>({typeID:Number(typeID),quantity:Number(quantity)})).sort((a,b)=>a.typeID-b.typeID);
    assert.deepEqual(stillIssued,expected);
    assert.ok(expected.length===0||Array.isArray(actor.remainingDroneBay),"this launched control has actual remaining stock");
    const remaining=(actor.remainingDroneBay||[]).filter(row=>row.quantity>0)
      .map(({typeID,quantity})=>({typeID:Number(typeID),quantity:Number(quantity)})).sort((a,b)=>a.typeID-b.typeID);
    assert.deepEqual(remaining,expected,"this no-drone-loss control conserves genuinely issued stock at recall");
    recalledStock.push({id,issueToken:actor.stockReservationID,issued:expected,remaining});
  }
  const oldAttacks=()=>attackRequests.filter(row=>row.targetID===attacker.hostile.itemID).length;
  const oldLocks=()=>lockRequests.filter(row=>row.targetID===attacker.hostile.itemID).length;
  const oldModules=()=>moduleRequests.filter(row=>row.targetID===attacker.hostile.itemID).length;
  const counts = [w.nativeOrders.length, launches.length, weaponRequests.length, oldLocks(), oldModules(), oldAttacks()];
  for (let visit = 0; visit < 3; visit++) {
    w.tick();
    assert.ok(records().every(r => (r.nativeStayStage === 4 || r.nativeStayStage === 5)), "old receipts/scalars cause zero re-arms on three further visits");
    for(const id of w.escort.entityIDs){const hull=w.scene.getEntityByID(id);
      assert.equal(w.scene.getTargetsForEntity(hull).includes(attacker.hostile.itemID),false);
      assert.equal(w.scene.getSortedPendingTargetLocks(hull).some(row=>row.targetID===attacker.hostile.itemID),false);}
  }
  assert.deepEqual([w.nativeOrders.length, launches.length, weaponRequests.length, oldLocks(), oldModules(), oldAttacks()], counts);
  const postEND={visits:3,attackRequests:oldAttacks()-counts[5],lockRequests:oldLocks()-counts[3],moduleRequests:oldModules()-counts[4]};
  let joinedAt = 0;
  while (clock.now - endedAt <= 60_000) {
    const client = w.scene.getEntityByID(w.miner.leadEntityID);
    if (client && !activeWarp(client) && !client.pendingWarp && w.escort.entityIDs.every(id => {
      const hull = w.scene.getEntityByID(id);
      return hull && !hull.pendingWarp && !activeWarp(hull) && Math.hypot(hull.position.x - client.position.x,
        hull.position.y - client.position.y, hull.position.z - client.position.z) <= 25_000;
    })) { joinedAt = clock.now; break; }
    w.tick();
  }
  console.log("B21_A4_EARLY_DEPARTURE", JSON.stringify({ commandAt, employerActiveAt, goneAt, endedAt, joinedAt,
    launches, weaponRequests, droneHits, warps, records: records(), children: children().length,postEND,
    recalledStock }));
  assert.ok(joinedAt && joinedAt - endedAt <= 60_000, "real native follow physically rejoins within the controlled60s bound");
  assert.equal(children().length, 0);
});

test("W1 player: a fresh Dramiel escort launches its stock-issued Warrior I at a player attacking its client", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const victim = w.scene.getEntityByID(w.miner.entityIDs[0]);
  const startedAt = clock.now;
  for (let second = 0; second < 90; second++) {
    w.npc.noteNpcIncomingAggression(victim, w.player, clock.now);
    w.tick();
  }
  console.log("GUNHULL_W1_PLAYER_EVIDENCE", JSON.stringify(evidence(w, clock, startedAt)));
  assert.ok(w.launches.some(row => row.success && w.escort.entityIDs.includes(row.controllerID) && row.targetID === w.player.itemID),
    "a fresh Dramiel launches its Warrior I against the player attacker");
  const warrior = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName("Warrior I");
  assert.ok(w.launches.filter(row => row.success && w.escort.entityIDs.includes(row.controllerID))
    .every(row => row.droneTypes.length === 3 && row.droneTypes.every(id => id === warrior)));
  expectArmedDramiels(w);
});

test("W1b: the fresh armed Dramiel follows its client beside a passive player for 90 s without attacking its wing", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const wingIDs = new Set([...w.miner.entityIDs, ...w.escort.entityIDs]);
  const startedAt = clock.now;
  for (let second = 0; second < 90; second++) w.tick();
  const row = evidence(w, clock, startedAt);
  console.log("GUNHULL_W1B_EVIDENCE", JSON.stringify(row));
  assert.equal(row.elapsedMs, 90_000);
  assert.ok(row.escortFollowTargets.length && row.escortFollowTargets.every(id => w.miner.entityIDs.includes(id)),
    "the escort really follows its client");
  assert.deepEqual(w.launches.filter(row => row.success && wingIDs.has(row.targetID)), []);
  assert.deepEqual(w.launches.filter(row => row.success && w.escort.entityIDs.includes(row.controllerID) && row.targetID === w.player.itemID), []);
  expectArmedDramiels(w);
});

test("U4 world: an upgraded old drone-less issue launches none, returns cleanly, and draws restocked drones", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock, { legacyEmptyBay: true });
  const ledger = w.universe.machines.getCorporationStockLedger();
  const before = ledger.factionResources.listBalances();
  const issues = freshDramiels(w).map(a => ledger.deployments.getIssue(a.corporationID, a.stockReservationID));
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const warrior = itemTypeIDByName("Warrior I");
  assert.ok(issues.every(issue => !issue.items.some(i => i.typeID === warrior)));
  const options = { state: w.state, markActorDirty() {},
    getIssue: (corp, token) => ledger.deployments.getIssue(corp, token) };
  const upgrade = require("../src/_secondary/gunHullDroneUpgrade");
  assert.equal(upgrade.upgradeDroneBays(options).changed, 3);
  assert.equal(upgrade.upgradeDroneBays(options).changed, 0);
  assert.deepEqual(ledger.factionResources.listBalances(), before, "boot grants no stock");
  assert.deepEqual(freshDramiels(w).map(a => ledger.deployments.getIssue(a.corporationID, a.stockReservationID)), issues);
  assert.ok(freshDramiels(w).every(a => a.droneBay[0]?.quantity === 3 && a.remainingDroneBay.length === 0));
  const victim = w.scene.getEntityByID(w.escort.entityIDs[0]);
  let targeted = false;
  const startedAt = clock.now;
  for (let second = 0; second < 30; second++) {
    w.npc.noteNpcIncomingAggression(victim, w.player, clock.now);
    w.tick();
    targeted ||= w.escort.entityIDs.some(id => w.npc.getControllerByEntityID(id)?.currentTargetID === w.player.itemID);
  }
  const escortLaunches = w.launches.filter(row => row.success && w.escort.entityIDs.includes(row.controllerID));
  assert.ok(targeted, "the old issued escort actually engages its attacker");
  assert.deepEqual(escortLaunches, [], "its upgraded doctrine cannot launch unissued drones");
  const row = evidence(w, clock, startedAt);
  w.universe.machines.cleanupPhysicalFlight(w.escort);
  const actor = freshDramiels(w)[0];
  const supply = require(root + "livingDeploymentSupply").createDeploymentSupply({
    getLedger: () => ledger, npcData: require("../src/space/npc/npcData"),
    getSkillTier: () => "entry", markActorDirty() {}, requestSupply() {},
  });
  const returned = supply.returnHeldFit(actor, null, clock.now);
  assert.equal(returned.success, true, returned.errorMsg);
  actor.stockDrawn = false; actor.stockReservationID = null;
  ledger.deployments.credit({ corporationID: actor.corporationID, stationID: actor.homeStationID,
    token: `test-drone-restock:${actor.actorID}`, items: [{ typeID: warrior, quantity: 3 }] });
  assert.equal(supply.draw(actor, actor.shipTypeID, { nowMs: clock.now }), "drawn");
  assert.equal(require(root + "livingDeploymentCondition").droneBay(actor)[0]?.quantity, 3);
  console.log("GUNHULL_U4_WORLD_EVIDENCE", JSON.stringify({ ...row, targeted, escortLaunches,
    returned: returned.success, nextIssueDrones: ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID)
      .items.find(i => i.typeID === warrior)?.quantity }));
});

test("R-STAY: a genuine NPC defense holds the departed employer's grid with paced stock-issued wings", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const victim = w.scene.getEntityByID(w.miner.entityIDs[0]);
  const attacker = require("./helpers/nativeDroneDefenseAttacker")(t, w, clock, victim);
  const drones = require("../src/services/drone/droneRuntime");
  const activeWarp = require("../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp;
  const first = new Map(), visits = [];
  const spawn = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", function (scene, parent, target, ...rest) {
    const result = spawn.call(this, scene, parent, target, ...rest);
    if (result.success && w.escort.entityIDs.includes(parent.itemID) && target.itemID === attacker.hostile.itemID &&
        !first.has(parent.itemID)) first.set(parent.itemID, { atMs: clock.now,
      employerActiveWarp: activeWarp(w.scene.getEntityByID(w.miner.leadEntityID)) });
    return result;
  });
  seedAttackerRoll(t);
  attacker.start();
  for (let second = 0; second < 30; second++) {
    attacker.tick();
    if (w.nativeOrders.length && w.scene.getEntityByID(attacker.hostile.itemID) && !attacker.hostile.destroyed) {
      visits.push({ atMs: clock.now, orders: w.escort.entityIDs.map(id =>
        w.npc.getControllerByEntityID(id)?.manualOrder?.type),
        escortWarp: w.escort.entityIDs.map(id => activeWarp(w.scene.getEntityByID(id))) });
    }
  }
  attacker.proveDamage();
  const starts = [...first.values()].map(v => v.atMs).sort((a, b) => a - b);
  console.log("B21_RSTAY_NPC", JSON.stringify({ first: [...first], visits,
    nativeCommands: w.nativeOrders, launches: w.launches }));
  assert.ok(first.size >= 2, "real capable escorts supply a nonvacuous staggered positive");
  assert.ok([...first.values()].some(v => v.employerActiveWarp), "native wings launch after actual employer departure");
  assert.ok(starts.slice(1).every((at, i) => at - starts[i] >= 600));
  const nativeAt = w.nativeOrders[0].atMs;
  assert.ok(starts[0] - nativeAt >= 600 && starts[0] - nativeAt <= 2200,
    "first native launch pays600-1200ms readiness plus measured1s owner cadence");
  assert.ok(visits.length > 0 && visits.every(v => v.orders.every(type => type !== "follow") &&
    v.escortWarp.every(active => !active)), "stay never follows or warps to the absent employer");
  expectArmedDramiels(w);
});

test.after(async () => {
  console.log("B21_GUNHULL_SHUTDOWN_BEGIN", JSON.stringify({ resources: process.getActiveResourcesInfo() }));
  // Successful native defense can kill the attacker. Drain its real killmail
  // pipeline before closing the scratch store, as npcFightScenariosWorld does.
  await new Promise(resolve => setImmediate(resolve));
  const killmails = await require("../src/services/killmail/killmailPostCommitPipeline").shutdown();
  console.log("B21_GUNHULL_KILLMAIL_DRAIN", JSON.stringify(killmails));
  const result = await require("../src/gameStore").shutdown("gun-hull-drones-world-test");
  console.log("B21_GUNHULL_SHUTDOWN_END", JSON.stringify({ success: result.success,
    resources: process.getActiveResourcesInfo() }));
});
