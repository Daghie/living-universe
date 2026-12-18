"use strict";

// The Imperial Procession easter egg.
//
// The doctrine legality of the three hulls is already covered by
// npcDoctrineFitIntegrity.test.js, which sweeps every catalog registered in
// npcCatalogRegistry -- registering the catalog is what covers it. So what is
// left to check here is the part a legality sweep cannot see: that the hulls
// are unarmed and worthless, that the formation holds its shape, and that the tick is
// free in every system that is not Amarr.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const referenceData = require("./helpers/referenceData");

// Two different prerequisites, and conflating them is what made the first
// version of this file fail rather than skip. The item registry is enough to
// author a doctrine and resolve a SKIN; finding Amarr and its stations needs a
// generated world, which only the world lane has.
const reference = referenceData.linkReferenceData();
const skip = reference.available ? false : reference.reason;

const world = referenceData.linkWorldData();
const skipWorld = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const catalog = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/imperialProcessionDoctrineCatalog",
));
const processionModule = require(path.join(
  repoRoot,
  "server/src/_secondary/imperialProcession",
));

// The geometry is pure and needs no engine. Everything stateful is built
// through the factory with the real services injected, which is also the proof
// that the module reaches into nothing stock on its own.
const internals = {
  ...processionModule,
  ...buildProcession()._testing,
};

function buildProcession(overrides = {}) {
  return processionModule.createImperialProcession({
    worldData: require(path.join(repoRoot, "server/src/space/worldData")),
    npcService: require(path.join(repoRoot, "server/src/space/npc/npcService")),
    npcRuntime: require(path.join(repoRoot, "server/src/space/npc/npcRuntime")),
    npcStore: require(path.join(repoRoot, "server/src/space/npc/nativeNpcStore")),
    cosmetics: require(path.join(repoRoot, "server/src/services/ship/shipCosmeticsState")),
    roster: catalog.PROCESSION_ROSTER,
    log: { info() {}, warn() {} },
    isEnabled: () => false,
    ...overrides,
  });
}

const procession = buildProcession();

test("the roster is one Avatar, two Aeons and four Revelation Navy Issues", { skip }, () => {
  const byProfileID = new Map(
    catalog.getImperialProcessionGeneratedRows("npcProfiles")
      .map((row) => [row.profileID, row]),
  );
  const expected = [
    ["imperial_procession_flagship", "Avatar", 1],
    ["imperial_procession_guard", "Aeon", 2],
    ["imperial_procession_escort", "Revelation Navy Issue", 4],
  ];

  assert.equal(catalog.PROCESSION_ROSTER.length, expected.length);
  let total = 0;
  for (const [index, [profileID, hullName, amount]] of expected.entries()) {
    const rosterEntry = catalog.PROCESSION_ROSTER[index];
    assert.equal(rosterEntry.profileID, profileID);
    assert.equal(rosterEntry.amount, amount);

    const hull = catalog.HULLS.find((entry) => entry.profileID === profileID);
    assert.equal(hull.hull, hullName);
    assert.ok(byProfileID.has(profileID), `${profileID} has no profile row`);
    total += amount;
  }
  assert.equal(total, 7);
});

// The whole premise. A hull that can shoot is a hull that will eventually shoot
// somebody, and an easter egg that pays a bounty is an ISK faucet on a target
// that cannot fight back.
test("every hull is unarmed, unrewarding and cannot auto-aggress", { skip }, () => {
  for (const doctrine of catalog.getImperialProcessionDoctrines()) {
    assert.deepEqual(doctrine.charges || [], [], `${doctrine.doctrineID} carries ammunition`);
    assert.deepEqual(doctrine.droneBay || [], [], `${doctrine.doctrineID} carries drones`);
    for (const module of doctrine.modules || []) {
      assert.notEqual(
        module.moduleRole,
        "weapon",
        `${doctrine.doctrineID} carries a weapon`,
      );
    }
  }

  for (const row of catalog.getImperialProcessionGeneratedRows("npcProfiles")) {
    assert.equal(row.bounty, 0, `${row.profileID} pays a bounty`);
    assert.equal(row.behaviorProfileID, catalog.PROCESSION_BEHAVIOR_PROFILE_ID);
  }

  for (const row of catalog.getImperialProcessionGeneratedRows("npcLoadouts")) {
    assert.equal(row.governance.fittedModuleDropChance, 0);
    assert.equal(row.governance.cargoSurvivalChance, 0);
  }

  const [behavior] = catalog.getImperialProcessionGeneratedRows("npcBehaviorProfiles");
  assert.equal(behavior.autoAggro, false);
  assert.deepEqual(behavior.autoAggroTargetClasses, []);
});

