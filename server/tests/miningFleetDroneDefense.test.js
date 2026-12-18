require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// The drone runtime is stubbed so the defence decision can be exercised without a world. Each
// fast-lane file runs in its own process, so the cache entry cannot leak into another suite.
const droneRuntimePath = require.resolve(
  path.join(__dirname, "../src/services/drone/droneRuntime"),
);
const droneCalls = [];
let nextFlightSeq = 1;
const liveFlightIDs = new Set();
require.cache[droneRuntimePath] = {
  id: droneRuntimePath,
  filename: droneRuntimePath,
  loaded: true,
  exports: {
    launchManagedTransientNpcDroneFlight(scene, controllerEntity, selectedFlight, options = {}) {
      const flightID = `flight-${nextFlightSeq++}`;
      liveFlightIDs.add(flightID);
      droneCalls.push({ call: "launch", task: options.task || "combat", flightID });
      return { success: true, flightID, launchedCount: 2, droneEntityIDs: [1, 2], stock: {} };
    },
    engageManagedTransientNpcDroneFlight(scene, controllerEntity, targetEntity, options = {}) {
      const flightID = String(options.flightID || "");
      return liveFlightIDs.has(flightID)
        ? { success: true, flightID, engagedCount: 2 }
        : { success: false, errorMsg: "NPC_DRONE_FLIGHT_NOT_FOUND" };
    },
    recallManagedTransientNpcDroneFlight(scene, controllerEntity, options = {}) {
      const flightID = String(options.flightID || "");
      liveFlightIDs.delete(flightID);
      droneCalls.push({ call: "recall", flightID, reason: options.reason });
      return { success: true, flightID };
    },
    cleanupManagedTransientNpcDroneFlightsForController() {
      return { success: true, data: { closedCount: 0 } };
    },
    assignNpcDroneMiningTask() {
      return { success: true };
    },
  },
};

const ops = require("../src/services/mining/miningNpcOperations");
const npc = require("../src/space/npc");
const registry = require("../src/space/npc/npcRegistry");

const SYSTEM_ID = 30000140;

function buildBeltScene() {
  const miner = {
    itemID: 8001,
    kind: "ship",
    nativeNpc: true,
    mode: "STOP",
    position: { x: 0, y: 0, z: 0 },
    radius: 0,
    activeModuleEffects: new Map(),
    droneBay: [{ typeID: 2456, quantity: 5 }],
    defenseFlights: [{ typeID: 2456, launchCount: 2 }],
    conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 },
  };
  const rat = {
    itemID: 8002,
    kind: "ship",
    nativeNpc: true,
    mode: "STOP",
    position: { x: 12000, y: 0, z: 0 },
    radius: 0,
    conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 },
  };
  const scene = {
    systemID: SYSTEM_ID,
    staticEntities: [],
    _miningRuntimeState: { byEntityID: new Map(), persistedByEntityID: {} },
    getEntityByID: (entityID) =>
      [miner, rat].find((entity) => entity.itemID === Number(entityID)) || null,
    getDynamicEntities: () => [miner, rat],
    getCurrentSimTimeMs: () => 1000,
    getTargetsForEntity: () => [],
    finalizeTargetLock: () => ({ success: true }),
  };
  return { scene, miner, rat };
}

test("a belt rat keeps one defensive flight instead of relaunching it every think", () => {
  const { scene, miner, rat } = buildBeltScene();
  registry.registerController({ entityID: miner.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  registry.registerController({
    entityID: rat.itemID,
    systemID: SYSTEM_ID,
    runtimeKind: "nativeAmbient",
    operatorKind: "asteroidBeltRat",
  });
  const previousRuntime = npc.runtime;
  npc.runtime = { warpToPoint: () => ({ success: true }) };
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "livingUniverse",
    operatorKind: "living_universe",
    operatorID: "defence-hold-test",
    minerEntityIDs: [miner.itemID],
    originAnchor: { position: { x: 1e10, y: 2e10, z: 0 } },
  });
  try {
    droneCalls.length = 0;
    // The scene tick is the path that prunes the fleet before it thinks, and the prune is what
    // used to clear the defence target.
    for (let tick = 0; tick < 4; tick += 1) {
      ops.tickScene(scene, 1000 + (tick * 2000), { autoMineEnabled: false });
    }
    assert.equal(fleet.state, "defending");
    assert.equal(fleet.responseTargetID, rat.itemID);
    assert.deepEqual(
      droneCalls,
      [{ call: "launch", task: "combat", flightID: "flight-1" }],
    );
  } finally {
    ops.cleanupMiningFleetSupport(scene, fleet.fleetID, { unregister: true });
    registry.unregisterController(miner.itemID);
    registry.unregisterController(rat.itemID);
    npc.runtime = previousRuntime;
  }
});

