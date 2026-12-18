"use strict";

// B1 (base-fix, 30 Oct 2026): a hull that jumps in by gate keeps its jump cloak for the whole
// cloakMs even though a REAL NPC controller drives it (Installer run 20261030-003326: the
// /gatejumpin hull logged `jumpIn` and `cloak cancelled reason=movement` in the same second).
// Real Jita scene, real native NPC spawn, the real behaviour loop ticking with the scene.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const SYSTEM = 30000142;
// The Jita scene is shared by the tests of this file and its sim clock never runs backwards: each
// fixture starts ten minutes after the last one.
let NOW = 1_800_000_000_000;

// The real /gatejumpin command (passive overrides + jumpIn), a real player ship on the grid.
function commandFixture(t, argumentText = "2") {
  NOW += 600_000;
  const space = require("../src/space/runtime");
  const npcService = require("../src/space/npc");
  const { handleGateJumpInCommand } = require("../src/services/chat/commands/npcCommands");
  const logger = require("../src/utils/logger");
  const lines = [];
  t.mock.method(logger, "info", (line) => { lines.push(String(line)); });
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const scene = space.ensureScene(SYSTEM);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const gate = scene.staticEntities.find((e) => e.kind === "stargate");
  assert.ok(gate, "Jita has a stargate");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map((row) => types.resolveItemByTypeID(row.typeID))
    .find((row) => row.name === "Badger" && row.published);
  const player = space._testing.buildShipEntityForTesting({ characterID: 99090101, corporationID: 1000035 }, {
    itemID: 9988400099001, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: gate.position.x, y: gate.position.y + 30_000, z: gate.position.z }, mode: "STOP" },
    radius: 50 }, SYSTEM);
  scene.dynamicEntities.set(player.itemID, player);
  const session = { clientID: 99090101, characterID: 99090101, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: SYSTEM, shipID: player.itemID, visibleDynamicEntityIDs: new Set() } };
  player.session = session;
  scene.sessions.set(session.clientID, session);
  t.mock.method(space, "getSceneForSession", () => scene);
  const before = new Set(scene.dynamicEntities.keys());
  const result = handleGateJumpInCommand(session, argumentText, null, { emitChatFeedback: false });
  assert.equal(result.success, true, result.message);
  const ids = [...scene.dynamicEntities.keys()].filter((id) => !before.has(id));
  assert.ok(ids.length >= 1, "the command spawned hulls");
  t.after(() => {
    scene.sessions.delete(session.clientID);
    for (const id of [player.itemID, ...ids]) {
      try { npcService.despawn?.(id); } catch (_) { /* gone */ }
      if (scene.dynamicEntities.has(id)) scene.removeDynamicEntity(id, { broadcast: false, persistSpaceState: false });
    }
  });
  return { scene, gate, ids, lines, npcService, player,
    clock: { get: () => simNow, set: (value) => { simNow = value; } } };
}

// Advance the scene the way the server does: scene tick (movement, cloak expiry) then the NPC
// behaviour loop, every 250 ms.
function run(f, fromMs, toMs, each) {
  for (let ms = fromMs + 250; ms <= toMs; ms += 250) {
    f.clock.set(ms);
    f.scene.tick(ms);
    f.npcService.tickScene(f.scene, ms);
    f.scene.processStargateJumpCloakExpirations(ms);
    if (each) each(ms);
  }
}

test("a passive jumped-in NPC hull keeps its jump cloak for the whole cloakMs while its controller thinks", { skip }, (t) => {
  const f = commandFixture(t);
  for (const id of f.ids) assert.equal(f.scene.getEntityByID(id).stargateJumpCloak, true, "the command jumped it in");
  for (const id of f.ids) f.npcService.getControllerByEntityID(id).nextThinkAtMs = 0;
  const trace = [];
  run(f, NOW, NOW + 2_750, (ms) => {
    for (const id of f.ids) {
      const hull = f.scene.getEntityByID(id);
      if (!hull.stargateJumpCloak) trace.push(`+${ms - NOW} ms ship=${id} mode=${hull.mode} speedFraction=${hull.speedFraction}`);
    }
  });
  const cancelled = f.lines.filter((line) => line.includes("cloak cancelled"));
  assert.deepEqual(cancelled, [], `cloak dropped early: ${trace.join("; ")}`);
  for (const id of f.ids) assert.equal(f.scene.getEntityByID(id).stargateJumpCloak, true, `ship ${id} still cloaked at +2750 ms`);
  run(f, NOW + 2_750, NOW + 3_250);
  for (const id of f.ids) assert.ok(!f.scene.getEntityByID(id).stargateJumpCloak, `ship ${id} decloaked at cloakMs`);
  assert.equal(f.lines.filter((line) => line.includes("reason=expired")).length, f.ids.length);
});