// Asserting `bounty === 0` on the profile row is not enough, and believing it
// was is what let this ship broken once: npcPresentation treats a zero as
// "unset" and prices the hull off its class, so all seven capitals resolved to
// 1,500,000 ISK apiece on a respawning timer. The row said zero the whole time.
// This checks the number the kill would actually pay.
test("the resolved bounty is zero, not the capital hull-class fallback", { skip }, () => {
  const { buildNpcEntityIdentity } = require(path.join(
    repoRoot,
    "server/src/space/npc/npcPresentation",
  ));

  for (const profile of catalog.getImperialProcessionGeneratedRows("npcProfiles")) {
    assert.equal(profile.bounty, 0, `${profile.profileID} authored a bounty`);
    assert.equal(
      profile.bountyAuthored,
      true,
      `${profile.profileID} does not declare its zero as deliberate`,
    );

    const identity = buildNpcEntityIdentity({ profile }, { itemName: profile.name });
    assert.equal(
      identity.bounty,
      0,
      `${profile.profileID} resolves to a bounty of ${identity.bounty}`,
    );
  }
});

test("the catalog is registered, which is what puts it in the fit sweep", { skip }, () => {
  const registry = require(path.join(
    repoRoot,
    "server/src/space/npc/governance/npcCatalogRegistry",
  ));
  assert.ok(
    registry.listDoctrineCatalogs().some((entry) => entry.key === "imperialProcession"),
    "not registered as a doctrine catalog",
  );
  assert.ok(
    registry.listNpcRowSources().some((entry) => entry.key === "imperialProcession"),
    "not registered as an NPC row source",
  );
});

test("the profiles are addressable by profile ID at spawn time", { skip }, () => {
  const npcData = require(path.join(repoRoot, "server/src/space/npc/npcData"));
  for (const rosterEntry of catalog.PROCESSION_ROSTER) {
    const profile = npcData.getNpcProfile(rosterEntry.profileID);
    assert.ok(profile, `${rosterEntry.profileID} does not resolve through npcData`);
    assert.equal(profile.factionID, catalog.AMARR.factionID);
    assert.equal(profile.corporationID, catalog.AMARR.corporationID);
  }
  assert.ok(npcData.getNpcBehaviorProfile(catalog.PROCESSION_BEHAVIOR_PROFILE_ID));
});

