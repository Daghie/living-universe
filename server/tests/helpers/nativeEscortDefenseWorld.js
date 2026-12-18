"use strict";

// Independent A4 scenes use the same native plan/stock/materializer/Protection
// setup as the frozen gun-hull positive. Each new case advances its own clock
// monotonically; no existing fixture, assertion or time window is changed.
const assert = require("node:assert/strict");
const root = "../../src/space/npc/ambientTraffic/", ANGEL = 500011;
let nextClock = 1_800_000_000_000;

async function stageAngelWing(t, clock, { legacyEmptyBay = false, scout = false, guardCount = 0, guardProfileName = "" } = {}) {
  const space = require("../../src/space/runtime");
  const npc = require("../../src/space/npc/npcService");
  const drones = require("../../src/services/drone/droneRuntime");
  const ops = require("../../src/services/mining/miningNpcOperations");
  const fightLoss = require("../../src/space/combat/fightLossRecord");
  const hostility = require("../../src/services/character/factionHostilityRuntime");
  hostility._reset();
  t.after(() => hostility._reset());
  // Stock 261108.1 rolls Math.random() belt-rat spawns every 30s for any player
  // ship sitting at a belt (beltRatRuntime.tickScene). This controlled world
  // stages only the LU wing and its scripted attacker, so a random rat group
  // would make the miner's proactive threat scan retreat it mid-row.
  const appConfig = require("../../src/config");
  t.mock.property(appConfig, "asteroidBeltNpcRatsEnabled", false);
  t.mock.method(Date, "now", () => clock.now);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space,
    // This setup can wait for persistence without advancing its simulated clock.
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
  const doctrineID = guardProfileName || "regional_angels_piratestandard_1_v1";
  const profileID = require(root + "ambientTrafficNpcCatalog").getLivingProfileID(doctrineID);
  const data = require("../../src/space/npc/npcData");
  const profile = data.getNpcProfile(profileID), loadout = profile && data.getNpcLoadout(profile.loadoutID);
  assert.ok(profile && loadout?.governance, "the requested guard fit is a real native authored profile");
  const doctrine = guardProfileName ? { ...loadout.governance, shipTypeID: profile.shipTypeID,
    droneBay: loadout.governance.droneBay || loadout.droneBay || [] } :
    require("../../src/space/npc/governance/regionalTrafficDoctrineCatalog")
      .getRegionalTrafficDoctrines().find(d => d.doctrineID === doctrineID);
  if (guardCount) {
    // This additional controlled world authors its complete roster BEFORE stock
    // genesis. The native dispatcher still creates the employer assignment.
    const group = data.listNpcSpawnGroups().find(g => !/concord/i.test(g.spawnGroupID) &&
      g.entries.every(e => data.getNpcProfile(e.profileID)) &&
      g.entries.reduce((sum, e) => sum + Math.max(1, Number(e.count) || 1), 0) === guardCount);
    assert.ok(group, "a real native spawn-group roster has the required parent count");
    const original = escort.actorIDs.slice(), template = state.actors[original[0]];
    escort.actorIDs = Array.from({ length: guardCount }, (_, i) => original[i] || escort.flightID + "-native-parent-" + i);
    for (const id of escort.actorIDs) if (!state.actors[id]) state.actors[id] = {
      ...structuredClone(template), actorID: id, flightID: escort.flightID };
    escort.spawnGroupID = group.spawnGroupID;
    escort.roleSequence = escort.actorIDs.map(() => doctrine.role);
  }
  for (const id of escort.actorIDs) Object.assign(state.actors[id], {
    doctrineID, profileID, shipTypeID: doctrine.shipTypeID, equipmentBand: doctrine.equipmentBand,
    ...(guardProfileName ? { role: doctrine.role, subprofile: doctrine.subprofile || "",
      skillTier: loadout.governance.skillTier,
      capabilities: require(root + "flightFamilies/roles").buildCapabilities(doctrine.role) } : {}),
    droneBay: legacyEmptyBay ? [] : structuredClone(doctrine.droneBay), pilotSkills: structuredClone(doctrine.pilotSkills),
  });
  if (scout) {
    const doctrineID="regional_angels_piratescout_v1";
    const fit=require("../../src/space/npc/governance/regionalTrafficDoctrineCatalog")
      .getRegionalTrafficDoctrines().find(d=>d.doctrineID===doctrineID);
    assert.ok(fit,"the real authored Angel scout fit exists before stock genesis");
    // Scout is the authored Slasher doctrine; its native governance role is
    // highsec_pirate. An invented role=scout cannot receive a legal stock fit.
    Object.assign(state.actors[escort.actorIDs.at(-1)],{role:fit.role,doctrineID,
      profileID:require(root+"ambientTrafficNpcCatalog").getLivingProfileID(doctrineID),
      shipTypeID:fit.shipTypeID,equipmentBand:fit.equipmentBand,
      droneBay:structuredClone(fit.droneBay||[]),pilotSkills:structuredClone(fit.pilotSkills)});
  }
  state.flights = Object.fromEntries([miner, escort].map(f => [f.flightID, f]));
  const actorIDs = new Set([miner, escort].flatMap(f => f.actorIDs));
  state.actors = Object.fromEntries(Object.entries(state.actors).filter(([id]) => actorIDs.has(id)));
  universe._testing.setRuntimeStateForTest(state, clock.now);
  const stock = universe.machines.getCorporationStockLedger();
  // Each staged wing starts from an empty ledger, as combatGuardWorld does; tests in one file must not share issued stock.
  stock.clear();
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, clock.now).deficits, 0);
  universe.expeditions.dispatchPirates(clock.now);
  // A moon belt's first rocks are served only once their queued miningRuntimeState batch is acknowledged
  // (moonBeltDeposits.js fence, #272). With the durable fence queue on, the production default, that ack needs
  // event-loop turns: a server gets them between ticks and pairs on a later 15 s pirateMining pass. Wait for the
  // same ack through the store's own waiter, then dispatch again. Bounded; with the queue off the first pass pairs.
  const store = require("../../src/gameStore");
  for (let pass = 0; pass < 8 && !miner.lowsecExpedition; pass++) {
    let timer;
    await Promise.race([store.waitForTableFlush("miningRuntimeState"),
      new Promise(resolve => { timer = setTimeout(resolve, 2_000); })]);
    clearTimeout(timer);
    universe.expeditions.dispatchPirates(clock.now);
  }
  assert.equal(miner.lowsecExpedition?.escortFlightID, escort.flightID,
    "the native dispatcher pairs the Angel mining wing with its escort");
  const step = () => {
    clock.now += 60_000;
    for (const f of [miner, escort]) {
      for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= clock.now && i < 64; i++) {
        require(root + "livingTerritorialPopulation").runFlight(state, f,
          universe.plan.getRouteDefinition(f.routeID), require("../../src/space/worldData"),
          f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
      }
    }
    universe.expeditions.tick(clock.now);
  };
  for (let i = 0; miner.lowsecExpedition.status !== "mining" && i < 1000; i++) step();
  assert.equal(miner.lowsecExpedition.status, "mining", JSON.stringify(miner.lowsecExpedition));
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
  const types = require("../../src/services/inventory/itemTypeRegistry");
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
  const nativeAttackRequests = [];
  const nativeClients = [], nativeReplacements = [];
  const nativeStayVisits = [], nativeStayCancels = [];
  const timingOwner = require("../../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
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
  const nativeOwner = require("../../src/_secondary/capsuleerRecovery/nativeOwners")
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
              active: require("../../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp(e) }; }) });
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
  for (const api of new Set([npc, require("../../src/space/npc")])) {
    const issue = api.issueManualOrder;
    t.mock.method(api, "issueManualOrder", function (id, order, ...args) {
      const before = require("../../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming
        .inspect(npc.getControllerByEntityID(id));
      const result = issue.call(this, id, order, ...args);
      if (escort.entityIDs.includes(Number(id)) && order?.type === "attack")
        nativeAttackRequests.push({ atMs: clock.now, hullID: Number(id), targetID: Number(order.targetID),
          success: result?.success === true, orderID: result?.orderID || null });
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
          const record = require("../../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming.inspect(controller);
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
      const intent = require("../../src/space/npc/npcOrders").resolveOrderIntent(controller?.manualOrder);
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
        parentOwner: Boolean(require("../../src/_secondary/capsuleerRecovery/nativeOwners").get(hull)),
        sameClientOwner: Boolean(clientLead) &&
          require("../../src/_secondary/capsuleerRecovery/nativeOwners").get(hull) ===
          require("../../src/_secondary/capsuleerRecovery/nativeOwners").get(clientLead),
        interaction: require("../../src/space/destiny/identity/interactionScope").canEntitiesInteractLocally(hull, target),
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
    launches.push({ atMs: clock.now, controllerID: controller?.itemID, targetID: target?.itemID,
      targetFlightID: target?.livingUniverseFlightID || null, success: result?.success === true,
      droneTypes: (result?.droneEntityIDs || []).map(id => s.getEntityByID(id)?.typeID),
      droneEntityIDs: result?.droneEntityIDs || [], ...(result?.errorMsg ? { errorMsg: result.errorMsg } : {}) });
    return result;
  });
  const losses = [];
  const recordLoss = fightLoss.recordCombatLoss;
  t.mock.method(fightLoss, "recordCombatLoss", loss => { losses.push(loss); return recordLoss(loss); });
  // c3 (TO ruling 2, option D): the setup step's own journey runner, for rows that need a released flight to really
  // travel. w.tick never calls it, so every existing caller is unchanged; a row calls it after its own tick.
  const stepJourneys = () => {
    for (const f of [miner, escort]) {
      for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= clock.now && i < 64; i++) {
        require(root + "livingTerritorialPopulation").runFlight(state, f,
          universe.plan.getRouteDefinition(f.routeID), require("../../src/space/worldData"),
          f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
      }
    }
  };
  const tick = () => {
    clock.now += 1000;
    universe.expeditions.tick(clock.now);
    ops.tickScene(scene, clock.now, { autoMineEnabled: true });
    require("../../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(scene,
      [...miner.entityIDs, ...escort.entityIDs], clock.now);
    universe.machines.syncFlightDroneEngagement(space, clock.now);
    drones.tickScene(scene, clock.now);
    scene.tick(clock.now);
    const entities = scene.getDynamicEntities();
    const budget = require("../../src/space/npc/npcPhysicalBudget").getStatus();
    peak.entities = Math.max(peak.entities, entities.length);
    peak.drones = Math.max(peak.drones, entities.filter(e => e.kind === "drone").length);
    peak.reservedGlobal = Math.max(peak.reservedGlobal, budget.reservedShips);
    peak.reservedSystem = Math.max(peak.reservedSystem, budget.reservedBySystem[miner.currentSystemID] || 0);
  };
  return { space, npc, universe, state, miner, escort, scene, launches, losses, tick, stepJourneys, player, peak, timingGates, nativeOrders, nativeAttackRequests, nativeClients, nativeStayVisits, nativeStayCancels, nativeReplacements };
}

async function setup(t, options = {}) {
  const clock = { now: nextClock += 3_600_000 };
  const w = await stageAngelWing(t, clock, options);
  w.clock = clock;
  w.initialDroneBays = new Map(w.escort.actorIDs.map(id => [id, (w.state.actors[id].droneBay||[]).map(({typeID,quantity})=>({typeID,quantity}))]));
  w.initialIssuedDroneBays = new Map();
  w.initialIssueTokens = new Map();
  for (const id of w.escort.actorIDs) {
    const actor=w.state.actors[id],types=new Set((actor.droneBay||[]).map(row=>Number(row.typeID)));
    const issue=w.universe.machines.getCorporationStockLedger().deployments.getIssue(actor.corporationID,actor.stockReservationID);
    assert.ok(issue&&issue.actorID===id,"the stock snapshot belongs to the real issued pilot");
    assert.equal(issue.status,"issued");
    w.initialIssueTokens.set(id,actor.stockReservationID);
    w.initialIssuedDroneBays.set(id,issue.items.filter(row=>types.has(Number(row.typeID))&&row.quantity>0)
      .map(({typeID,quantity})=>({typeID:Number(typeID),quantity:Number(quantity)})).sort((a,b)=>a.typeID-b.typeID));
  }
  w.weaponRequests = [];
  w.moduleRequests = [];
  w.lockRequests = [];
  const addTarget=w.scene.addTarget;
  t.mock.method(w.scene,"addTarget",function(session,targetID,...args){
    const result=addTarget.call(this,session,targetID,...args),hullID=Number(session?._space?.shipID);
    if(w.escort.entityIDs.includes(hullID))w.lockRequests.push({atMs:clock.now,hullID,targetID:Number(targetID),success:result?.success === true});
    return result;
  });
  const activate = w.scene.activateGenericModule;
  t.mock.method(w.scene, "activateGenericModule", function (session, item, effect, options) {
    const result = activate.call(this, session, item, effect, options);
    const hullID=Number(session?._space?.shipID);
    if(w.escort.entityIDs.includes(hullID))w.moduleRequests.push({atMs:clock.now,hullID,
      targetID:Number(options?.targetID||0),moduleID:item.itemID,activationHint:options?.activationHint,success:result?.success === true});
    if (options?.activationHint === "weapon") w.weaponRequests.push({ atMs: clock.now,
      hullID: Number(session?._space?.shipID), targetID: Number(options.targetID), success: result?.success === true });
    return result;
  });
  t.after(() => {
    w.universe.cleanupDisabled(clock.now);
    const disposed = w.space.disposeScene(w.scene.systemID, { refreshStargates: false });
    assert.equal(disposed.success, true, disposed.errorMsg);
  });
  return w;
}

function spawnAttacker(t, w, shipName = "Raven", { distanceMeters = 1500, profileID = null, targetHull = null } = {}) {
  const data = require("../../src/space/npc/npcData");
  const { itemTypeIDByName } = require("../../src/space/npc/governance/doctrineAuthoring");
  const profile = profileID ? data.getNpcProfile(profileID) : data.listNpcProfiles().find(p =>
    p.shipTypeID === itemTypeIDByName(shipName) && data.getNpcLoadout(p.loadoutID)?.governance);
  assert.ok(profile, "a real authored " + shipName + " NPC profile exists");
  const group = data.listNpcSpawnGroups().find(g => !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => data.getNpcProfile(e.profileID)) &&
    g.entries.reduce((sum, e) => sum + Math.max(1, Number(e.count) || 1), 0) === 1);
  assert.ok(group);
  const victim = targetHull || w.scene.getEntityByID(w.miner.leadEntityID);
  const result = w.npc.spawnNpcGroupInSystem(w.miner.currentSystemID, {
    spawnGroupQuery: group.spawnGroupID, profileIDOverrides: [profile.profileID],
    corporationIDOverrides: [1000035], warFactionIDOverrides: [500001],
    runtimeKind: "nativeCombat", transient: true, broadcast: false, skipInitialBehaviorTick: true,
    anchorEntity: victim, distanceFromSurfaceMeters: distanceMeters, spreadMeters: 0,
    spawnStateOverrides: [{ position: { ...victim.position, x: victim.position.x + distanceMeters }, mode: "STOP" }],
  });
  assert.equal(result.success, true, result.errorMsg);
  const hostile = result.data.spawned[0].entity;
  w.npc.setBehaviorOverrides(hostile.itemID, { autoAggro: false, autoActivateWeapons: true,
    autoAggroTargetClasses: ["npc"], returnToHomeWhenIdle: false, leashRangeMeters: 0 });
  t.after(() => w.npc.destroyNpcControllerByEntityID(hostile.itemID, { removeContents: true }));
  assert.equal(w.npc.issueManualOrder(hostile.itemID, { type: "attack", targetID: victim.itemID,
    allowWeapons: true, keepLock: true, movementMode: "stop" }).success, true);
  let realDamage = false;
  const tick = () => {
    const before = Number(victim.conditionState?.shieldCharge ?? 1);
    w.tick();
    require("../../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(w.scene, [hostile.itemID], w.clock.now);
    if (Number(victim.conditionState?.shieldCharge ?? 1) < before) realDamage = true;
  };
  const proveCause = () => {
    const controller=w.npc.getControllerByEntityID(hostile.itemID);
    const loadout=data.getNpcLoadout(profile.loadoutID);
    console.log("B21_STAY_NATIVE_CAUSE", JSON.stringify({ profileID: profile.profileID,
      shipName, hostileID: hostile.itemID, victimID: victim.itemID, realDamage,
      position:hostile.position,victimPosition:victim.position,
      maxTargetRange:hostile.maxTargetRange,npcRole:hostile.npcRole,
      pirate:hostile.livingUniversePirate,mode:hostile.mode,
      rawOrder:controller?.manualOrder,currentTargetID:controller?.currentTargetID,
      locks:w.scene.getTargetsForEntity(hostile),pending:w.scene.getSortedPendingTargetLocks(hostile),
      nativeCommands:w.nativeOrders,
      loadoutModules:loadout.modules.map(m=>({typeID:m.typeID,name:m.itemName||m.name})),
      liveEffects:[...hostile.activeModuleEffects.values()].map(e=>({moduleID:e.moduleID,targetID:e.targetID,
        weaponFamily:e.weaponFamily,startedAtMs:e.startedAtMs})),
      weaponRequests:w.weaponRequests.filter(r=>r.hullID===hostile.itemID) }));
    assert.ok(w.weaponRequests.some(r => r.hullID === hostile.itemID && r.targetID === victim.itemID && r.success),
      "the real stock-fitted attacker issued a native weapon activation at the employer");
    assert.ok(w.nativeOrders.some(r => r.targetID === hostile.itemID), "actual Protection issued the response");
  };
  return { hostile, victim, tick, proveCause };
}

module.exports = { setup, spawnAttacker };