// A REAL Living Universe jump-in (livingUniverseRuntime placeJumpInHulls -> spawnAtAnchor at the
// gate -> livingGateTravel.jumpIn): real scene, real npc service, real gate travel, a real player
// ship on the grid, a haul flight that jumps into Jita from its previous system.
function lurFixture(t) {
  NOW += 600_000;
  const space = require("../src/space/runtime");
  const npcService = require("../src/space/npc");
  const helpers = require("./helpers/livingWorld");
  const worldData = require("../src/space/worldData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const npcData = require("../src/space/npc/npcData");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const logger = require("../src/utils/logger");
  const lines = [];
  t.mock.method(logger, "info", (line) => { lines.push(String(line)); });
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const scene = space.ensureScene(SYSTEM);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const gates = scene.staticEntities.filter((e) => e.kind === "stargate" && e.destinationSolarSystemID);
  assert.ok(gates.length >= 2, "Jita has two gates");
  const incoming = gates[0], outgoing = gates[1];
  const prevID = incoming.destinationSolarSystemID, nextID = outgoing.destinationSolarSystemID;
  const prevGate = worldData.getStargatesForSystem(prevID).find((g) => g.destinationSolarSystemID === SYSTEM);
  const nextGate = worldData.getStargatesForSystem(nextID).find((g) => g.destinationSolarSystemID === SYSTEM);
  assert.ok(prevGate && nextGate);
  const types = require("../src/services/inventory/itemTypeRegistry");
  const type = types.listShipTypeIDs().map((row) => types.resolveItemByTypeID(row.typeID))
    .find((row) => row.name === "Badger" && row.published);
  const player = space._testing.buildShipEntityForTesting({ characterID: 99090101, corporationID: 1000035 }, {
    itemID: 9988400099001, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: incoming.position.x, y: incoming.position.y + 30_000, z: incoming.position.z }, mode: "STOP" },
    radius: 50 }, SYSTEM);
  scene.dynamicEntities.set(player.itemID, player);
  const session = { clientID: 99090101, characterID: 99090101, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: SYSTEM, shipID: player.itemID, visibleDynamicEntityIDs: new Set() } };
  player.session = session;
  scene.sessions.set(session.clientID, session);
  const profileID = catalog.getLivingProfileID("jita_hauler_standard_tayra_v1");
  const profile = npcData.getNpcProfile(profileID);
  const route = { routeID: "cloak-route", kind: "network", systemIDs: [prevID, SYSTEM, nextID],
    endpointStationIDs: [], edges: [
      { sourceSystemID: prevID, destinationSystemID: SYSTEM, sourceGateID: prevGate.itemID, destinationGateID: incoming.itemID },
      { sourceSystemID: SYSTEM, destinationSystemID: nextID, sourceGateID: outgoing.itemID, destinationGateID: nextGate.itemID },
    ] };
  const actors = Array.from({ length: 2 }, (_unused, index) => helpers.actor(`cloak-a${index}`, {
    role: "hauler", profileID, shipTypeID: profile.shipTypeID, corporationID: 1000135, factionID: 500011,
    homeSystemID: prevID, currentSystemID: prevID, pilot: { characterID: 91_100_000 + index } }));
  const flight = helpers.flight("cloak-flight", actors, { family: "hauler", spawnGroupID: "living_jita_hauler_standard", routeID: route.routeID,
    currentSystemID: prevID, currentNodeIndex: 0, direction: 1, phase: "virtual_departure", materialized: false,
    entityIDs: [], homeCorporationID: 1000135, homeSystemID: prevID, nextTransitionAtMs: NOW - 1 });
  delete flight.ships;
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { livingUniverseCorporationStockEnabled: false, livingConflictEnabled: false },
    log: { warn() {}, info: (line) => lines.push(String(line)), error() {}, debug() {} },
    livingEconomyRuntime: { registerReplacementLoss: () => [], registerSalvageOpportunity: () => {},
      shouldHoldReplacementFlight: () => false, notifyStationArrival: () => {}, getFlightCargo: () => [],
      isFlightCargoHull: () => false, shouldHoldFreightFlight: () => false, shouldHoldMiningFlight: () => false } });
  helpers.installUniverse({ runtime, actors, flights: [flight], nowMs: NOW });
  runtime._testing.setRouteDefinitionsForTest([route]);
  t.after(() => {
    try { runtime.machines.cleanupPhysicalFlight(flight); } catch (_) { /* already gone */ }
    scene.sessions.delete(session.clientID);
    for (const id of [player.itemID, ...flight.entityIDs]) {
      if (scene.dynamicEntities.has(id)) scene.removeDynamicEntity(id, { broadcast: false, persistSpaceState: false });
    }
  });
  return { scene, space, npcService, runtime, route, flight, lines, incoming,
    clock: { get: () => simNow, set: (value) => { simNow = value; } } };
}

test("a real LU flight that jumps into an observed system keeps its jump cloak for the whole cloak, ticking the real scene and NPC loop", { skip }, (t) => {
  const f = lurFixture(t);
  f.runtime.machines.tickVirtual(f.space, f.route, f.flight, NOW);
  assert.equal(f.flight.materialized, true, `placed: ${f.flight.lastError}`);
  assert.equal(f.flight.phase, "gate_arrival");
  const ids = [...f.flight.entityIDs];
  assert.ok(ids.length >= 1);
  const cloakUntil = Math.min(...ids.map((id) => f.scene.getEntityByID(id).stargateJumpCloakUntilMs));
  const trace = [];
  run(f, NOW, cloakUntil - 250, (ms) => {
    f.runtime.machines.tickPhysical(f.space, f.route, f.flight, ms);
    for (const id of ids) {
      const hull = f.scene.getEntityByID(id);
      if (!hull.stargateJumpCloak) trace.push(`+${ms - NOW} ms ship=${id} mode=${hull.mode} phase=${f.flight.phase}`);
    }
  });
  assert.deepEqual(f.lines.filter((line) => line.includes("cloak cancelled")), [], `cloak dropped early: ${trace.join("; ")}`);
  for (const id of ids) assert.equal(f.scene.getEntityByID(id).stargateJumpCloak, true);
  // The cloak then ends by expiry only, and the flight carries on with its route.
  run(f, cloakUntil - 250, cloakUntil + 1_000, (ms) => f.runtime.machines.tickPhysical(f.space, f.route, f.flight, ms));
  const ended = f.lines.filter((line) => line.includes("cloak cancelled"));
  assert.equal(ended.length, ids.length);
  assert.ok(ended.every((line) => line.endsWith("reason=expired")), ended.join("; "));
});
