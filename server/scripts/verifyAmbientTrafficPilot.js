// This verifier drives its operations directly and must not leave a world tick running.
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";
const assert = require("assert/strict");

const config = require("../src/config");
const npcData = require("../src/space/npc/npcData");
const {
  validateNpcHardwareDefinition,
} = require("../src/space/npc/npcHardwareCatalog");
const trafficRuntime = require("../src/space/npc/ambientTraffic/ambientTrafficRuntime");
const trafficGeometry = require("../src/space/npc/ambientTraffic/ambientTrafficGeometry");
const spaceRuntime = require("../src/space/runtime");

const routeResult = trafficRuntime._testing.resolveConfiguredRouteDefinition();
assert.equal(routeResult.success, true, routeResult.errorMsg || "route must validate");
assert.ok(routeResult.data.systemIDs.length >= 2, "route must contain at least two systems");
assert.equal(
  routeResult.data.edges.length,
  routeResult.data.systemIDs.length - 1,
  "every route hop must have a reciprocal stargate edge",
);
assert.equal(
  routeResult.data.originStation.solarSystemID,
  routeResult.data.systemIDs[0],
  "origin station must be in the first system",
);
assert.equal(
  routeResult.data.destinationStation.solarSystemID,
  routeResult.data.systemIDs[routeResult.data.systemIDs.length - 1],
  "destination station must be in the final system",
);

for (const profileID of [
  "ambient_caldari_state_hauler",
  "ambient_caldari_convoy_escort",
]) {
  const definition = npcData.buildNpcDefinition(profileID);
  assert.ok(definition, `${profileID} must resolve to a complete NPC definition`);
  assert.equal(definition.profile.entityType, "npc");
  assert.equal(definition.behaviorProfile.autoAggro, false);
  assert.equal(definition.behaviorProfile.autoActivateWeapons, false);
  const hardwareValidation = validateNpcHardwareDefinition(definition);
  assert.equal(
    hardwareValidation.success,
    true,
    `${profileID} hardware must validate: ${hardwareValidation.errorMsg || "unknown"}`,
  );
}

const group = npcData.getNpcSpawnGroup("ambient_caldari_logistics_convoy");
assert.ok(group, "ambient convoy spawn group must resolve");
assert.equal(
  group.entries.reduce((total, entry) => total + Number(entry.count || 0), 0),
  3,
  "pilot convoy must contain one hauler and two escorts",
);
assert.equal(
  config.npcDefaultConcordGateAutoAggroNpcsEnabled,
  false,
  "generic CONCORD NPC auto-aggression must remain disabled for civilian traffic safety",
);

const playerUndockPoint = { x: 10_000, y: 20_000, z: 30_000 };
const playerUndockDirection = { x: 1, y: 0, z: 0 };
const stationDepartureStates = trafficRuntime._testing.buildStationDepartureSpawnStates(
  {
    getStationUndockSpawnState(station, options) {
      assert.equal(station.stationID, routeResult.data.originStation.stationID);
      assert.equal(options.shipTypeID, 10826, "lead must use the hauler's player-undock locator");
      assert.equal(options.selectionStrategy, "first", "NPC traffic must match station player-undock selection");
      return {
        position: playerUndockPoint,
        direction: playerUndockDirection,
      };
    },
  },
  routeResult.data.originStation,
  routeResult.data.routeID,
);
assert.equal(stationDepartureStates.length, 3, "undock formation must define all three ships");
assert.deepEqual(
  stationDepartureStates[0].position,
  playerUndockPoint,
  "hauler must occupy the real player-undock point",
);
for (const state of stationDepartureStates) {
  assert.deepEqual(state.direction, playerUndockDirection, "convoy must face down the undock vector");
  assert.equal(state.mode, "STOP");
}
const escortSeparation = Math.hypot(
  stationDepartureStates[1].position.x - stationDepartureStates[2].position.x,
  stationDepartureStates[1].position.y - stationDepartureStates[2].position.y,
  stationDepartureStates[1].position.z - stationDepartureStates[2].position.z,
);
assert.ok(
  escortSeparation >= 2_000 && escortSeparation <= 3_000,
  `escort spacing must remain a tight visible formation, got ${escortSeparation}m`,
);

assert.equal(
  typeof spaceRuntime.gotoDynamicEntityPoint,
  "function",
  "space runtime must expose player-parity subwarp coordinate movement for NPC ships",
);
// These three used to be pinned to their shipped numbers, which made tuning the
// undock floor in config/xeve.json a PORT failure in a script that has nothing to
// say about the tuning. The port-faithful defaults are still checked -- against
// the schema, which is what the port owns -- while the live values are checked
// against the bounds the departure actually needs.
const { getSchemaDefault } = require(
  "./lib/configContract",
).getDefaultConfigContract();
assert.equal(getSchemaDefault("ambientTrafficPoweredUndockMinimumSeconds"), 15);
assert.equal(getSchemaDefault("ambientTrafficPoweredUndockClearanceMeters"), 5000);
assert.equal(getSchemaDefault("ambientTrafficPoweredUndockMaximumSeconds"), 45);

