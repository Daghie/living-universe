"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

// 261028 (EveJS retail Destiny tick): visibility is Grid bubble membership. There is no
// per-observer visible set, no delivery transaction, no sessionless warp ingress state and no
// 5-second departure rule (#336): a warping ball leaves an observer's bubble as Evolve re-boxes
// it and is told to the observer by the next bubble update. The cases that pinned those are
// skipped with the upstream change named; their ported equivalents are at the end of the file.

test("an expired LU arrival timer waits for the hull to finish warping", () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const livingWorld = require("./helpers/livingWorld");
  const now = 1800000000000;
  const entity = { itemID: 7001, kind: "ship", nativeNpc: true, mode: "WARP",
    position: { x: 0, y: 0, z: 0 }, radius: 100,
    // 261028: a warp is a Ball in mode WARP past its align (effectStamp >= 0); no warpState.
    effectStamp: 10, activeModuleEffects: new Map(),
    lockedTargets: new Map() };
  const gate = { itemID: 5001, kind: "stargate", radius: 1000,
    position: { x: 299195741400, y: 0, z: 0 } };
  const scene = { systemID: 30000142, sessions: new Map([[1, {}]]),
    getEntityByID: id => id === entity.itemID ? entity : id === gate.itemID ? gate : null,
    getSortedPendingTargetLocks: () => [] };
  const space = { scenes: new Map([[scene.systemID, scene]]) };
  const universe = createLivingUniverseRuntime({ spaceRuntime: space });
  const actor = livingWorld.actor("arriving-pilot", {
    currentSystemID: scene.systemID, liveEntityID: entity.itemID });
  const flight = livingWorld.flight("arriving-flight", [actor], {
    currentSystemID: scene.systemID, phase: universe.PHASE.GATE_ARRIVAL,
    currentNodeIndex: 0, direction: 1,
    materialized: true, entityIDs: [entity.itemID], leadEntityID: entity.itemID,
    nextTransitionAtMs: now - 1 });
  livingWorld.installUniverse({ runtime: universe, actors: [actor], flights: [flight], nowMs: now });
  const route = { kind: "network", systemIDs: [scene.systemID, scene.systemID + 1],
    endpointStationIDs: [], edges: [{ sourceGateID: gate.itemID }] };
  universe.machines.tickPhysical(space, route, flight, now);
  assert.equal(flight.phase, universe.PHASE.GATE_ARRIVAL);
  assert.equal(flight.materialized, true);
  assert.ok(!flight.warpPlan, "the next warp cannot replace the active arrival");
  entity.mode = "STOP";
  entity.effectStamp = 0;
  universe.machines.tickPhysical(space, route, flight, now + 1000);
  assert.equal(flight.phase, universe.PHASE.ALIGNING, "landing releases the next leg");
});

function fixture() {
  const runtime = require("../src/space/runtime");
  const scene = runtime.ensureScene(30000196);
  const entity = {
    itemID: 990100009001, typeID: 24688, groupID: 27, categoryID: 6,
    kind: "ship", nativeNpc: true, systemID: scene.systemID,
    mode: "STOP", position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 }, targetEntityID: 0,
    speedFraction: 0, maxVelocity: 120, mass: 100000000,
    agility: 0.1, inertia: 0.1, alignTime: 13.86, warpSpeedAU: 3,
    radius: 100, movementSerial: 1, movementEpoch: 1,
    lockedTargets: new Map(), pendingTargetLocks: new Map(),
    targetedBy: new Set(), activeModuleEffects: new Map(),
    moduleReactivationLocks: new Map(),
  };
  scene.dynamicEntities.set(entity.itemID, entity);
  return { runtime, scene, entity, destination: { x: 299195741400, y: 0, z: 0 } };
}