// A scene and an engine small enough to drive the spawn/despawn decision
// directly. The real services are exercised in the world lane; what is being
// checked here is only *when* the procession decides to exist, which is pure
// bookkeeping and should not need a universe to test.
function fakeEngine({ systemID = 30002187, players = 0, warpTravelMs = 0 } = {}) {
  let nextEntityID = 1;
  let lastNowMs = 0;
  const spawned = [];
  const removed = [];
  const warps = [];
  const stops = [];
  const lockCalls = [];
  const fx = [];
  const damage = [];
  const npcControllers = new Map();
  const scene = {
    systemID,
    dynamicEntities: new Map(),
    getEntityByID: (id) => scene.dynamicEntities.get(id) || null,
    removeDynamicEntity(id) {
      scene.dynamicEntities.delete(id);
      return { success: true };
    },
    broadcastAddBalls() {},
    stopShipEntity(entity) {
      stops.push(entity.itemID);
      return true;
    },
    broadcastSpecialFx(sourceID, guid, options) {
      fx.push({ sourceID, guid, targetID: options.targetID });
    },
    // Modelled on the engine: a lock lands in the source entity's lockedTargets
    // and finalizing one it already holds is a no-op. Without that, a sweep that
    // re-locks every pass looks identical to one that locks once.
    validateTargetLockRequest: () => ({ success: true, data: {} }),
    finalizeTargetLock(source, target) {
      if (!(source.lockedTargets instanceof Map)) {
        source.lockedTargets = new Map();
      }
      if (source.lockedTargets.has(target.itemID)) {
        return { success: true };
      }
      lockCalls.push([source.itemID, target.itemID]);
      source.lockedTargets.set(target.itemID, { targetID: target.itemID });
      return { success: true };
    },
  };
  for (let index = 0; index < players; index += 1) {
    const itemID = 90_000 + index;
    scene.dynamicEntities.set(itemID, {
      itemID, kind: "ship", characterID: 1_000 + index, position: { x: 0, y: 0, z: 0 },
    });
  }

  const runtime = processionModule.createImperialProcession({
    worldData: {
      getSolarSystems: () => [{ solarSystemID: systemID, solarSystemName: "Amarr" }],
      getStationsForSystem: () => [
        { stationID: 1, position: { x: 0, y: 0, z: 0 } },
        { stationID: 2, position: { x: 1e9, y: 0, z: 0 } },
      ],
    },
    npcService: {
      spawnNpcBatchInSystem(_systemID, options) {
        const batch = [];
        for (let index = 0; index < options.amount; index += 1) {
          const itemID = nextEntityID += 1;
          const entity = {
            itemID, kind: "ship", typeID: 1, characterID: 0, position: { x: 0, y: 0, z: 0 },
          };
          scene.dynamicEntities.set(itemID, entity);
          batch.push({ entity, entityRecord: {} });
          spawned.push(options.profileID);
        }
        return { success: true, data: { spawned: batch } };
      },
      getControllerByEntityID: (entityID) => npcControllers.get(entityID) || null,
    },
    applyDamage(_scene, attacker, target, damageVector, whenMs) {
      damage.push({
        attackerID: attacker.itemID,
        targetID: target.itemID,
        amount: damageVector.em,
        whenMs,
      });
      return { damageResult: { success: true }, destroyResult: { success: true } };
    },
    npcRuntime: {
      warpBatchToPoints(requests) {
        warps.push({ atMs: lastNowMs, count: requests.length });
        return { success: true, data: { commonWakeAtMs: lastNowMs + warpTravelMs } };
      },
    },
    npcStore: { removeNativeEntityCascade: (id) => removed.push(id) },
    cosmetics: { readCatalog: () => ({ skinsBySkinID: {} }), getSkinMaterialSetIDForSkin: () => 0 },
    roster: catalog.PROCESSION_ROSTER,
    log: { info() {}, warn() {} },
    isEnabled: () => true,
  });

  function tick(nowMs) {
    lastNowMs = nowMs;
    runtime.tickScene(scene, nowMs);
  }

  // What the engine's NPC threat memory writes onto a controller when the hull
  // is shot. The procession polls exactly these two fields.
  function attack(hullEntityID, attackerID, atMs) {
    npcControllers.set(hullEntityID, {
      lastAggressorID: attackerID,
      lastAggressedAtMs: atMs,
    });
  }

  return {
    scene, runtime, tick, attack, spawned, removed, warps, stops, lockCalls, fx, damage,
  };
}

// The thing asked for: an empty Amarr flies nothing at all.
test("nothing spawns while no player is in the system", () => {
  const { scene, runtime, spawned } = fakeEngine({ players: 0 });

  for (let tick = 0; tick < 20; tick += 1) {
    runtime.tickScene(scene, 1_000 + tick * 60_000);
  }

  assert.equal(spawned.length, 0, "the parade spawned for an empty system");
  assert.ok(!scene.imperialProcession, "an empty system got a controller anyway");
});

