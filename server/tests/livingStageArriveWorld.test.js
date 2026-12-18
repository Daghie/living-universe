"use strict";

// stage-arrive (1 Nov 2026): `/population stage arrive N S [busiest|gateID]` in a REAL scene: real Jita scene, real native NPC
// spawn, the REAL gate-travel jump-in, the real scene tick + NPC loop, a real player ship on the grid, the real LU runtime
// with a three-system route. A staged flight appears at the INCOMING gate cloaked (jumpIn line, LivingArrival jump-in,
// gateArrival record), is held S seconds, and the faction filter picks only matching flights.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const SYSTEM = 30000142;
let NOW = 1_800_000_000_000 + 9_000_000;

// specs: [{ id, factionID }]; every flight flies prev -> Jita -> next and sits virtual in `prev`.
function fixture(t, specs) {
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
  // The pilot sits 30 km off the incoming gate (a scenario warps there itself).
  const player = space._testing.buildShipEntityForTesting({ characterID: 99090103, corporationID: 1000035 }, {
    itemID: 9988400099003, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: incoming.position.x + (Number(incoming.radius) || 0) + 30_000, y: incoming.position.y, z: incoming.position.z }, mode: "STOP" },
    radius: 50 }, SYSTEM);
  scene.dynamicEntities.set(player.itemID, player);
  const session = { clientID: 99090103, characterID: 99090103, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: SYSTEM, shipID: player.itemID, visibleDynamicEntityIDs: new Set() } };
  player.session = session;
  scene.sessions.set(session.clientID, session);
  const profileID = catalog.getLivingProfileID("jita_hauler_standard_tayra_v1");
  const profile = npcData.getNpcProfile(profileID);
  const route = { routeID: "stage-arrive-route", kind: "network", systemIDs: [prevID, SYSTEM, nextID],
    endpointStationIDs: [], edges: [
      { sourceSystemID: prevID, destinationSystemID: SYSTEM, sourceGateID: prevGate.itemID, destinationGateID: incoming.itemID },
      { sourceSystemID: SYSTEM, destinationSystemID: nextID, sourceGateID: outgoing.itemID, destinationGateID: nextGate.itemID },
    ] };
  const allActors = [];
  const flights = specs.map((spec, f) => {
    const actors = Array.from({ length: 2 }, (_u, index) => helpers.actor(`arr-a${f}-${index}`, {
      role: "hauler", profileID, shipTypeID: profile.shipTypeID, corporationID: 1000135, factionID: spec.factionID,
      homeSystemID: prevID, currentSystemID: prevID, pilot: { characterID: 91_300_000 + f * 10 + index } }));
    allActors.push(...actors);
    const row = helpers.flight(spec.id, actors, { family: "hauler", spawnGroupID: "living_jita_hauler_standard", routeID: route.routeID,
      currentSystemID: prevID, currentNodeIndex: 0, direction: 1, phase: "virtual_departure", materialized: false,
      entityIDs: [], homeCorporationID: 1000135, homeFactionID: spec.factionID, homeSystemID: prevID, nextTransitionAtMs: NOW + 60_000 });
    delete row.ships;
    return row;
  });
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { livingUniverseCorporationStockEnabled: false, livingConflictEnabled: false },
    log: { warn() {}, info: (line) => lines.push(String(line)), error() {}, debug() {} },
    livingEconomyRuntime: { registerReplacementLoss: () => [], registerSalvageOpportunity: () => {},
      shouldHoldReplacementFlight: () => false, notifyStationArrival: () => {}, getFlightCargo: () => [],
      isFlightCargoHull: () => false, shouldHoldFreightFlight: () => false, shouldHoldMiningFlight: () => false } });
  helpers.installUniverse({ runtime, actors: allActors, flights, nowMs: NOW });
  runtime._testing.setRouteDefinitionsForTest([route]);
  t.after(() => {
    for (const row of flights) {
      try { runtime.machines.cleanupPhysicalFlight(row); } catch (_) { /* already gone */ }
    }
    scene.sessions.delete(session.clientID);
    for (const id of [player.itemID, ...flights.flatMap((row) => row.entityIDs)]) {
      if (scene.dynamicEntities.has(id)) scene.removeDynamicEntity(id, { broadcast: false, persistSpaceState: false });
    }
  });
  return { scene, space, npcService, runtime, route, flights, lines, incoming, outgoing, player,
    clock: { get: () => simNow, set: (value) => { simNow = value; } } };
}