function observedDeparture(ingress, check, position = { x: 0, y: 0, z: 0 }, destination = null) {
  const f = fixture();
  const { scene, entity } = f;
  // A slow hull crosses the grid below 50 Mm between canonical one-second
  // native samples; a 3 AU/s hull jumps from on-grid to 65 Mm in one sample.
  entity.warpSpeedAU = 1;
  entity.position = { ...position };
  entity.targetPoint = { ...position };
  f.destination = destination ? { ...destination } : { ...f.destination, y: position.y, z: position.z };
  const observer = { ...entity, itemID: entity.itemID + 1, position: { ...position } };
  const session = { clientID: 336, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: scene.systemID, shipID: observer.itemID,
    visibleDynamicEntityIDs: new Set([entity.itemID]),
  } };
  const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
  const originalSend = scene.sendDestinyUpdates;
  const sent = [];
  let removeDelivery = "accept";
  let heldDelivery = null;
  scene.dynamicEntities.set(observer.itemID, observer);
  scene.reconcileEntityPublicGrid(observer);
  scene.sessions.set(session.clientID, session);
  scene.sendDestinyUpdates = (recipient, updates, _wait, options = {}) => {
    assert.equal(recipient, session);
    // Visibility removals travel inside the normal marshalled PackagedAction.
    const actions = updates.flatMap(update => {
      const packaged = inspectPackagedActionPayload(update.payload);
      return packaged ? packaged.actions.map(([stamp, payload]) => ({ stamp,
        payload: [String(payload[0]), payload[1]] })) : [update];
    });
    sent.push(...actions);
    const stamp = updates[0].stamp;
    if (actions.some(update => update.payload[0] === "RemoveBalls")) {
      if (removeDelivery === "reject") return null;
      if (removeDelivery === "hold") { heldDelivery = options; return stamp; }
    }
    options.onDeliveryCommit?.({ highestStamp: stamp });
    return stamp;
  };
  try {
    const options = { forceImmediateStart: true, ignoreWarpDisruptionField: true };
    if (ingress) {
      assert.equal(scene.startSessionlessWarpIngress(entity, f.destination, options).success, true);
      assert.equal(entity.sessionlessWarpIngress.useNativeWarpProfile, true);
    } else {
      assert.equal(scene.warpDynamicEntityToPoint(entity, f.destination, options).success, true);
      assert.equal(scene.forceStartPendingWarp(entity).success, true);
    }
    check({ ...f, observer, session, sent,
      setRemoveDelivery: value => { removeDelivery = value; },
      getHeldDelivery: () => heldDelivery });
  } finally {
    scene.sendDestinyUpdates = originalSend;
    scene.sessions.delete(session.clientID);
    scene.dynamicEntities.delete(observer.itemID);
    scene.dynamicEntities.delete(entity.itemID);
  }
}

// Owner rule (27 Oct 2026, #336): five seconds after a ship actually enters
// warp it is gone from the overview, wherever its trajectory is by then.
const DEPARTURE_VISIBLE_MS = 5000;

// 261028: skipped. the 5-second departure rule (#336) and the per-pass visibility delta it measured are gone: visibility is Grid bubble membership (upstream retail Destiny tick, 6f2c73b66). See the ported departure case at the end.
for (const ingress of [false, true]) {
  test.skip(`${ingress ? "native LU ingress" : "ordinary native NPC"} sends WarpTo then leaves the overview within 5 s without re-add`, { skip }, t => {
    observedDeparture(ingress, ({ runtime, scene, entity, session, sent,
      setRemoveDelivery, getHeldDelivery }) => {
      assert.ok(sent.some(update => update.payload[0] === "WarpTo" &&
        update.payload[1][0] === entity.itemID), "the observer receives the native WarpOut trajectory");
      assert.ok(!sent.some(update => update.payload[0] === "RemoveBalls"),
        "warp preparation must not remove the departure ball");
      const start = entity.warpState.startTimeMs;
      const end = start + entity.warpState.durationMs;
      const observerGrid = scene.resolveVisibilityClusterKeyForSession(session);
      let exitAt = null;
      let visibleSteps = 0;
      let gridExitAt = null;
      for (let now = start + 100; now < end; now += 100) {
        runtime._testing.advanceMovementForTesting(entity, scene, 0.1, now);
        scene.reconcileEntityPublicGrid(entity);
        scene.reconcileEntityBubble(entity, { publicGridReconciled: true });
        scene.ensurePublicGridComposition();
        const onGrid = scene.getPublicGridClusterKeyForPosition(entity.position) === observerGrid;
        if (!onGrid && gridExitAt === null) gridExitAt = now;
        const delta = scene.buildDynamicVisibilityDeltaForSession(session, now);
        if (onGrid && now - start < DEPARTURE_VISIBLE_MS) {
          visibleSteps += 1;
          assert.ok(!delta.removedIDs.includes(entity.itemID), "WarpOut stays visible while it plays");
        } else {
          assert.ok(delta.removedIDs.includes(entity.itemID),
            `the NPC must leave the overview by ${DEPARTURE_VISIBLE_MS} ms after warp start ` +
            `(still visible at ${now - start} ms, ${Math.round(entity.position.x / 1000)} km out, onGrid=${onGrid})`);
          exitAt = now;
          break;
        }
      }
      assert.ok(visibleSteps > 0, "the warp has an on-grid presentation before removal");
      assert.ok(exitAt !== null, "the departure is removed before landing");
      assert.ok(exitAt - start <= DEPARTURE_VISIBLE_MS, "removal is no later than 5 s after warp start");
      assert.equal(gridExitAt, null, "this slow hull is still on the observer grid at 5 s, so the timer removed it");
      t.diagnostic(JSON.stringify({ exitAfterMs: exitAt - start, exitPosition: entity.position,
        observerPosition: scene.getShipEntityForSession(session).position, visibleSteps }));
      assert.equal(entity.mode, "WARP");
      assert.ok(entity.position.x < 50000000, "no 50,000 km departure grace remains");
      assert.equal(scene.getEntityByID(entity.itemID), entity, "observer removal does not delete the simulated ship");

      setRemoveDelivery("reject");
      scene.syncDynamicVisibilityForSession(session, exitAt);
      assert.ok(sent.some(update => update.payload[0] === "RemoveBalls"), "normal delta delivery sends removal");
      assert.ok(session._space.visibleDynamicEntityIDs.has(entity.itemID), "rejected delivery preserves committed membership");
      setRemoveDelivery("hold");
      scene.syncDynamicVisibilityForSession(session, exitAt + 1);
      assert.ok(getHeldDelivery(), "a rejected removal is retried");
      assert.ok(session._space.visibleDynamicEntityIDs.has(entity.itemID), "deferred delivery cannot retire membership early");
      getHeldDelivery().onDeliveryRollback();
      assert.ok(session._space.visibleDynamicEntityIDs.has(entity.itemID));
      setRemoveDelivery("accept");
      scene.syncDynamicVisibilityForSession(session, exitAt + 2);
      assert.ok(!session._space.visibleDynamicEntityIDs.has(entity.itemID), "only delivery commit retires membership");
      for (let now = exitAt + 1000; now <= end + 1000; now += 1000) {
        runtime._testing.advanceMovementForTesting(entity, scene, 1, now);
        // Match the production tick: landing reconciles the public grid and bubble.
        scene.reconcileEntityPublicGrid(entity);
        scene.reconcileEntityBubble(entity, { publicGridReconciled: true });
        scene.ensurePublicGridComposition();
        const delta = scene.buildDynamicVisibilityDeltaForSession(session, now);
        assert.ok(!delta.addedEntities.some(added => added.itemID === entity.itemID),
          "the rest of the trajectory and landing must not flicker the NPC back into view");
      }
    }, { x: 0, y: 1000000000000, z: 1000000000000 });
  });
}