test("the parade spawns once a player is in the system", () => {
  const { scene, runtime, spawned } = fakeEngine({ players: 0 });

  runtime.tickScene(scene, 1_000);
  assert.equal(spawned.length, 0);

  scene.dynamicEntities.set(99_999, {
    itemID: 99_999, kind: "ship", characterID: 7, position: { x: 0, y: 0, z: 0 },
  });
  runtime.tickScene(scene, 2_000);

  assert.equal(spawned.length, 7, `spawned ${spawned.length} hulls`);
  assert.equal(scene.imperialProcession.entries.length, 7);
});

// Standing down is what makes "only while somebody is watching" true over time
// rather than only at the moment of spawn.
test("the parade stands down after the system has been empty for the grace period", () => {
  const { scene, runtime, removed } = fakeEngine({ players: 1 });

  runtime.tickScene(scene, 1_000);
  assert.equal(scene.imperialProcession.entries.length, 7);

  // The player leaves. Inside the grace period nothing is torn down.
  for (const [id, entity] of [...scene.dynamicEntities]) {
    if (entity.characterID > 0) scene.dynamicEntities.delete(id);
  }
  runtime.tickScene(scene, 2_000);
  assert.equal(scene.imperialProcession.entries.length, 7, "stood down too eagerly");
  assert.equal(removed.length, 0);

  runtime.tickScene(scene, 2_000 + processionModule.EMPTY_SYSTEM_GRACE_MS);
  assert.equal(scene.imperialProcession, null, "did not stand down");
  assert.equal(removed.length, 7, `removed ${removed.length} of 7 from the native store`);
});

// An empty system is not a death, so it must not inherit the ten-minute
// post-destruction cooldown -- the next arrival gets the parade at once.
test("a stood-down parade comes straight back for the next arrival", () => {
  const { scene, runtime, spawned } = fakeEngine({ players: 1 });

  runtime.tickScene(scene, 1_000);
  for (const [id, entity] of [...scene.dynamicEntities]) {
    if (entity.characterID > 0) scene.dynamicEntities.delete(id);
  }
  // The grace clock starts on the first tick that finds the system empty, so it
  // takes one tick to arm it and a second past the deadline to fire.
  runtime.tickScene(scene, 2_000);
  runtime.tickScene(scene, 2_000 + processionModule.EMPTY_SYSTEM_GRACE_MS + 1);
  assert.equal(scene.imperialProcession, null);

  scene.dynamicEntities.set(99_998, {
    itemID: 99_998, kind: "ship", characterID: 9, position: { x: 0, y: 0, z: 0 },
  });
  runtime.tickScene(scene, 2_000 + processionModule.EMPTY_SYSTEM_GRACE_MS + 2);

  assert.equal(spawned.length, 14, "the second parade did not spawn immediately");
  assert.equal(scene.imperialProcession.entries.length, 7);
});

// The flagship spawns first, so it holds the lowest entity ID the fake engine
// deals out.
const FLAGSHIP_ENTITY_ID = 2;
const PLAYER_ENTITY_ID = 90_000;

