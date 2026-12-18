"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("N7 a real configured NPC encounter defers its one-shot drone launch, then each existing actor retries exactly once", { skip }, t => {
  // Seed an actual encounter record with real stock-issued opposing crews.
  // Materialization, target assignment, locks, stock, reservations and children
  // are production-owned. This row does not stand in for response-journey arrival.
  let enemyActor, enemyFlight;
  const f = require("./helpers/livingEngagementTimingWorld").setup(t, {
    count: 1, controlledRange: true, incoming: false, ordered: false, anchorSurfaceMeters: 8_000,
    episode: "configured-npc-encounter",
    extraPopulation({ world, profile, governance, profileID, actors: issuedActors, group, systemID }) {
      const id = "timing-encounter-caldari";
      enemyActor = world.actor(id + "-pilot", { ...governance, profileID,
        doctrineID: issuedActors[0].doctrineID, shipTypeID: profile.shipTypeID,
        role: "police", flightID: id, corporationID: 1000035, factionID: 500001,
        currentSystemID: systemID, homeStationID: 60003760 });
      enemyFlight = world.flight(id, [enemyActor], { family: "police",
        homeFactionID: 500001, homeCorporationID: 1000035,
        operationalBaseStationID: 60003760, homeStationID: 60003760,
        homeSystemID: 30000142, currentSystemID: systemID, phase: "gate_dwell",
        materialized: false, entityIDs: [], spawnGroupID: group.spawnGroupID });
      return { actors: [enemyActor], flights: [enemyFlight], corporations: [{ corporationID: 1000035,
        bases: [{ stationID: 60003760, systemID: 30000142, operatingSystemIDs: [systemID] }] }] };
    },
  });
  t.after(() => f.universe.machines.cleanupPhysicalFlight(enemyFlight));
  const timing = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
  const drones = require("../src/services/drone/droneRuntime");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const budget = require("../src/space/npc/npcPhysicalBudget");
  const condition = require("../src/space/npc/ambientTraffic/livingDeploymentCondition");
  const actors = [f.actors[0], enemyActor], actorIDs = new Set(actors.map(a => a.actorID));
  const launches = [], reservations = [], firstArms = new Map(), completions = new Map();
  const pendingWork = { reconcile: 0, recall: 0 };
  let trackPending = false;
  const hullOf = actor => f.scene.getEntityByID(actor.liveEntityID);
  function openingOf(actor) {
    const hull = hullOf(actor);
    return hull && timing.inspect(f.npc.getControllerByEntityID(hull.itemID));
  }
  function beforeReady(actor) {
    const hull = hullOf(actor), opening = openingOf(actor);
    return !hull || !opening?.droneAtMs || f.clock.now < opening.droneAtMs ||
      !f.scene.getTargetsForEntity(hull).includes(opening.targetID);
  }
  const spawn = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", function (scene, hull, target, ...args) {
    const result = spawn.call(this, scene, hull, target, ...args);
    if (actorIDs.has(hull.livingUniverseActorID)) launches.push({ actorID: hull.livingUniverseActorID,
      hullID: hull.itemID, targetID: target.itemID, atMs: f.clock.now,
      success: result.success, count: result.droneEntityIDs?.length || 0,
      trueLock: scene.getTargetsForEntity(hull).includes(target.itemID) });
    return result;
  });
  const prepare = drones.prepareLivingDroneOpening;
  t.mock.method(drones, "prepareLivingDroneOpening", function (scene, hull, target, ...args) {
    const gate = prepare.call(this, scene, hull, target, ...args);
    if (actorIDs.has(hull.livingUniverseActorID) && gate.record?.droneAtMs &&
        !firstArms.has(hull.itemID)) firstArms.set(hull.itemID,
      { atMs: f.clock.now, dueAtMs: gate.record.droneAtMs, targetID: target.itemID });
    return gate;
  });
  const reserve = budget.reserve;
  t.mock.method(budget, "reserve", function (request, ...args) {
    if (request.metadata?.drones === "true" && actorIDs.has(request.metadata.actorID)) {
      const actor = f.state.actors[request.metadata.actorID];
      reservations.push({ actorID: actor.actorID, atMs: f.clock.now,
        premature: beforeReady(actor) });
    }
    return reserve.call(this, request, ...args);
  });
  const reconcile = condition.reconcileDrones;
  t.mock.method(condition, "reconcileDrones", function (actor, ...args) {
    if (trackPending && actorIDs.has(actor?.actorID) && beforeReady(actor)) pendingWork.reconcile++;
    return reconcile.call(this, actor, ...args);
  });
  const recall = drones.cleanupManagedTransientNpcDroneFlightsForController;
  t.mock.method(drones, "cleanupManagedTransientNpcDroneFlightsForController", function (scene, id, ...args) {
    const actor = actors.find(a => Number(a.liveEntityID) === Number(id));
    if (trackPending && actor && beforeReady(actor)) pendingWork.recall++;
    return recall.call(this, scene, id, ...args);
  });
  const finalize = f.scene.finalizeTargetLock;
  t.mock.method(f.scene, "finalizeTargetLock", function (hull, target, ...args) {
    const result = finalize.call(this, hull, target, ...args);
    if (actorIDs.has(hull?.livingUniverseActorID) && result?.success && !completions.has(hull.itemID))
      completions.set(hull.itemID, f.clock.now);
    return result;
  });
  const encounterGate = f.scene.staticEntities.find(entity => entity.kind === "stargate");
  assert.ok(encounterGate, "precondition: the encounter system has a real stargate anchor");
  const encounter = { encounterID: "timing-real-npc-encounter", phase: "active",
    targetSystemID: f.scene.systemID,
    // TO 01:19 (C): a real roaming intersection anchors its encounter at the stargate (livingRoamingKernel.js:697-698
    // location.anchorID = gateID -> livingUniverseRuntime.js:7268-7269 targetAnchorID/targetGateID), not at a planet.
    targetAnchorID: encounterGate.itemID, targetGateID: encounterGate.itemID,
    attackerFlightID: enemyFlight.flightID, defenderFlightID: f.flight.flightID,
    attackerActorIDs: [enemyActor.actorID], defenderActorIDs: [f.actors[0].actorID],
    materialized: false, playerNeutral: true, endsAtMs: f.clock.now + 60_000 };
  require("../src/space/npc/ambientTraffic/livingConflictRuntime")._testing.ensureState(f.state);
  f.state.encounters[encounter.encounterID] = encounter;
  for (const flight of [f.flight, enemyFlight]) flight.encounterID = encounter.encounterID;
  // TO 01:2x: no teleport and no hand-set homePosition. Production places BOTH sides: the issued crew's helper hulls
  // leave through the normal physical cleanup (its actors and stock stay), so materializeConflictEncounter spawns the
  // defender (8 km) and the attacker (28 km) at its own anchor, as a real encounter does.
  f.universe.machines.cleanupPhysicalFlight(f.flight);
  assert.equal(f.flight.materialized, false, "precondition: the issued crew is off grid before the encounter places it");
  const configured = f.universe.machines.materializeConflictEncounter(f.space, encounter, f.clock.now);
  assert.equal(configured.success, true, configured.errorMsg);
  encounter.materialized = true;
  const encounterStartedAt = f.clock.now;
  // The encounter starts only through materializeConflictEncounter (no order, no hand-set hit). The two hulls
  // stand inside each other's own hostile reach, because npcModuleLanes.js skips a hostile module whose target
  // is beyond its reach, so out of reach the hostile and drone phases cannot commit.
  const equipment = require("../src/space/npc/npcEquipment");
  const reachOf = hull => { const reaches = equipment.getNpcHostileModules(hull)
    .map(({ moduleItem }) => Number(equipment.estimateNpcHostileEffectiveRange(hull, moduleItem)) || 0);
    return reaches.length === 0 || reaches.some(reach => reach <= 0) ? Infinity : Math.max(...reaches); };
  const [hullA, hullB] = [hullOf(actors[0]), hullOf(actors[1])];
  // Pre-flight G1 (approach form, as W5): both on one scene now; inside each other's reach within a bounded real
  // approach (asserted after the loop), never by placement.
  const admission = require("../src/space/npc/npcBehaviorLoop").__testing;
  assert.ok(hullA?.nativeNpc && hullB?.nativeNpc && f.scene.getEntityByID(hullA.itemID) === hullA &&
    f.scene.getEntityByID(hullB.itemID) === hullB, "precondition: the producer placed both encounter hulls on the same scene");
  // Weapon reach (turrets/launchers, optimal + falloff from native state); a hull with no weapon reads 0, so the
  // witness cannot pass blind the way a missing hostile module (reachOf -> Infinity) would.
  const weaponReachOf = hull => Math.max(0, ...equipment.getNpcWeaponModules(hull)
    .map(m => Number(equipment.estimateNpcWeaponEffectiveRange(hull, m.moduleItem || m)) || 0));
  const inReach = () => f.scene.getEntitySurfaceDistance(hullA, hullB) <= Math.min(weaponReachOf(hullA), weaponReachOf(hullB));
  let inReachAt = inReach() ? f.clock.now : null;
  t.diagnostic(`producer-placed gap at materialization: ${Math.round(f.scene.getEntitySurfaceDistance(hullA, hullB))} m (gate anchor ${encounterGate.itemID})`);
  // c3 (TO ruling 3, type 3): each side's weapon reach against the producer's own orbit distance.
  for (const hull of [hullA, hullB]) {
    const o = f.npc.getControllerByEntityID(hull.itemID)?.behaviorOverrides || {};
    t.diagnostic(`hull ${hull.itemID}: weapon reach ${Math.round(weaponReachOf(hull))} m, producer orbit ${o.orbitDistanceMeters} m, follow ${o.followRangeMeters} m, mode ${o.movementMode}`);
  }
  let closestGap = f.scene.getEntitySurfaceDistance(hullA, hullB);
  // Fights/TO 01:17 leash witness: every hull stays inside its own leash around the producer's homePosition
  // (effective leash = override, else the controller's behaviour profile; none = no leash), as isBeyondLeash reads it.
  const withinLeash = () => [hullA, hullB].every(hull => {
    const c = f.npc.getControllerByEntityID(hull.itemID);
    const leash = Math.max(0, Number(c?.behaviorOverrides?.leashRangeMeters ?? c?.behaviorProfile?.leashRangeMeters) || 0);
    if (leash <= 0 || !c?.homePosition) return true;
    const p = hull.position, h = c.homePosition;
    return Math.hypot(p.x - h.x, p.y - h.y, p.z - h.z) <= leash;
  });
  assert.ok(withinLeash(), "witness: every producer-placed hull is inside its own leash before the window");
  const admitted = () => [[hullA, hullB], [hullB, hullA]].every(([source, other]) =>
    admission.isValidCombatTarget(source, other) === true && admission.isFriendlyCombatTarget(source, other) === false);
  assert.ok(admitted(), "witness: the encounter producer's handshake makes the two sides admissible both ways");
  const shieldOf = hull => Number(hull.conditionState?.shieldCharge ?? 1);
  const shieldAtStart = new Map(actors.map(actor => [actor.actorID, shieldOf(hullOf(actor))]));
  assert.deepEqual(launches, [], "the actual one-shot configure call cannot launch before real parent locking");
  assert.deepEqual(reservations, [], "initial deferred launches reserve no drone slots");
  const pendingBays = new Map();
  const targets = new Map();
  for (const actor of actors) {
    const hull = hullOf(actor), record = openingOf(actor);
    assert.ok(hull?.nativeNpc && hull.livingUniverseActorID === actor.actorID);
    assert.equal(record.encounterPending, true);
    assert.equal(record.completed & 8, 0);
    assert.deepEqual(f.scene.getTargetsForEntity(hull), []);
    assert.ok(condition.droneBay(actor).reduce((sum, row) => sum + row.quantity, 0) > 0);
    pendingBays.set(actor.actorID, JSON.stringify(condition.droneBay(actor)));
    targets.set(actor.actorID, record.targetID);
  }
  trackPending = true;
  function step() {
    f.clock.now += 250;
    f.scene.tick(f.clock.now);
    behavior.tickControllersByEntityID(f.scene,
      [f.flight, enemyFlight].flatMap(flight => flight.entityIDs), f.clock.now);
    f.universe.machines.syncFlightDroneEngagement(f.space, f.clock.now);
    drones.tickScene(f.scene, f.clock.now);
    // TO c8 option (2), type 7: a hull destroyed in the real fight fails this precondition by name, not with a TypeError.
    for (const actor of actors) assert.ok(hullOf(actor) && f.npc.getControllerByEntityID(hullOf(actor).itemID)?.currentTargetID > 0,
      "precondition: the configured encounter hull is still in a fight after the native think");
    assert.ok(admitted(), "witness: both sides stay admissible after the native think");
    if (inReachAt === null && inReach()) inReachAt = f.clock.now;
    closestGap = Math.min(closestGap, f.scene.getEntitySurfaceDistance(hullA, hullB));
    assert.ok(withinLeash(), "witness: every hull stays inside its own leash after the native think");
  }
  function windowStep() {
    step();
    for (const actor of actors) if (beforeReady(actor)) {
      assert.equal(JSON.stringify(condition.droneBay(actor)), pendingBays.get(actor.actorID));
      assert.equal(openingOf(actor)?.targetID, targets.get(actor.actorID));
    }
  }
  // TO 03:5x (c4 ruling 3): the producer places the sides 19-25 km apart and they close slowly, so the row's window
  // starts at the first native in-range time. Approach: the same native steps and per-step asserts, bounded by
  // 120 native s (480 steps of 250 ms); then the unchanged 180-step window.
  for (let tick = 0; tick < 480 && inReachAt === null; tick++) windowStep();
  t.diagnostic(`closest gap during the approach: ${Math.round(closestGap)} m`);
  assert.ok(inReachAt !== null, "approach witness: the producer-placed sides come inside each other's weapon reach within 120 native s");
  t.diagnostic(`in weapon reach after ${inReachAt - encounterStartedAt} ms`);
  for (let tick = 0; tick < 180 && launches.filter(row => row.success && row.count).length < 2; tick++) windowStep();
  for (let tick = 0; tick < 4; tick++) step();
  trackPending = false;
  console.log("B21_CONFIGURED_ENCOUNTER_RETRY", JSON.stringify({ encounterID: encounter.encounterID,
    launches, firstArms: [...firstArms], completions: [...completions], reservations,
    shieldDrop: actors.map(actor => shieldAtStart.get(actor.actorID) - shieldOf(hullOf(actor))),
    pendingWork, testSweepMs: 250, responseArrivalJourney: "NOT EXERCISED",
    actors: actors.map(actor => ({ actorID: actor.actorID, hullID: actor.liveEntityID,
      record: openingOf(actor) })) }));
  for (const actor of actors) {
    const hull = hullOf(actor), arm = firstArms.get(hull.itemID);
    const successful = launches.filter(row => row.actorID === actor.actorID && row.success && row.count);
    assert.equal(successful.length, 1, "the existing actor pass launches the configured wing exactly once");
    assert.equal(successful[0].trueLock, true);
    assert.equal(successful[0].targetID, targets.get(actor.actorID));
    assert.ok(completions.has(hull.itemID) && arm);
    assert.ok(arm.atMs >= completions.get(hull.itemID));
    assert.ok(arm.dueAtMs - arm.atMs >= 600 && arm.dueAtMs - arm.atMs <= 1200);
    assert.ok(successful[0].atMs >= arm.dueAtMs);
    assert.ok(successful[0].atMs <= arm.dueAtMs + 1000, "declared existing native cadence <=1s");
    assert.equal(openingOf(actor).encounterPending, false);
    assert.ok(openingOf(actor).completed & 8);
    assert.ok(actor.liveDroneEntityIDs.length > 0);
  }
  assert.ok(reservations.length >= 2);
  assert.ok(reservations.every(row => row.premature === false));
  assert.deepEqual(pendingWork, { reconcile: 0, recall: 0 });
  assert.ok(actors.some(actor => shieldOf(hullOf(actor)) < shieldAtStart.get(actor.actorID)),
    "witness: the encounter produced real weapon damage between the two hulls (no order, no hand-set hit)");
});