// 261028: skipped. it pinned the 5-second departure rule's exception and buildDynamicVisibilityDeltaForSession, both gone with the retail Destiny tick (visibility is Grid bubble membership).
test.skip("a short warp that lands on the observer grid stays visible past 5 s", { skip }, () => {
  observedDeparture(false, ({ runtime, scene, entity, session }) => {
    const observerGrid = scene.resolveVisibilityClusterKeyForSession(session);
    assert.equal(scene.getPublicGridClusterKeyForPosition(entity.warpState.targetPoint), observerGrid,
      "fixture: the warp ends on the observer grid");
    const start = entity.warpState.startTimeMs;
    const end = start + entity.warpState.durationMs;
    assert.ok(end - start > DEPARTURE_VISIBLE_MS, "fixture: the hop lasts longer than the departure window");
    for (let now = start + 100; now <= end + 2000; now += 100) {
      runtime._testing.advanceMovementForTesting(entity, scene, 0.1, now);
      scene.reconcileEntityPublicGrid(entity);
      scene.reconcileEntityBubble(entity, { publicGridReconciled: true });
      scene.ensurePublicGridComposition();
      const delta = scene.buildDynamicVisibilityDeltaForSession(session, now);
      assert.ok(!delta.removedIDs.includes(entity.itemID),
        `a ship landing where the observer can see it is never dropped (${now - start} ms)`);
    }
    assert.equal(entity.mode, "STOP", "the hop landed");
  }, { x: 0, y: 1000000000000, z: 1000000000000 }, { x: 1000000, y: 1000000000000, z: 1000000000000 });
});

// 261028: skipped. syncDynamicVisibilityForSession and visibleDynamicEntityIDs are gone; ported below.
test.skip("a ship dematerialised mid-warp without a broadcast is still removed from the observer", { skip }, () => {
  observedDeparture(true, ({ runtime, scene, entity, session, sent }) => {
    const start = entity.warpState.startTimeMs;
    for (let now = start + 100; now <= start + 2000; now += 100) {
      runtime._testing.advanceMovementForTesting(entity, scene, 0.1, now);
    }
    assert.ok(session._space.visibleDynamicEntityIDs.has(entity.itemID), "fixture: still visible at 2 s");
    // LU flight cleanup (virtual crossing, gate jump, warp timeout) removes the
    // hull with broadcast off; the next visibility pass must still tell the client.
    scene.removeDynamicEntity(entity.itemID, { broadcast: false, persistSpaceState: false });
    assert.equal(scene.getEntityByID(entity.itemID), null);
    scene.syncDynamicVisibilityForSession(session, start + 2100);
    const removal = sent.find(update => update.payload[0] === "RemoveBalls");
    assert.ok(removal, "the observer receives RemoveBalls for the dematerialised ship");
    assert.ok(JSON.stringify(removal.payload[1], (_k, v) => typeof v === "bigint" ? Number(v) : v)
      .includes(String(entity.itemID)), "the removal names the dematerialised ship");
    assert.ok(!session._space.visibleDynamicEntityIDs.has(entity.itemID), "membership is retired");
  }, { x: 0, y: 1000000000000, z: 1000000000000 });
});