// The whole promise of the wrath: the attacker here is an ordinary player ship,
// not a capital, and a real doomsday would refuse it. Nothing is activated and
// no activation contract is consulted, so there is nothing to refuse.
test("shooting the parade gets the attacker doomsdayed, capital or not", () => {
  const { tick, attack, fx, damage } = fakeEngine({ players: 1 });

  tick(1_000);
  tick(2_000);
  assert.equal(fx.length, 0, "the wrath fired at nobody");

  attack(FLAGSHIP_ENTITY_ID, PLAYER_ENTITY_ID, 3_000);
  tick(3_000);

  assert.equal(fx.length, 1, "no doomsday for a hull that was shot");
  assert.equal(fx[0].guid, processionModule.DOOMSDAY_FX_GUID);
  assert.equal(fx[0].sourceID, FLAGSHIP_ENTITY_ID, "something other than the flagship fired");
  assert.equal(fx[0].targetID, PLAYER_ENTITY_ID);
  assert.equal(damage.length, 0, "the damage landed before the beam did");

  // The beam winds up before it connects.
  tick(3_000 + processionModule.DOOMSDAY_WINDUP_MS - 1);
  assert.equal(damage.length, 0, "the damage landed early");

  tick(3_000 + processionModule.DOOMSDAY_WINDUP_MS);
  assert.equal(damage.length, 1, "the beam wound up and never connected");
  assert.equal(damage[0].attackerID, FLAGSHIP_ENTITY_ID);
  assert.equal(damage[0].targetID, PLAYER_ENTITY_ID);
  assert.equal(damage[0].amount, processionModule.DOOMSDAY_DAMAGE.em);
});

// Imperial disdain, not a turret.
test("the wrath fires once and then the parade carries on", () => {
  const { tick, attack, fx } = fakeEngine({ players: 1 });

  tick(1_000);
  attack(FLAGSHIP_ENTITY_ID, PLAYER_ENTITY_ID, 2_000);
  tick(2_000);
  tick(2_000 + processionModule.DOOMSDAY_WINDUP_MS);
  assert.equal(fx.length, 1);

  // Still shooting, still inside the cooldown.
  attack(3, PLAYER_ENTITY_ID, 10_000);
  tick(10_000);
  assert.equal(fx.length, 1, "the wrath fired again inside its cooldown");

  const afterCooldownMs = 2_000 + processionModule.DOOMSDAY_COOLDOWN_MS + 1;
  attack(3, PLAYER_ENTITY_ID, afterCooldownMs);
  tick(afterCooldownMs);
  assert.equal(fx.length, 2, "the wrath never came back off cooldown");
});

// A parade that spawns onto a grid where somebody was already fighting must not
// open by doomsdaying a bystander.
test("aggression recorded before the parade spawned is somebody else's quarrel", () => {
  const { tick, attack, fx } = fakeEngine({ players: 1 });

  tick(5_000);
  attack(FLAGSHIP_ENTITY_ID, PLAYER_ENTITY_ID, 4_000);
  tick(6_000);

  assert.equal(fx.length, 0, "the wrath answered an attack that predated it");
});

// The bug this guards: clocking the dwell from the order to leave rather than
// from the landing. A capital crossing between two Amarr stations can spend
// most of a dwell in warp, which had the formation re-form on arrival and align
// straight back out about two seconds later.
test("the dwell is measured from arrival, not from the order to leave", () => {
  const travelMs = processionModule.DWELL_MS - 2_000;
  const { scene, tick, warps } = fakeEngine({ players: 1, warpTravelMs: travelMs });

  tick(1_000);
  assert.equal(scene.imperialProcession.entries.length, 7);
  assert.equal(warps.length, 0);

  const orderedAtMs = 1_000 + processionModule.DWELL_MS;
  tick(orderedAtMs);
  assert.equal(warps.length, 1, "the parade did not leave when its dwell ran out");

  // Two seconds past the landing is exactly where the old clock fired again.
  const arrivedAtMs = orderedAtMs + travelMs;
  tick(arrivedAtMs + 2_000);
  assert.equal(warps.length, 1, "the parade warped off seconds after arriving");

  tick(arrivedAtMs + processionModule.DWELL_MS);
  assert.equal(warps.length, 2, "the parade never left the second station");
});

