"use strict";

// Catching one miner scatters the wing; it does not evaporate the belt.
//
// `retreatFleetToOrigin` is the one exit every mining fleet takes under threat, and it was
// all-or-nothing: every miner and hauler in the fleet was handed a warp to the origin anchor at
// once. Nothing anywhere in `server/src/services/mining/` read warp scramble, so the hull a
// player had actually tackled got the same order as the rest, failed it, and then did nothing
// at all -- which is the whole of "an attacked miner runs" as a defence.
//
// The split: a scrambled hull cannot leave, so it stops trying to and starts shooting. Its
// untackled fleet-mates still go. `hostileModuleRuntime.isEntityWarpScrambled` is the tackle
// test, the same one the living-traffic combat pin reads from the other side.
//
// Runs against the real NPC controller registry and the real override plumbing; only the scene
// and the warp are faked, because a warp is a call into the space runtime and a scramble is a
// derived attribute read off the entity.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
// Only the last case needs this: the unmanaged retreat branch resolves a response plan first,
// and that reaches the regional doctrine catalog, which authors hulls by name. The four cases
// that drive the retreat directly are pure and run on a bare checkout.
const reference = require("./helpers/referenceData").linkReferenceData();
const npcRegistry = require(path.join(repoRoot, "server/src/space/npc/npcRegistry"));
// The barrel the mining layer itself requires, not npcService directly -- `runtime` (the warp
// handle) hangs off the barrel and is the thing this file has to stand in for.
const npcService = require(path.join(repoRoot, "server/src/space/npc"));
const miningOperations = require(path.join(
  repoRoot,
  "server/src/services/mining/miningNpcOperations",
));

const { retreatFleetToOrigin, triggerFleetAggression } = miningOperations._testing;

const SYSTEM_ID = 30_000_142;
const TACKLED_MINER_ID = 8_001;
const FREE_MINER_ID = 8_002;
const HAULER_ID = 8_003;
const PLAYER_SHIP_ID = 9_700;
const RESPONSE_WING_ID = 8_004;
const ORIGIN_POSITION = { x: 1_000_000, y: 0, z: 0 };

// 104 is `warpScrambleStatus` in the SDE and in the scramble runtime's own hardcoded fallback,
// and the derived-attribute read is the documented shortcut past the incoming-effect ledger,
// which needs a live scene to populate. So this fixture reads the same in both test lanes.
const ATTRIBUTE_WARP_SCRAMBLE_STATUS = 104;

function buildMiner(itemID, { scrambled = false } = {}) {
  const entity = {
    itemID,
    kind: "ship",
    nativeNpc: true,
    systemID: SYSTEM_ID,
    position: { x: 0, y: 0, z: 0 },
    activeModuleEffects: new Map(),
    lockedTargets: new Map(),
  };
  if (scrambled) {
    entity.passiveDerivedState = {
      attributes: { [ATTRIBUTE_WARP_SCRAMBLE_STATUS]: 2 },
    };
  }
  return entity;
}

function buildScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  return {
    systemID: SYSTEM_ID,
    getEntityByID: (itemID) => byID.get(Number(itemID) || 0) || null,
    getDynamicEntities: () => [...byID.values()],
    getCurrentSimTimeMs: () => 1_000,
  };
}

// The warp is the observable this whole item turns on: who was told to leave and who was not.
// npcService.runtime is the space runtime handle the mining layer warps through.
function captureWarps() {
  const previousRuntime = npcService.runtime;
  const warped = [];
  npcService.runtime = {
    ...(previousRuntime || {}),
    warpToPoint(entityID, position) {
      warped.push(Number(entityID) || 0);
      return { success: true, position };
    },
  };
  return {
    warped,
    restore() {
      npcService.runtime = previousRuntime;
    },
  };
}

function registerControllers(entityIDs) {
  for (const entityID of entityIDs) {
    npcRegistry.unregisterController(entityID);
    npcRegistry.registerController({
      entityID,
      systemID: SYSTEM_ID,
      runtimeKind: "nativeCombat",
      operatorKind: "living_universe",
    });
  }
}

function buildFleetRecord(overrides = {}) {
  return {
    fleetID: 8_100,
    fleetKind: "mining",
    state: "mining",
    systemID: SYSTEM_ID,
    minerEntityIDs: [TACKLED_MINER_ID, FREE_MINER_ID],
    haulerEntityIDs: [HAULER_ID],
    combatEntityIDs: [],
    responseEntityIDs: [],
    originAnchor: { position: ORIGIN_POSITION },
    retreatWarpPendingEntityIDs: [],
    ...overrides,
  };
}