test("a fleeing NPC warps off the grid, not to a point on it", () => {
  const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
  const npcRuntime = require("../src/space/npc/npcRuntime");
  // Visibility is Grid bubble membership now: the box is the whole grid, with
  // no nearby-grid allowance on top.
  const { GRID_BUBBLE_BOX_METERS: PUBLIC_GRID_BOX_METERS } =
    require("../src/space/destiny/visibility/gridBubbles");
  const { tryNpcFleeWarp, NPC_FLEE_WARP_DELAY_MS } = behaviorLoop.__testing;
  const nowMs = 1_800_000_000_000;
  const controller = { entityID: 9_500_010 };
  const hull = { itemID: 9_500_010, kind: "ship", mode: "STOP", position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map(), lockedTargets: new Map(),
    pendingTargetLocks: new Map() };
  const threat = { itemID: 9_500_011, kind: "ship", position: { x: 9_000, y: 0, z: 0 } };
  // Only the warp command matters here; every scene command before it is a no-op.
  const scene = new Proxy({ systemID: 30001269, getEntityByID: () => null }, {
    get: (target, key) => key in target ? target[key] : () => null });
  const original = npcRuntime.warpToPoint;
  const warps = [];
  npcRuntime.warpToPoint = (entityID, point) => { warps.push({ entityID, point }); return { success: true, data: {} }; };
  try {
    tryNpcFleeWarp(scene, hull, controller, threat, nowMs);
    const result = tryNpcFleeWarp(scene, hull, controller, threat, nowMs + NPC_FLEE_WARP_DELAY_MS);
    assert.equal(result.success, true);
  } finally { npcRuntime.warpToPoint = original; }
  assert.equal(warps.length, 1);
  const { point } = warps[0];
  assert.ok(point.x < 0, "it warps away from the threat");
  const travelled = Math.hypot(point.x, point.y, point.z);
  // Farther than any grid the observer can see: its own box corner to corner.
  const onGridLimit = PUBLIC_GRID_BOX_METERS * Math.sqrt(3);
  assert.ok(travelled > onGridLimit,
    `a flee warp of ${Math.round(travelled / 1000)} km lands on the grid the attacker can still see`);
});

// 261028: skipped. canSessionSeePlayerWarpingDynamicEntity and the departure-bubble transient allowance are gone: a warping ball is in whatever Grid bubble Evolve has re-boxed it to.
test.skip("player departure keeps its stock transient allowance off grid", { skip }, () => {
  observedDeparture(false, ({ scene, entity, observer, session }) => {
    const now = entity.warpState.startTimeMs;
    const player = { ...entity, nativeNpc: false, session: { _space: {} },
      departureBubbleID: 1, departureBubbleVisibleUntilMs: now + 60000 };
    const playerScene = Object.create(scene);
    playerScene.getAttachedPlayerWatcherWarpStartRecord = () => ({ stamp: 1 });
    playerScene.resolveAttachedPlayerWatcherWarpPresentationSnapshotAtStamp = () => ({ position: player.position });
    playerScene.resolveVisibilityClusterKeyForSession = () => "departure";
    playerScene.getPublicGridClusterKeyForPosition = () => "off-grid";
    assert.deepEqual(observer.position, { x: 0, y: 0, z: 0 });
    player.position = { x: 20000000, y: 0, z: 0 };
    assert.equal(playerScene.canSessionSeePlayerWarpingDynamicEntity(session, player, now), true);
    player.position = { x: 60000000, y: 0, z: 0 };
    assert.equal(playerScene.canSessionSeePlayerWarpingDynamicEntity(session, player, now), false);
  });
});

// 261028: skipped. sessionlessWarpIngress and warpState.durationMs are gone; ported below.
test.skip("LU arrival follows the same warp duration advertised to the observer", { skip }, () => {
  const { runtime, scene, entity, destination } = fixture();
  try {
    const result = scene.startSessionlessWarpIngress(entity, destination, {
      visibilitySuppressMs: 250, ingressDurationMs: 2500,
      ignoreWarpDisruptionField: true,
    });
    assert.equal(result.success, true, result.errorMsg);
    assert.equal(entity.sessionlessWarpIngress.durationMs, entity.warpState.durationMs,
      "the server must not finish a 2 AU arrival before the client's warp profile");
    const start = entity.warpState.startTimeMs;
    for (let elapsed = 1000; elapsed <= 4000; elapsed += 1000) {
      runtime._testing.advanceMovementForTesting(entity, scene, 1, start + elapsed);
    }
    assert.equal(entity.mode, "WARP", "the original short ingress deadline cannot stop the ship");
    assert.ok(entity.position.x < destination.x, "the hull has not reached the destination yet");
    for (let elapsed = 5000; elapsed <= 60000 && entity.mode === "WARP"; elapsed += 1000) {
      runtime._testing.advanceMovementForTesting(entity, scene, 1, start + elapsed);
    }
    assert.equal(entity.mode, "STOP", "the native warp eventually lands");
    assert.equal(entity.sessionlessWarpIngress, null);
  } finally { scene.dynamicEntities.delete(entity.itemID); }
});