// A warp leaves the hull's slot still set as a target point, so the solver
// keeps nudging each one onto its own slot and the parade's facing fans out
// while it is parked. Stopping on arrival is what holds the formation's line.
test("the formation is stopped once, on arrival, and not again until it lands next", () => {
  const travelMs = 60_000;
  const { tick, stops } = fakeEngine({ players: 1, warpTravelMs: travelMs });

  tick(1_000);
  tick(2_000);
  assert.equal(stops.length, 7, `stopped ${stops.length} hulls on the first park`);

  tick(3_000);
  assert.equal(stops.length, 7, "re-stopped a formation that was already parked");

  const orderedAtMs = 1_000 + processionModule.DWELL_MS;
  tick(orderedAtMs);
  tick(orderedAtMs + travelMs - 1);
  assert.equal(stops.length, 7, "stopped the formation mid-warp");

  tick(orderedAtMs + travelMs);
  assert.equal(stops.length, 14, "did not park the formation on arrival");
});

// A lock taken every sweep is a lock the player watches flicker, so the sweep
// has to leave the ones it already holds alone.
test("a player on the grid is not targeted by the procession", () => {
  const { tick, lockCalls } = fakeEngine({ players: 1 });

  tick(1_000);
  tick(1_000 + processionModule.DWELL_MS);

  assert.equal(lockCalls.length, 0, "the parade targeted a player on grid");
});

// The engine clears every outgoing lock at warp entry, so a sweep in transit
// only buys the player a lock notice that is revoked on the next tick.
test("the formation boxes the flagship in, symmetric about the centreline", () => {
  const basis = internals.buildFormationBasis({ x: 1, y: 0, z: 0 });
  const centre = { x: 0, y: 0, z: 0 };
  const points = internals.FORMATION_SLOTS.map(
    (_slot, index) => internals.resolveSlotPoint(centre, basis, index),
  );

  assert.equal(points.length, 7);
  assert.deepEqual(points[0], centre, "the flagship does not hold the centre");

  // The guards sit abeam the flagship, not strung out behind it: they are
  // wider than they are deep.
  for (const index of [1, 2]) {
    assert.ok(
      Math.abs(points[index].z) > Math.abs(points[index].x),
      "a guard trails the flagship instead of flanking it",
    );
  }

  // The escorts box the pair in -- one pair ahead of the flagship, one astern.
  assert.ok(points[3].x > 0 && points[4].x > 0, "the leading escorts are not ahead");
  assert.ok(points[5].x < 0 && points[6].x < 0, "the trailing escorts are not astern");

  // The three pairs mirror each other across the formation's centreline.
  for (const [left, right] of [[1, 2], [3, 4], [5, 6]]) {
    assert.equal(points[left].x, points[right].x);
    assert.equal(points[left].y, points[right].y);
    assert.equal(points[left].z, -points[right].z);
  }
});

// An Avatar is 6.8 km in radius and an Aeon 4.7 km, so slots closer together
// than the sum of two radii would have the hulls intersecting on arrival.
test("no two formation slots are close enough for the hulls to overlap", () => {
  const basis = internals.buildFormationBasis({ x: 1, y: 0, z: 0 });
  const points = internals.FORMATION_SLOTS.map(
    (_slot, index) => internals.resolveSlotPoint({ x: 0, y: 0, z: 0 }, basis, index),
  );

  const widestHullDiameterMeters = 6800 * 2;
  for (let left = 0; left < points.length; left += 1) {
    for (let right = left + 1; right < points.length; right += 1) {
      const separation = Math.hypot(
        points[left].x - points[right].x,
        points[left].y - points[right].y,
        points[left].z - points[right].z,
      );
      assert.ok(
        separation > widestHullDiameterMeters,
        `slots ${left} and ${right} are only ${Math.round(separation)} m apart`,
      );
    }
  }
});

// The cross product of two parallel vectors is zero, so a heading straight up
// the Y axis would collapse the basis and stack all seven hulls on one point.
test("a vertical heading does not collapse the formation basis", () => {
  for (const direction of [{ x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }]) {
    const basis = internals.buildFormationBasis(direction);
    for (const axis of ["forward", "right", "up"]) {
      assert.ok(
        Math.abs(Math.hypot(basis[axis].x, basis[axis].y, basis[axis].z) - 1) < 1e-9,
        `${axis} is not a unit vector for heading ${JSON.stringify(direction)}`,
      );
    }
    const points = internals.FORMATION_SLOTS.map(
      (_slot, index) => internals.resolveSlotPoint({ x: 0, y: 0, z: 0 }, basis, index),
    );
    const distinct = new Set(points.map((point) => `${point.x}:${point.y}:${point.z}`));
    assert.equal(distinct.size, points.length, "slots collapsed onto each other");
  }
});