test("the tackled miner is left on the belt while the rest of the wing warps out", () => {
  registerControllers([TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID]);
  const scene = buildScene([
    buildMiner(TACKLED_MINER_ID, { scrambled: true }),
    buildMiner(FREE_MINER_ID),
    buildMiner(HAULER_ID),
    { itemID: PLAYER_SHIP_ID, kind: "ship", ownerID: 4_242, position: { x: 0, y: 0, z: 0 } },
  ]);
  const warps = captureWarps();
  try {
    const retreatedCount = retreatFleetToOrigin(buildFleetRecord(), {
      scene,
      state: "aggressed",
      nowMs: 1_000,
      aggressorEntityID: PLAYER_SHIP_ID,
    });

    assert.deepEqual(
      warps.warped.sort(),
      [FREE_MINER_ID, HAULER_ID].sort(),
      "a warp order to a scrambled hull is an order it cannot obey, so it is not given one",
    );
    assert.equal(retreatedCount, 2, "the count is the hulls that actually left");
  } finally {
    warps.restore();
  }
});

// Being left behind is not a defence either. A miner that stays put with its weapons switched
// off is the same free kill it was before, just slower -- the whole of Dhaginator's third step
// is "the one that is tackled keeps on fighting".
test("the miner that cannot leave is armed and pointed at whoever tackled it", () => {
  registerControllers([TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID]);
  const scene = buildScene([
    buildMiner(TACKLED_MINER_ID, { scrambled: true }),
    buildMiner(FREE_MINER_ID),
    buildMiner(HAULER_ID),
    { itemID: PLAYER_SHIP_ID, kind: "ship", ownerID: 4_242, position: { x: 0, y: 0, z: 0 } },
  ]);
  const warps = captureWarps();
  try {
    retreatFleetToOrigin(buildFleetRecord(), {
      scene,
      state: "aggressed",
      nowMs: 1_000,
      aggressorEntityID: PLAYER_SHIP_ID,
    });

    const pinned = npcRegistry.getControllerByEntityID(TACKLED_MINER_ID);
    assert.equal(
      pinned.behaviorOverrides.autoActivateWeapons,
      true,
      "autoActivateWeapons is the gate on both the weapon lane and the ewar lane",
    );
    assert.equal(pinned.manualOrder.type, "attack");
    assert.equal(pinned.manualOrder.targetID, PLAYER_SHIP_ID);
    assert.equal(pinned.manualOrder.allowWeapons, true);

    const fled = npcRegistry.getControllerByEntityID(FREE_MINER_ID);
    assert.notEqual(
      fled.behaviorOverrides && fled.behaviorOverrides.autoActivateWeapons,
      true,
      "the wing that got away is running, not turning around",
    );
  } finally {
    warps.restore();
  }
});

// The mining layer had no tackle awareness at all, so every existing caller of this function
// passes no aggressor and no scrambled hull. Both have to keep behaving exactly as they did.
test("with nobody tackled, the whole fleet still leaves together", () => {
  registerControllers([TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID]);
  const scene = buildScene([
    buildMiner(TACKLED_MINER_ID),
    buildMiner(FREE_MINER_ID),
    buildMiner(HAULER_ID),
  ]);
  const warps = captureWarps();
  try {
    const retreatedCount = retreatFleetToOrigin(buildFleetRecord(), {
      scene,
      state: "aggressed",
      nowMs: 1_000,
    });

    assert.equal(retreatedCount, 3);
    assert.deepEqual(warps.warped.sort(), [TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID].sort());
  } finally {
    warps.restore();
  }
});