function run(f, fromMs, toMs, each) {
  for (let ms = fromMs + 250; ms <= toMs; ms += 250) {
    f.clock.set(ms);
    f.scene.tick(ms);
    f.npcService.tickScene(f.scene, ms);
    f.runtime.machines.runScheduledFlights(f.space, ms);
    if (each) each(ms);
  }
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

test("stage arrive 1: the hull appears at the INCOMING gate cloaked, with jumpIn + LivingArrival jump-in + gateArrival record, held S", { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, [{ id: "arr-1", factionID: 500004 }]);
  const flight = f.flights[0];
  const holdSeconds = 40;
  // The due queue is never built: the staging call alone places the flight.
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 1, 0, NOW, true,
    { arrive: true, gateID: f.incoming.itemID, parkSeconds: holdSeconds });
  assert.deepEqual([...staged], ["arr-1"], JSON.stringify(staged.rejected));
  assert.equal(staged.gateID, f.incoming.itemID);
  assert.equal(flight.materialized, true, `placed: ${flight.lastError}`);
  assert.equal(flight.entityIDs.length, 2);
  const radius = Number(f.incoming.radius) || 0;
  const hulls = flight.entityIDs.map((id) => f.scene.getEntityByID(id));
  assert.ok(hulls.every(Boolean));
  for (const hull of hulls) {
    const surface = dist(hull.position, f.incoming.position) - radius;
    t.diagnostic(`hull ${hull.itemID}: ${Math.round(surface)} m off the incoming gate surface`);
    assert.ok(surface > 4_000 && surface < 20_000, `placed like a jumper, ~12 km off the incoming gate (${Math.round(surface)} m)`);
    assert.ok(dist(hull.position, f.outgoing.position) > 20_000, "not at the outgoing gate");
    assert.equal(hull.stargateJumpCloak, true, "under the jump cloak");
    assert.ok(hull.stargateJumpCloakUntilMs > NOW);
    assert.notEqual(hull.mode, "WARP");
  }
  for (const hull of hulls) {
    assert.ok(f.lines.some((line) => line === `[LivingGateTravel] jumpIn ship=${hull.itemID} gate=${f.incoming.itemID} cloakUntilMs=${hull.stargateJumpCloakUntilMs}`),
      `jumpIn log for ${hull.itemID}`);
  }
  assert.ok(f.lines.some((line) => new RegExp(`\\[LivingArrival\\] flight=arr-1 system=${SYSTEM} at=gate reason=jump-in`).test(line)), "LivingArrival jump-in");
  assert.equal(flight.gateArrival.gateID, f.incoming.itemID);
  assert.equal(flight.gateArrival.fromSystemID, f.route.systemIDs[0]);
  assert.equal(flight.phase, "gate_arrival");
  assert.ok(flight.nextTransitionAtMs >= NOW + holdSeconds * 1000 - 1000, "held for the asked seconds");
  // Held on the grid, then it plans its own next warp from where it sits.
  f.runtime.machines.rebuildFlightSchedule(NOW);
  run(f, NOW, NOW + (holdSeconds - 1) * 1000, (ms) => {
    assert.equal(flight.materialized, true, `still on the grid at +${(ms - NOW) / 1000}s`);
    assert.equal(flight.phase, "gate_arrival", `same phase at +${(ms - NOW) / 1000}s (${flight.phase})`);
  });
  run(f, NOW + (holdSeconds - 1) * 1000, NOW + (holdSeconds + 12) * 1000);
  assert.notEqual(flight.phase, "gate_arrival", "after the hold it carries on");
});