// 261028: skipped. entity.pendingWarp is gone; ported below.
test.skip("an existing NPC accelerates and aligns before leaving", { skip }, () => {
  const { scene, entity, destination } = fixture();
  const npcRuntime = require("../src/space/npc/npcRuntime");
  const npcService = require("../src/space/npc/npcService");
  const original = npcService.getControllerByEntityID;
  npcService.getControllerByEntityID = () => ({ systemID: scene.systemID });
  try {
    const result = npcRuntime.warpToPoint(entity.itemID, destination, {
      forceImmediateStart: false, ingressDurationMs: 2500, ignoreWarpDisruptionField: true,
    });
    assert.equal(result.success, true, result.errorMsg);
    assert.ok(entity.pendingWarp, "a stationary battleship still needs to align");
    assert.deepEqual(entity.velocity, { x: 0, y: 0, z: 0 },
      "requesting warp must not instantly give the hull full speed");
  } finally {
    npcService.getControllerByEntityID = original;
    scene.dynamicEntities.delete(entity.itemID);
  }
});

function visibleAt(scene, entity, { accepted = false, sameGrid = false } = {}) {
  const session = { _space: { shipID: 990100009002,
    visibleDynamicEntityIDs: new Set(accepted ? [entity.itemID] : []) } };
  const observer = { x: 0, y: 0, z: 0 };
  const originalObserverGrid = scene.resolveVisibilityClusterKeyForSession;
  const originalEntityGrid = scene.getPublicGridClusterKeyForPosition;
  scene.resolveVisibilityClusterKeyForSession = () => "observer-grid";
  scene.getPublicGridClusterKeyForPosition = () => sameGrid ? "observer-grid" : "another-grid";
  try {
    return scene.canSessionSeeSessionlessWarpingDynamicEntity(session, entity,
      scene.getCurrentSimTimeMs(), { visibilityPositionOverride: observer });
  } finally {
    scene.resolveVisibilityClusterKeyForSession = originalObserverGrid;
    scene.getPublicGridClusterKeyForPosition = originalEntityGrid;
  }
}

// 261028: skipped. canSessionSeeSessionlessWarpingDynamicEntity is gone; an arriving warp ball is added by the bubble update when it enters the observer's bubble (ported below).
test.skip("an observer acquires an arriving NPC while it is still in native warp", { skip }, () => {
  const { scene, entity, destination } = fixture();
  try {
    assert.equal(scene.warpDynamicEntityToPoint(entity, destination, {
      forceImmediateStart: true, ignoreWarpDisruptionField: true,
    }).success, true);
    assert.equal(scene.forceStartPendingWarp(entity).success, true);
    entity.position = { x: 100000, y: 0, z: 0 };
    assert.equal(visibleAt(scene, entity, { sameGrid: true }), true,
      "the arrival must be acquired in WARP, before STOP removes the WarpIn effect");
  } finally { scene.dynamicEntities.delete(entity.itemID); }
});