// A fleet can be told to run for reasons that are not a fight: a panic order, a proactive threat
// scan that fires before a shot lands, a state change. Arming a hull that nobody has shot -- and
// that nothing has told the fleet to shoot at -- would turn a scanner-spooked mining wing into
// an aggressor.
test("a scrambled hull with no aggressor named is left alone rather than armed", () => {
  registerControllers([TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID]);
  const scene = buildScene([
    buildMiner(TACKLED_MINER_ID, { scrambled: true }),
    buildMiner(FREE_MINER_ID),
    buildMiner(HAULER_ID),
  ]);
  const warps = captureWarps();
  try {
    retreatFleetToOrigin(buildFleetRecord(), { scene, state: "panic", nowMs: 1_000 });

    const pinned = npcRegistry.getControllerByEntityID(TACKLED_MINER_ID);
    assert.notEqual(
      pinned.behaviorOverrides && pinned.behaviorOverrides.autoActivateWeapons,
      true,
    );
    assert.deepEqual(
      warps.warped,
      [FREE_MINER_ID, HAULER_ID],
      "it still does not get a warp it cannot obey",
    );
  } finally {
    warps.restore();
  }
});

// The split is worth nothing if the path that actually runs under fire never reaches it.
// `triggerFleetAggression` is what the fleet tick calls when a hull reports damage, and it is
// the only place that knows who did the shooting -- so it is the only place that can tell the
// retreat who to leave the tackled miner fighting.
test("being shot at is what drives the split, aggressor and all", {
  skip: reference.available ? false : reference.reason,
}, () => {
  registerControllers([TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID, RESPONSE_WING_ID]);
  const player = {
    itemID: PLAYER_SHIP_ID,
    kind: "ship",
    ownerID: 4_242,
    position: { x: 0, y: 0, z: 0 },
  };
  const scene = buildScene([
    buildMiner(TACKLED_MINER_ID, { scrambled: true }),
    buildMiner(FREE_MINER_ID),
    buildMiner(HAULER_ID),
    buildMiner(RESPONSE_WING_ID),
    player,
  ]);
  const warps = captureWarps();
  try {
    // An ambient living-universe mining fleet: no managed operator, so it takes the unmanaged
    // branch that retreats unconditionally. It has already spawned its response wing and is
    // inside the cooldown, which keeps this case about the split rather than about spawning.
    const result = triggerFleetAggression(scene, buildFleetRecord({
      responseEntityIDs: [RESPONSE_WING_ID],
      lastResponseAtMs: 1_000,
    }), {
      aggressorEntity: player,
      nowMs: 1_000,
    });

    assert.equal(result.success, true);
    assert.deepEqual(
      warps.warped.sort(),
      [FREE_MINER_ID, HAULER_ID].sort(),
      "the wing scatters and the tackled one stays",
    );
    const pinned = npcRegistry.getControllerByEntityID(TACKLED_MINER_ID);
    assert.equal(pinned.behaviorOverrides.autoActivateWeapons, true);
    assert.equal(pinned.manualOrder.targetID, PLAYER_SHIP_ID);
  } finally {
    warps.restore();
  }
});

// #85: left behind is not "stay and orbit the player". The held hull is pointed at the exit its
// wing warped to (the origin anchor) and fights from there; the wing that got away is untouched.
test("the miner that cannot leave fights while pointed at the exit its wing warped to", () => {
  registerControllers([TACKLED_MINER_ID, FREE_MINER_ID, HAULER_ID]);
  const scene = buildScene([
    buildMiner(TACKLED_MINER_ID, { scrambled: true }),
    buildMiner(FREE_MINER_ID),
    buildMiner(HAULER_ID),
    { itemID: PLAYER_SHIP_ID, kind: "ship", ownerID: 4_242, position: { x: 0, y: 0, z: 0 } },
  ]);
  const warps = captureWarps();
  try {
    retreatFleetToOrigin(buildFleetRecord(), {
      scene,
      state: "aggressed",
      nowMs: 1_000,
      aggressorEntityID: PLAYER_SHIP_ID,
    });

    const pinned = npcRegistry.getControllerByEntityID(TACKLED_MINER_ID);
    assert.equal(pinned.manualOrder.type, "attack");
    assert.equal(pinned.manualOrder.movementMode, "alignout", "pointed at its exit, not orbiting its captor");
    assert.deepEqual(pinned.manualOrder.gotoPoint, ORIGIN_POSITION, "the exit is the origin anchor the wing warped to");
    assert.equal(pinned.manualOrder.targetID, PLAYER_SHIP_ID, "still shooting whoever holds it");

    const fled = npcRegistry.getControllerByEntityID(FREE_MINER_ID);
    assert.notEqual(fled.manualOrder && fled.manualOrder.movementMode, "alignout", "the wing that left has no align-out");
  } finally {
    warps.restore();
  }
});