const configuredUndockMinimumSeconds = Number(config.ambientTrafficPoweredUndockMinimumSeconds);
const configuredUndockMaximumSeconds = Number(config.ambientTrafficPoweredUndockMaximumSeconds);
const configuredUndockClearanceMeters = Number(config.ambientTrafficPoweredUndockClearanceMeters);
assert.ok(
  configuredUndockMinimumSeconds >= 1,
  `powered-undock floor must be at least the 1s the geometry clamps to, got ${configuredUndockMinimumSeconds}s`,
);
assert.ok(
  configuredUndockMinimumSeconds <= configuredUndockMaximumSeconds,
  "powered-undock floor must not exceed its timeout, or a convoy can never both clear the station and align",
);
assert.ok(
  configuredUndockClearanceMeters >= 1_000,
  `powered-undock clearance must be at least the schema minimum, got ${configuredUndockClearanceMeters}m`,
);

// The envelope is what the runtime actually flies, so read the configured values
// back through it: a fast hull with no turn arc must get the configured clearance
// unchanged and a window it can depart inside.
const configuredEnvelope = trafficGeometry.buildPoweredUndockEnvelope({
  maxVelocity: 220,
  alignTime: 4,
});
assert.equal(
  configuredEnvelope.baseClearanceMeters,
  Math.max(1_000, configuredUndockClearanceMeters),
  "the envelope must use the configured undock clearance",
);
assert.equal(
  configuredEnvelope.minimumDurationMs,
  Math.max(1_000, configuredUndockMinimumSeconds * 1_000),
  "the envelope must use the configured powered-undock floor",
);
assert.ok(
  configuredEnvelope.maximumDurationMs > configuredEnvelope.minimumDurationMs,
  "a convoy must have a window between its powered-undock floor and its timeout",
);

const slowHaulerEnvelope = trafficGeometry.buildPoweredUndockEnvelope({
  maxVelocity: 200,
  alignTime: 141.4,
});
assert.ok(
  slowHaulerEnvelope.clearanceMeters >= 40_000,
  `slow hauler must receive turn-arc station clearance, got ${slowHaulerEnvelope.clearanceMeters}m`,
);
assert.ok(
  slowHaulerEnvelope.maximumDurationMs > 300_000,
  "powered-undock timeout must expand far beyond the 45-second base for a 141-second-align hauler",
);

const movementScene = {
  getEntityByID(entityID) {
    return entityID === 101
      ? { itemID: 101, position: { x: 6_000, y: 0, z: 0 } }
      : null;
  },
};
const poweredRoute = {
  currentSystemID: 30000142,
  entityIDs: [101],
  leadEntityID: 101,
  poweredUndock: {
    startedAtMs: 1_000,
    origin: { x: 0, y: 0, z: 0 },
    minimumDurationMs: 15_000,
    maximumDurationMs: 45_000,
    clearanceMeters: 5_000,
  },
};
assert.equal(
  trafficRuntime._testing.hasPoweredUndockCleared(
    { scenes: new Map([[30000142, movementScene]]) },
    poweredRoute,
    16_000,
  ),
  true,
  "hauler must clear the configured distance under engine power before alignment",
);
assert.equal(
  trafficRuntime._testing.hasPoweredUndockTimedOut(poweredRoute, 46_000),
  true,
  "an obstructed powered departure must time out instead of being forced into an unsafe turn",
);

const naturalWarpOrders = trafficGeometry.buildNaturalWarpOrders(
  [
    { itemID: 101, alignTime: 10 },
    { itemID: 102, alignTime: 3 },
    { itemID: 103, alignTime: 3 },
  ],
  {
    itemID: 50013921,
    position: { x: 1_000_000, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    radius: 3_500,
  },
  20_000,
);
assert.equal(naturalWarpOrders.orders.length, 3);
assert.ok(
  naturalWarpOrders.orders[0].issueAtMs < naturalWarpOrders.orders[1].issueAtMs,
  "slower hauler must receive its natural align command before faster escorts",
);
assert.equal(
  naturalWarpOrders.orders[0].issueAtMs + naturalWarpOrders.orders[0].alignDurationMs,
  naturalWarpOrders.orders[1].issueAtMs + naturalWarpOrders.orders[1].alignDurationMs,
  "align-time staging must target the same fleet warp release",
);

console.log(
  `Ambient traffic pilot verified: ${routeResult.data.systems
    .map((system) => system.solarSystemName)
    .join(" -> ")} (${group.entries.length} ship roles, 3 ships per convoy).`,
);