// The LU monitor sandbox spawns authored pool definitions through `/npc`, which
// set neither an operator kind nor the living-universe pirate flag. A crew that
// recognised only those two markers mined straight through a Guristas gang.
test("a crew defends against a sandbox rat carrying only its profile faction", () => {
  const { scene, miner, rat } = buildBeltScene();
  miner.npcRole = "miner";
  rat.warFactionID = 500010;
  registry.registerController({ entityID: miner.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  registry.registerController({ entityID: rat.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  const previousRuntime = npc.runtime;
  npc.runtime = { warpToPoint: () => ({ success: true }) };
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "livingUniverse",
    operatorKind: "living_universe",
    operatorID: "sandbox-rat-test",
    minerEntityIDs: [miner.itemID],
    originAnchor: { position: { x: 1e10, y: 2e10, z: 0 } },
  });
  try {
    droneCalls.length = 0;
    assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), rat);
    ops.tickScene(scene, 1000, { autoMineEnabled: false });
    assert.equal(fleet.state, "defending");
    assert.equal(fleet.responseTargetID, rat.itemID);
    assert.equal(droneCalls.length, 1);
    assert.equal(droneCalls[0].call, "launch");
    assert.equal(droneCalls[0].task, "combat");
  } finally {
    ops.cleanupMiningFleetSupport(scene, fleet.fleetID, { unregister: true });
    registry.unregisterController(miner.itemID);
    registry.unregisterController(rat.itemID);
    npc.runtime = previousRuntime;
  }
});

test("a passing crew hull is not mistaken for a threat by its employer's faction", () => {
  const { scene, miner, rat } = buildBeltScene();
  miner.npcRole = "miner";
  // A crew working for a pirate faction inherits its employer's faction ID.
  Object.assign(rat, { warFactionID: 500010, npcRole: "mining_support" });
  registry.registerController({ entityID: miner.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  registry.registerController({ entityID: rat.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "livingUniverse",
    operatorKind: "living_universe",
    operatorID: "employer-faction-test",
    minerEntityIDs: [miner.itemID],
    originAnchor: { position: { x: 1e10, y: 2e10, z: 0 } },
  });
  try {
    assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), null);
  } finally {
    ops.cleanupMiningFleetSupport(scene, fleet.fleetID, { unregister: true });
    registry.unregisterController(miner.itemID);
    registry.unregisterController(rat.itemID);
  }
});

test("pruning a crew with no response wing leaves its drone defence target alone", () => {
  const { scene, miner } = buildBeltScene();
  registry.registerController({ entityID: miner.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  const managed = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "livingUniverse",
    operatorKind: "living_universe",
    operatorID: "prune-test",
    minerEntityIDs: [miner.itemID],
    responseTargetID: 8002,
  });
  const ambient = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "gm",
    minerEntityIDs: [miner.itemID],
    responseTargetID: 8002,
  });
  try {
    assert.equal(ops.pruneMiningFleet(managed).responseTargetID, 8002);
    // A response wing that is gone still forgets what it was sent after.
    assert.equal(ops.pruneMiningFleet(ambient).responseTargetID, 0);
  } finally {
    ops.cleanupMiningFleetSupport(scene, managed.fleetID, { unregister: true });
    ops.cleanupMiningFleetSupport(scene, ambient.fleetID, { unregister: true });
    registry.unregisterController(miner.itemID);
  }
});