test("stage arrive N with a faction filter picks only matching flights; the exact count is reported", { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, [{ id: "arr-e1", factionID: 500004 }, { id: "arr-p1", factionID: 500011 }, { id: "arr-p2", factionID: 500012 }]);
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 3, 0, NOW, true,
    { arrive: true, busiestGate: true, parkSeconds: 20, faction: "pirate" });
  assert.deepEqual([...staged].sort(), ["arr-p1", "arr-p2"], JSON.stringify(staged.rejected));
  assert.equal(staged.rejected["faction-filter"], 1);
  const byID = Object.fromEntries(f.flights.map((row) => [row.flightID, row]));
  assert.equal(byID["arr-e1"].materialized === true, false, "the empire flight is left alone");
  assert.equal(byID["arr-e1"].phase, "virtual_departure");
  for (const id of ["arr-p1", "arr-p2"]) {
    assert.equal(byID[id].materialized, true);
    assert.equal(byID[id].gateArrival.gateID, f.incoming.itemID);
  }
  // Both flights placed in ONE call: the per-tick spawn budget does not refuse the second.
  assert.equal(staged.arrivals.length, 2);
});

test("stage arrive with the empire filter and a factionID", { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, [{ id: "arr-e2", factionID: 500004 }, { id: "arr-p3", factionID: 500011 }]);
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 2, 0, NOW, true,
    { arrive: true, busiestGate: true, parkSeconds: 20, faction: "empire" });
  assert.deepEqual([...staged], ["arr-e2"]);
  const again = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 2, 0, NOW, true,
    { arrive: true, busiestGate: true, parkSeconds: 20, faction: 500011 });
  assert.deepEqual([...again], ["arr-p3"]);
});

// E1 shape (LU Logic checklist 6): the staged arrival is cloaked for DEFAULT_CLOAK_MS (3 s), a lock inside the cloak is
// refused, and a lock after it makes the escape ladder jump the flight back through the gate it came in by.
test("stage arrive 1: cloaked 3 s (lock refused), then a lock sends the flight back through the incoming gate (jumpBack)", { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, [{ id: "arr-lock", factionID: 500011 }]);
  const flight = f.flights[0];
  // The scene only needs to accept the player's destiny updates.
  const originalSend = f.scene.sendDestinyUpdates;
  f.scene.sendDestinyUpdates = (recipient, updates) => (updates && updates[0] ? updates[0].stamp : 0);
  t.after(() => { f.scene.sendDestinyUpdates = originalSend; });
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 1, 0, NOW, true,
    { arrive: true, gateID: f.incoming.itemID, parkSeconds: 120 });
  assert.deepEqual([...staged], ["arr-lock"], JSON.stringify(staged.rejected));
  const hulls = flight.entityIDs.map((id) => f.scene.getEntityByID(id));
  const lead = hulls[0];
  const DEFAULT_CLOAK_MS = 3_000;
  assert.equal(lead.stargateJumpCloakDurationMs, DEFAULT_CLOAK_MS, "the full default jump cloak");
  assert.equal(lead.stargateJumpCloakUntilMs, NOW + DEFAULT_CLOAK_MS);
  // The pilot comes within 6 km of the lead hull (the highsec lock only makes a prepared flight LEAVE when the locker is within 30 km).
  const near = { x: lead.position.x + 6_000, y: lead.position.y, z: lead.position.z };
  const moved = f.scene.teleportDynamicEntityToPoint(f.player, near, { direction: { x: -1, y: 0, z: 0 } });
  assert.notEqual(moved && moved.success, false, "pilot moved beside the hull");
  // A lock inside the cloak is refused.
  const refused = f.scene.addTarget(f.player.session, lead.itemID);
  assert.equal(refused.success, false, `lock on a cloaked arrival must fail: ${JSON.stringify(refused)}`);
  // Past the cloak the lock goes through and the ladder takes over.
  run(f, NOW, NOW + DEFAULT_CLOAK_MS + 1_000);
  assert.ok(!lead.stargateJumpCloak, "cloak over");
  const lock = f.scene.addTarget(f.player.session, lead.itemID);
  assert.notEqual(lock.success, false, `lock after the cloak is accepted: ${JSON.stringify(lock)}`);
  const from = NOW + DEFAULT_CLOAK_MS + 1_000;
  run(f, from, from + 150_000, () => {});
  const jumpBackLines = f.lines.filter((line) => /\[LivingFlee\] flight=arr-lock .*decision=jump-back/.test(line));
  assert.ok(jumpBackLines.length >= 1, `the escape ladder chose jumpBack:\n${f.lines.filter((l) => /LivingFlee|LivingPilot/.test(l)).slice(-12).join("\n")}`);
  assert.equal(flight.currentSystemID, f.route.systemIDs[0], "it went back to the system it came from");
});