// The guard that keeps this feature free for the rest of the universe. It has
// to come before anything is read, so a scene that is not Amarr must not even
// be asked for its entities.
test("the tick reads nothing but the system ID in a system that is not Amarr", { skip: skipWorld }, () => {
  const enabled = buildProcession({ isEnabled: () => true });
  const trap = new Proxy({ systemID: 30000142 }, {
    get(target, property) {
      if (property === "systemID") {
        return target.systemID;
      }
      throw new Error(`tickScene read "${String(property)}" off a non-Amarr scene`);
    },
  });
  assert.doesNotThrow(() => enabled.tickScene(trap, Date.now()));
});

// The enabled check comes before the system check, so a disabled procession
// costs one property read in every system including Amarr -- and this test does
// not need a generated world to prove it, because nothing is resolved.
test("the easter egg ships switched on", { skip }, () => {
  const config = require(path.join(repoRoot, "server/src/config"));
  assert.equal(config.imperialProcessionEnabled, true);
});

// The enabled check comes before the system check, so a disabled procession
// costs one property read in every system including Amarr -- and this test does
// not need a generated world to prove it, because nothing is resolved.
test("the tick does nothing at all when the flag is off", { skip }, () => {
  const trap = new Proxy({}, {
    get(_target, property) {
      throw new Error(`tickScene read "${String(property)}" while disabled`);
    },
  });
  // `procession` is built with isEnabled false.
  assert.doesNotThrow(() => procession.tickScene(trap, Date.now()));
});

test("Amarr resolves to exactly one system with a circuit to fly", { skip: skipWorld }, () => {
  assert.ok(internals.resolveAmarrSystemID() > 0, "Amarr did not resolve");

  const stations = internals.resolveStations();
  assert.ok(stations.length >= 2, "the circuit needs at least two stations");
  // Sorted, so the parade flies the same circuit every run rather than one that
  // depends on world-data iteration order.
  const sorted = [...stations].sort((left, right) => left.stationID - right.stationID);
  assert.deepEqual(stations.map((s) => s.stationID), sorted.map((s) => s.stationID));

  // The formation stands off the station rather than sitting inside its model.
  const centre = internals.resolveFormationCentre(stations, 0);
  const offset = Math.hypot(
    centre.x - stations[0].position.x,
    centre.y - stations[0].position.y,
    centre.z - stations[0].position.z,
  );
  assert.ok(offset > 1000, "the formation centre sits on top of the station");
});

// Named rather than numbered, so a catalog rebuild that renumbers the material
// sets cannot silently repaint the parade.
test("all three SKINs resolve to a material set for their own hull", { skip }, () => {
  const expected = [
    ["imperial_procession_flagship", "Avatar Imperial Jubilee"],
    ["imperial_procession_guard", "Aeon Crown and Swords"],
    ["imperial_procession_escort", "Revelation Navy Issue Unbridled Glory"],
  ];

  for (const [profileID, skinName] of expected) {
    assert.equal(internals.SKIN_NAME_BY_PROFILE_ID[profileID], skinName);
    const hull = catalog.HULLS.find((entry) => entry.profileID === profileID);
    const doctrine = catalog.getImperialProcessionDoctrines()
      .find((entry) => entry.doctrineID === hull.doctrineID);
    const materialSetID = internals.resolveMaterialSetID(profileID, doctrine.shipTypeID);
    assert.ok(
      Number.isInteger(materialSetID) && materialSetID > 0,
      `"${skinName}" resolved to no material set for ${hull.hull}`,
    );
  }
});