// 261028: skipped. canSessionSeeSessionlessWarpingDynamicEntity and the 50,000 km departure allowance are gone; a departing ball leaves by re-box (ported below).
test.skip("a departing NPC leaves observer visibility after warping off grid", { skip }, () => {
  const { scene, entity, destination } = fixture();
  try {
    assert.equal(scene.warpDynamicEntityToPoint(entity, destination, {
      forceImmediateStart: true, ignoreWarpDisruptionField: true,
    }).success, true);
    assert.equal(scene.forceStartPendingWarp(entity).success, true);
    entity.position = { x: 20000000, y: 0, z: 0 };
    assert.equal(visibleAt(scene, entity, { accepted: true }), false,
      "an off-grid NPC must leave the overview after warp-out, without a 50,000 km allowance");
    entity.position = { x: 60000000, y: 0, z: 0 };
    assert.equal(visibleAt(scene, entity, { accepted: true }), false,
      "departure visibility remains bounded");
  } finally { scene.dynamicEntities.delete(entity.itemID); }
});
for (const ingress of [true, false]) {
  // 261028: skipped. buildDynamicVisibilityDeltaForSession, buildAddBallsUpdatesForSession and the
  // sessionless acquire pass are gone; ported below.
  test.skip(`${ingress ? "LU ingress" : "ordinary NPC warp"} acquires an uninterrupted native arrival`, { skip }, () => {
    const { runtime, scene, entity, destination } = fixture();
    const observer = { ...entity, itemID: entity.itemID + 1, position: destination };
    const session = { socket: { destroyed: false }, _space: {
      initialStateSent: true, shipID: observer.itemID, visibleDynamicEntityIDs: new Set(),
    } };
    scene.dynamicEntities.set(observer.itemID, observer);
    try {
      if (ingress) {
        assert.equal(scene.startSessionlessWarpIngress(entity, destination, {
          ignoreWarpDisruptionField: true,
        }).success, true);
      } else {
        assert.equal(scene.warpDynamicEntityToPoint(entity, destination, {
          forceImmediateStart: true, ignoreWarpDisruptionField: true,
        }).success, true);
        assert.equal(scene.forceStartPendingWarp(entity).success, true);
      }
      const start = entity.warpState.startTimeMs;
      const end = start + entity.warpState.durationMs;
      let acquiredAt = null;
      for (let now = start + 100; now < end; now += 100) {
        runtime._testing.advanceMovementForTesting(entity, scene, 0.1, now);
        if (scene.canSessionSeeSessionlessWarpingDynamicEntity(session, entity, now)) {
          acquiredAt = now;
          break;
        }
      }
      assert.ok(acquiredAt !== null, "the destination observer acquires the ship before landing");
      assert.ok(end - acquiredAt >= 5000,
        `arrival needs a visible braking approach, acquired only ${end - acquiredAt}ms before landing`);
      const delta = scene.buildDynamicVisibilityDeltaForSession(session, acquiredAt);
      assert.ok(delta.addedEntities.some(added => added.itemID === entity.itemID),
        "the full visibility pass must actually acquire the inbound ship");
      const presentation = scene.buildAddBallsUpdatesForSession(session, [entity], {
        freshAcquire: true, nowMs: acquiredAt,
      });
      assert.deepEqual(presentation.updates.map(update => update.payload[0]), ["AddBalls2"],
        "a native inbound WARP ball must retain its encoded trajectory without movement setters");
      const state = presentation.updates[0].payload[1][0][0];
      assert.equal(state.readBigInt64LE(5), BigInt(entity.itemID));
      assert.equal(state.readUInt8(13), 3, "the client must load a WARP model, which starts WarpIn");
      const mixed = scene.buildAddBallsUpdatesForSession(session, [entity, observer], {
        freshAcquire: true, nowMs: acquiredAt,
      });
      assert.ok(mixed.updates.some(update => update.payload[0] === "SetBallMass" &&
        update.payload[1][0] === observer.itemID), "other newly visible ships still receive their setup");
    } finally {
      scene.dynamicEntities.delete(entity.itemID);
      scene.dynamicEntities.delete(observer.itemID);
    }
  });
}

// ---------------------------------------------------------------------------
// 261028: the same behaviours on the retail Destiny tick. An observer is a session of the scene
// that has had its SetState (markGridBubbleStateSent); a warp order is queued and applied by the
// next tick's doPreTick; what the observer's client was sent is read from the tick's batches.
// ---------------------------------------------------------------------------

const GRID_FAR = { y: 1000000000000, z: 1000000000000 };