// Frozen miner-own-escort rows: keep the original faction-0 fixtures above unchanged.
function factionBelt(t, { targetFactionID = 500010, minerFactionID,
  minerCorporationID = 1000141, targetCorporationID = 1000141,
  pirate = false, operatorKind = "" } = {}) {
  const { scene, miner, rat } = buildBeltScene();
  Object.assign(miner, { npcRole: "miner", corporationID: minerCorporationID });
  if (minerFactionID !== undefined) miner.warFactionID = minerFactionID;
  Object.assign(rat, { npcRole: "escort", corporationID: targetCorporationID,
    warFactionID: targetFactionID, livingUniversePirate: pirate });
  registry.registerController({ entityID: miner.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  registry.registerController({ entityID: rat.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient", operatorKind });
  const previousRuntime = npc.runtime;
  npc.runtime = { warpToPoint: () => ({ success: true }) };
  const fleet = ops._testing.createMiningFleetRecord({
    scene, systemID: SYSTEM_ID, source: "livingUniverse", operatorKind: "living_universe",
    operatorID: "same-faction-row", minerEntityIDs: [miner.itemID],
    originAnchor: { position: { x: 1e10, y: 2e10, z: 0 } },
  });
  droneCalls.length = 0;
  t.after(() => {
    ops.cleanupMiningFleetSupport(scene, fleet.fleetID, { unregister: true });
    registry.unregisterController(miner.itemID);
    registry.unregisterController(rat.itemID);
    npc.runtime = previousRuntime;
  });
  return { scene, miner, rat, fleet };
}

test("R2: a same-faction armed non-member is not a belt threat", t => {
  const { scene, fleet } = factionBelt(t);
  assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), null);
});

test("R2b: employer allegiance excludes another Guristas corporation despite miner label 0", t => {
  const { scene, fleet } = factionBelt(t, { minerFactionID: 0, targetCorporationID: 1000127 });
  assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), null);
});

test("R3: the pirate flag does not admit a same-faction non-rat", t => {
  const { scene, fleet } = factionBelt(t, { pirate: true });
  assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), null);
});

test("R4: belt defense rejects the same-faction escort without drone plans", t => {
  const { scene, fleet, rat } = factionBelt(t);
  assert.deepEqual(ops._testing.livingBeltDefense(scene, fleet, rat), {
    engage: false, reason: "same_faction",
  });
});

function assertCombatLaunch(scene, fleet, rat) {
  assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), rat);
  ops.tickScene(scene, 1000, { autoMineEnabled: false });
  assert.equal(fleet.state, "defending");
  assert.equal(fleet.responseTargetID, rat.itemID);
  assert.equal(droneCalls.length, 1);
  assert.equal(droneCalls[0].call, "launch");
  assert.equal(droneCalls[0].task, "combat");
}

test("R5: a real belt rat still counts when its faction matches the miner", t => {
  const { scene, fleet, rat } = factionBelt(t, { operatorKind: "asteroidBeltRat" });
  assertCombatLaunch(scene, fleet, rat);
});

for (const pirate of [false, true]) {
  test("R6: Blood Raiders remain hostile with pirate flag " + pirate, t => {
    const { scene, fleet, rat } = factionBelt(t, { targetFactionID: 500012, targetCorporationID: 1000134, pirate });
    assertCombatLaunch(scene, fleet, rat);
  });
}

test("R7: empire miners still see Guristas and non-pirates keep pirate_arrival", t => {
  const { scene, fleet, rat } = factionBelt(t, { minerCorporationID: 1000035 });
  assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), rat);
  rat.warFactionID = 500001;
  assert.deepEqual(ops._testing.livingBeltDefense(scene, fleet, rat), {
    engage: false, reason: "pirate_arrival",
  });
});

// SPEC-pirate-friendship-ongrid-20261103 row F6 (owner rule of 02 Nov 2026): an Angel crew leaves an armed
// Guristas non-rat in its bubble alone; R1-R7 above are the controls.
test("F6: an Angel crew sees no threat in an armed Guristas non-rat and launches no drones", t => {
  const { scene, fleet, rat } = factionBelt(t, { minerCorporationID: 1000133, targetCorporationID: 1000127, pirate: true });
  assert.equal(ops._testing.scanLivingMiningThreat(scene, fleet, 1000), null);
  assert.deepEqual(ops._testing.livingBeltDefense(scene, fleet, rat), { engage: false, reason: "friendly_faction" });
  ops.tickScene(scene, 1000, { autoMineEnabled: false });
  assert.equal(droneCalls.filter(call => call.task === "combat").length, 0);
});