function observedWorld(t, { entityAt, observerAt }) {
  const runtime = require("../src/space/runtime");
  const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
  const base = fixture();
  const { scene, entity } = base;
  scene.dynamicEntities.delete(entity.itemID);
  entity.position = { ...entityAt };
  entity.targetPoint = { ...entityAt };
  const observer = { ...entity, itemID: entity.itemID + 1, position: { ...observerAt },
    targetPoint: { ...observerAt }, lockedTargets: new Map(), pendingTargetLocks: new Map(),
    targetedBy: new Set(), activeModuleEffects: new Map(), moduleReactivationLocks: new Map() };
  const notifications = [];
  const session = { clientID: 336, socket: { destroyed: false },
    sendNotification(...args) { notifications.push(args); },
    _space: { initialStateSent: true, systemID: scene.systemID, shipID: observer.itemID } };
  assert.equal(scene.spawnDynamicEntity(entity, { broadcast: false }).success, true);
  assert.equal(scene.spawnDynamicEntity(observer, { broadcast: false }).success, true);
  scene.sessions.set(session.clientID, session);
  // What its SetState would do: the client knows its Grid bubble.
  scene.markGridBubbleStateSent(session);
  const cleanup = () => {
    scene.forgetGridBubbleObserver(session);
    scene.sessions.delete(session.clientID);
    for (const id of [entity.itemID, observer.itemID]) {
      if (scene.dynamicEntities.has(id)) {
        scene.removeDynamicEntity(id, { broadcast: false, persistSpaceState: false });
      }
    }
  };
  t.after(cleanup);
  // The updates the observer's client received since the last call, by name.
  const drain = () => {
    const out = [];
    const add = (payload, depth = 0) => {
      if (!Array.isArray(payload)) return;
      const name = Buffer.isBuffer(payload[0]) ? payload[0].toString("utf8") : String(payload[0]);
      const packaged = name === "PackagedAction" && depth < 4 ? inspectPackagedActionPayload(payload) : null;
      if (packaged) {
        for (const [, inner] of packaged.actions) add(inner, depth + 1);
        return;
      }
      out.push({ name, args: payload[1] });
    };
    for (const [name, , tuple] of notifications.splice(0)) {
      if (name !== "DoDestinyUpdate") continue;
      const list = Array.isArray(tuple) && tuple[0] && tuple[0].items;
      for (const item of Array.isArray(list) ? list : []) add(item[1]);
    }
    return out;
  };
  // A scene's first tick is Evolve only and sends nothing.
  const tick = () => scene.tick((Number(scene.lastWallclockTickAt) || scene.getCurrentWallclockMs()) + 1000);
  tick();
  tick();
  drain();
  const text = value => JSON.stringify(value, (_k, v) => typeof v === "bigint" ? Number(v) : v);
  const names = (updates, name) => updates.filter(u => u.name === name && text(u.args).includes(String(entity.itemID)));
  return { runtime, scene, entity, observer, session, tick, drain, names, destination: base.destination,
    cleanup, text };
}

// An LU ingress is retail's EntityWarpIn: the hull is in warp at once, already far along its
// curve. An ordinary NPC warp aligns first, in mode WARP with a negative effectStamp.
function startWarp(scene, entity, destination, ingress) {
  const options = { ignoreWarpDisruptionField: true };
  if (ingress) {
    assert.equal(scene.startSessionlessWarpIngress(entity, destination, options).success, true);
  } else {
    assert.equal(scene.warpDynamicEntityToPoint(entity, destination, options).success, true);
  }
}

for (const ingress of [false, true]) {
  test(`${ingress ? "native LU ingress" : "ordinary native NPC"} leaves the overview when it leaves the grid and is not re-added (retail tick)`, { skip }, t => {
    const f = observedWorld(t, { entityAt: { x: 0, ...GRID_FAR }, observerAt: { x: 0, ...GRID_FAR } });
    assert.equal(f.entity.bubbleID, f.observer.bubbleID, "fixture: on the observer's grid");
    startWarp(f.scene, f.entity, { ...f.destination, ...GRID_FAR }, ingress);
    let warpToAt = null;
    let removedAt = null;
    let modeAtRemoval = null;
    let readded = false;
    let landedAt = null;
    for (let step = 1; step <= 90 && landedAt === null; step += 1) {
      f.tick();
      const updates = f.drain();
      if (warpToAt === null && f.names(updates, "WarpTo").length > 0) warpToAt = step;
      if (removedAt === null && f.names(updates, "RemoveBalls").length > 0) {
        removedAt = step;
        modeAtRemoval = f.entity.mode;
        // An ordinary warp aligns on the grid, so its WarpTo reaches the observer before the
        // removal; an ingress is far along its curve at the first Evolve, so its WarpTo goes to the
        // bubble it is already in and the observer only ever sees the removal.
        if (!ingress) assert.ok(warpToAt !== null && warpToAt <= removedAt, "WarpTo reaches the observer first, then the removal");
      } else if (removedAt !== null && f.names(updates, "AddBalls2").length > 0) {
        readded = true;
      }
      if (f.entity.mode !== "WARP" && step > 3) landedAt = step;
    }
    if (!ingress) assert.ok(warpToAt !== null, "the observer receives the native WarpOut trajectory");
    assert.ok(removedAt !== null, "the departure leaves the observer's overview");
    assert.equal(modeAtRemoval, "WARP", "removed while it warps, not at landing");
    assert.equal(readded, false, "the rest of the trajectory and landing must not flicker the NPC back into view");
    assert.equal(f.scene.getEntityByID(f.entity.itemID), f.entity, "observer removal does not delete the simulated ship");
    assert.equal(f.entity.mode, "STOP", "the warp landed");
  });
}

test("a ship dematerialised mid-warp without a broadcast is still removed from the observer (retail tick)", { skip }, t => {
  const f = observedWorld(t, { entityAt: { x: 0, ...GRID_FAR }, observerAt: { x: 0, ...GRID_FAR } });
  // An ordinary warp aligns first, so the hull is in warp and still on the observer's grid.
  startWarp(f.scene, f.entity, { ...f.destination, ...GRID_FAR }, false);
  f.tick();
  f.tick();
  f.drain();
  assert.equal(f.entity.mode, "WARP", "fixture: the warp has started");
  assert.equal(f.entity.bubbleID, f.observer.bubbleID, "fixture: still on the observer's grid");
  // LU flight cleanup (virtual crossing, gate jump, warp timeout) removes the hull with
  // broadcast off; the next bubble update must still tell the client.
  f.scene.removeDynamicEntity(f.entity.itemID, { broadcast: false, persistSpaceState: false });
  assert.equal(f.scene.getEntityByID(f.entity.itemID), null);
  f.tick();
  const removal = f.names(f.drain(), "RemoveBalls");
  assert.ok(removal.length > 0, "the observer receives RemoveBalls for the dematerialised ship");
});

test("an existing NPC accelerates and aligns before leaving (retail tick)", { skip }, t => {
  const f = observedWorld(t, { entityAt: { x: 0, ...GRID_FAR }, observerAt: { x: 0, ...GRID_FAR } });
  const { isAligningForWarp } = require("../src/space/destiny/simulation/evolve");
  const npcRuntime = require("../src/space/npc/npcRuntime");
  const npcService = require("../src/space/npc/npcService");
  const original = npcService.getControllerByEntityID;
  npcService.getControllerByEntityID = () => ({ systemID: f.scene.systemID });
  try {
    const result = npcRuntime.warpToPoint(f.entity.itemID, f.destination, {
      forceImmediateStart: false, ingressDurationMs: 2500, ignoreWarpDisruptionField: true,
    });
    assert.equal(result.success, true, result.errorMsg);
    assert.deepEqual(f.entity.velocity, { x: 0, y: 0, z: 0 },
      "requesting warp must not instantly give the hull full speed");
    f.tick();
    // 261028: no pendingWarp; the order applies in the next tick's doPreTick and the Ball is in
    // mode WARP, aligning (effectStamp < 0), until it has turned onto the warp vector.
    assert.equal(f.entity.mode, "WARP");
    assert.ok(isAligningForWarp(f.entity), "a stationary battleship still needs to align");
    assert.ok(Math.hypot(f.entity.velocity.x, f.entity.velocity.y, f.entity.velocity.z) < f.entity.maxVelocity,
      "it accelerates under the ordinary movement solver");
  } finally {
    npcService.getControllerByEntityID = original;
  }
});

test("LU arrival is not cut short by the ingress deadline and lands on the native warp", { skip }, t => {
  const f = observedWorld(t, { entityAt: { x: 0, ...GRID_FAR }, observerAt: { x: 0, ...GRID_FAR } });
  const destination = { ...f.destination, ...GRID_FAR };
  const result = f.scene.startSessionlessWarpIngress(f.entity, destination, {
    visibilitySuppressMs: 250, ingressDurationMs: 2500, ignoreWarpDisruptionField: true,
  });
  assert.equal(result.success, true, result.errorMsg);
  // 261028: the arrival is retail's EntityWarpIn on the same Evolve as every client; there is no
  // separate ingress state whose duration could drift from the advertised warp.
  assert.equal(f.entity.sessionlessWarpIngress, undefined);
  for (let step = 1; step <= 4; step += 1) f.tick();
  assert.equal(f.entity.mode, "WARP", "the original short ingress deadline cannot stop the ship");
  assert.ok(f.entity.position.x < destination.x, "the hull has not reached the destination yet");
  for (let step = 5; step <= 90 && f.entity.mode === "WARP"; step += 1) f.tick();
  assert.equal(f.entity.mode, "STOP", "the native warp eventually lands");
});

for (const ingress of [true, false]) {
  test(`${ingress ? "LU ingress" : "ordinary NPC warp"} reaches an observer at the destination in native warp`, { skip }, t => {
    const destination = { x: 299195741400, ...GRID_FAR };
    const f = observedWorld(t, { entityAt: { x: 0, ...GRID_FAR }, observerAt: destination });
    startWarp(f.scene, f.entity, destination, ingress);
    let acquiredStep = null;
    let landedStep = null;
    let state = null;
    for (let step = 1; step <= 90 && landedStep === null; step += 1) {
      f.tick();
      const added = f.names(f.drain(), "AddBalls2");
      if (added.length > 0 && acquiredStep === null) {
        acquiredStep = step;
        state = added[0].args[0][0];
      }
      if (f.entity.mode !== "WARP" && step > 3) landedStep = step;
    }
    assert.ok(acquiredStep !== null, "the destination observer acquires the ship before landing");
    assert.ok(landedStep - acquiredStep >= 5,
      `arrival needs a visible braking approach, acquired only ${landedStep - acquiredStep} s before landing`);
    assert.equal(state.readBigInt64LE(5), BigInt(f.entity.itemID));
    assert.equal(state.readUInt8(13), 3, "the client must load a WARP model, which starts WarpIn");
  });
}
