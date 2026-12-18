"use strict";

// base-fix4 (31 Oct 2026): `/population stage gate N S [busiest]` must HOLD the staged flight in gate dwell
// for S seconds (Installer runs on base-fix3 12ad1abf: the hulls finished the leg and gate-jumped at
// once, 'NpcDestruction reason=gateJump' at t+8 s). Real Jita scene, real native NPC spawn, the real
// scene tick + NPC loop, a real player ship on the grid, the real LU runtime with a three-system route.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const SYSTEM = 30000142;
// The Jita scene is shared by the tests of this file and its sim clock never runs backwards.
let NOW = 1_800_000_000_000 + 7_200_000;

function fixture(t, startPhase = "virtual_departure", { flightCount = 1, actorsPer = 2 } = {}) {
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
  // The pilot sits beside the outgoing gate, as /population stage gate ... busiest puts them.
  const player = space._testing.buildShipEntityForTesting({ characterID: 99090102, corporationID: 1000035 }, {
    itemID: 9988400099002, typeID: type.typeID, groupID: type.groupID, categoryID: 6,
    spaceState: { position: { x: outgoing.position.x + (Number(outgoing.radius) || 0) + 1_500, y: outgoing.position.y, z: outgoing.position.z }, mode: "STOP" },
    radius: 50 }, SYSTEM);
  scene.dynamicEntities.set(player.itemID, player);
  const session = { clientID: 99090102, characterID: 99090102, socket: { destroyed: false }, _space: {
    initialStateSent: true, systemID: SYSTEM, shipID: player.itemID, visibleDynamicEntityIDs: new Set() } };
  player.session = session;
  scene.sessions.set(session.clientID, session);
  const profileID = catalog.getLivingProfileID("jita_hauler_standard_tayra_v1");
  const profile = npcData.getNpcProfile(profileID);
  const route = { routeID: "stage-hold-route", kind: "network", systemIDs: [prevID, SYSTEM, nextID],
    endpointStationIDs: [], edges: [
      { sourceSystemID: prevID, destinationSystemID: SYSTEM, sourceGateID: prevGate.itemID, destinationGateID: incoming.itemID },
      { sourceSystemID: SYSTEM, destinationSystemID: nextID, sourceGateID: outgoing.itemID, destinationGateID: nextGate.itemID },
    ] };
  const allActors = [];
  const flights = Array.from({ length: flightCount }, (_unused, f) => {
    const actors = Array.from({ length: actorsPer }, (_u, index) => helpers.actor(`hold-a${f}-${index}`, {
      role: "hauler", profileID, shipTypeID: profile.shipTypeID, corporationID: 1000135, factionID: 500011,
      homeSystemID: prevID, currentSystemID: prevID, pilot: { characterID: 91_200_000 + f * 10 + index } }));
    allActors.push(...actors);
    const row = helpers.flight(f === 0 ? "hold-flight" : `hold-flight-${f}`, actors, { family: "hauler", spawnGroupID: "living_jita_hauler_standard", routeID: route.routeID,
      currentSystemID: prevID, currentNodeIndex: 0, direction: 1, phase: startPhase, materialized: false,
      entityIDs: [], homeCorporationID: 1000135, homeSystemID: prevID, nextTransitionAtMs: NOW + 60_000 });
    delete row.ships;
    return row;
  });
  const flight = flights[0];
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
  return { scene, space, npcService, runtime, route, flight, flights, lines, incoming, outgoing, player,
    clock: { get: () => simNow, set: (value) => { simNow = value; } } };
}

// The scene tick, the NPC loop and the flight's physical machine, every 250 ms, like the server.
function run(f, fromMs, toMs, each) {
  for (let ms = fromMs + 250; ms <= toMs; ms += 250) {
    f.clock.set(ms);
    f.scene.tick(ms);
    f.npcService.tickScene(f.scene, ms);
    f.runtime.machines.runScheduledFlights(f.space, ms);
    if (each) each(ms);
  }
}

// A flying flight and a docked one (the live runs launched the hauler from its dock).
for (const startPhase of ["virtual_departure", "docked"]) {
test(`a staged gate flight (${startPhase}) stays in gate dwell at its outgoing gate for S seconds and leaves after S`, { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, startPhase);
  const holdSeconds = 40;
  f.runtime.machines.rebuildFlightSchedule(NOW);
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 1, 99, NOW, true,
    { gateID: f.outgoing.itemID, parkSeconds: holdSeconds });
  assert.deepEqual([...staged], ["hold-flight"], JSON.stringify(staged.rejected));
  assert.equal(f.flight.materialized, true, `placed: ${f.flight.lastError}`);
  const distanceToGate = () => {
    const hull = f.scene.getEntityByID(f.flight.entityIDs[0]);
    const p = hull.position, g = f.outgoing.position;
    return Math.hypot(p.x - g.x, p.y - g.y, p.z - g.z);
  };
  // Right after staging: landed beside the gate, stopped, not in warp, in gate dwell for the whole hold.
  assert.equal(f.flight.phase, "gate_dwell");
  assert.ok(distanceToGate() < 15_000 + (Number(f.outgoing.radius) || 0), `landed at the outgoing gate (${Math.round(distanceToGate())} m)`);
  for (const id of f.flight.entityIDs) assert.notEqual(f.scene.getEntityByID(id).mode, "WARP", "not in warp");
  assert.ok(f.flight.nextTransitionAtMs >= NOW + holdSeconds * 1000 - 1000, "held for the asked seconds");
  const surface = () => distanceToGate() - (Number(f.outgoing.radius) || 0);
  t.diagnostic(`${startPhase}: landed ${Math.round(surface())} m off the gate surface (radius ${f.outgoing.radius}), hull mode ${f.scene.getEntityByID(f.flight.entityIDs[0]).mode}`);
  assert.ok(surface() < 6_000, `landed within arrival distance of the gate (${Math.round(surface())} m off its surface)`);
  const trace = [];
  const check = (ms) => {
    const left = Math.round((NOW + holdSeconds * 1000 - ms) / 1000);
    if (ms % 5_000 === 0) trace.push(`+${(ms - NOW) / 1000}s phase=${f.flight.phase} mat=${f.flight.materialized} gate=${f.flight.materialized && f.scene.getEntityByID(f.flight.entityIDs[0]) ? Math.round(distanceToGate()) : "-"}`);
    if (left >= 1) {
      assert.equal(f.flight.materialized, true, `still on the grid at +${(ms - NOW) / 1000}s: ${trace.join("; ")}`);
      assert.equal(f.flight.phase, "gate_dwell", `same phase at +${(ms - NOW) / 1000}s: ${trace.join("; ")}`);
      assert.ok(distanceToGate() < 15_000 + (Number(f.outgoing.radius) || 0), `beside the outgoing gate at +${(ms - NOW) / 1000}s: ${trace.join("; ")}`);
    }
  };
  run(f, NOW, NOW + (holdSeconds - 1) * 1000, check);
  assert.equal(f.flight.phase, "gate_dwell");
  run(f, NOW + (holdSeconds - 1) * 1000, NOW + (holdSeconds + 12) * 1000);
  assert.equal(f.flight.materialized === true && f.flight.phase === "gate_dwell", false,
    `left the gate after the hold: ${trace.join("; ")} phase=${f.flight.phase}`);
  assert.equal(staged.parked && staged.parked[0].holdSeconds, holdSeconds, "the staging reports the park seconds");
});
}

// base-fix5 (31 Oct 2026): `/population stage gate 6 S busiest` staged 1 of 6 live ('gate-placement-failed=5': the 8 ms
// spawn budget of one tick refused every flight after the first), and a single hauler could land ~28 km from the
// pilot (the arrival spacing pushes a spawn out on a crowded gate). N flights must ALL be placed, each hull on its own
// point within jump reach (<= 2.5 km) of the outgoing gate's surface, held in gate dwell (the command then lands the pilot
// beside the first hull, pilotPointBesideHull). Seen without the placement: the spawn spot is 2.9-3.2 km off the surface and
// 6 flights ended 857 m .. 25 km out (arrival spacing).
test("six staged gate flights are all placed within 2.5 km of the gate surface, on distinct points, held in gate dwell", { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, "virtual_departure", { flightCount: 6, actorsPer: 2 });
  const holdSeconds = 40;
  f.runtime.machines.rebuildFlightSchedule(NOW);
  const budgetBefore = { count: f.runtime._testing.getMaterializationsThisTick(), spentMs: f.runtime._testing.getMaterializeSpentMs() };
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 6, 99, NOW, true,
    { gateID: f.outgoing.itemID, parkSeconds: holdSeconds });
  assert.equal(staged.length, 6, `exact count: ${JSON.stringify(staged.rejected)}`);
  // The per-flight budget reset is scoped to the staging call: the tick's counters are as they were, so a real materialisation
  // later in the same tick still sees the true budget.
  assert.deepEqual({ count: f.runtime._testing.getMaterializationsThisTick(), spentMs: f.runtime._testing.getMaterializeSpentMs() }, budgetBefore,
    "the tick's spawn counters are restored after the staging");
  const radius = Number(f.outgoing.radius) || 0;
  const hulls = f.flights.flatMap((row) => row.entityIDs.map((id) => f.scene.getEntityByID(id)));
  assert.equal(hulls.length, 12, "every flight has both hulls on the grid");
  assert.ok(hulls.every(Boolean));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const surfaces = hulls.map((hull) => dist(hull.position, f.outgoing.position) - radius);
  t.diagnostic(`6 flights / 12 hulls: ${Math.round(Math.min(...surfaces))}-${Math.round(Math.max(...surfaces))} m off the gate surface (radius ${radius})`);
  for (const row of f.flights) {
    assert.equal(row.materialized, true);
    assert.equal(row.phase, "gate_dwell");
    assert.ok(row.nextTransitionAtMs >= NOW + holdSeconds * 1000 - 1000, "held for the asked seconds");
  }
  for (const hull of hulls) {
    assert.notEqual(hull.mode, "WARP", "not in warp");
    const surface = dist(hull.position, f.outgoing.position) - radius;
    assert.ok(surface <= 2_500, `within jump reach of the gate surface (${Math.round(surface)} m)`);
    assert.ok(surface >= 1_000, `not inside the gate (${Math.round(surface)} m)`);
  }
  for (let i = 0; i < hulls.length; i += 1) for (let j = 0; j < i; j += 1) {
    assert.ok(dist(hulls[i].position, hulls[j].position) > (Number(hulls[i].radius) || 0) + (Number(hulls[j].radius) || 0) + 200,
      `hulls ${i} and ${j} do not overlap (${Math.round(dist(hulls[i].position, hulls[j].position))} m)`);
  }
  assert.equal(staged.parked.length, 6, "the staging lists each parked flight");
  assert.equal(staged.parked.flatMap((p) => p.surfaceMeters).length, 12, "and each hull's distance off the gate surface");
  const spots = staged.parked.flatMap((p) => p.points);
  assert.equal(spots.length, 12, "and each hull's place, for the pilot");
  // The pilot lands 3-5 km from the first hull, 1.5 km off the surface (not on the fixed +x point, a gate diameter away on a big gate).
  const placement = require("../src/_secondary/stageCelestialPlacement");
  const pilot = placement.pilotPointBesideHull(f.outgoing, spots);
  t.diagnostic(`pilot ${Math.round(dist(pilot, spots[0]))} m from the first hull`);
  assert.ok(dist(pilot, spots[0]) >= 3_000 && dist(pilot, spots[0]) <= 5_000);
  run(f, NOW, NOW + (holdSeconds - 1) * 1000, (ms) => {
    for (const row of f.flights) {
      assert.equal(row.materialized, true, `${row.flightID} still on the grid at +${(ms - NOW) / 1000}s`);
      assert.equal(row.phase, "gate_dwell", `${row.flightID} same phase at +${(ms - NOW) / 1000}s`);
    }
  });
  run(f, NOW + (holdSeconds - 1) * 1000, NOW + (holdSeconds + 12) * 1000);
  assert.ok(f.flights.every((row) => !(row.materialized === true && row.phase === "gate_dwell")), "all leave the gate after the hold");
});

// A refused placement rejects that flight, restores it, and does not stop the others (the real refusal was the time budget).
test("a gate staging whose spawn is refused for one flight rejects it, restores it, and places the others", { skip, timeout: 170000 }, (t) => {
  const f = fixture(t, "virtual_departure", { flightCount: 2, actorsPer: 1 });
  f.runtime.machines.rebuildFlightSchedule(NOW);
  const spawnService = require("../src/space/npc/npcService");
  const real = spawnService.spawnNpcGroupInSystem;
  let calls = 0;
  t.mock.method(spawnService, "spawnNpcGroupInSystem", (...args) => {
    calls += 1;
    return calls === 1 ? { success: false, errorMsg: "TEST_REFUSED" } : real.apply(spawnService, args);
  });
  const staged = f.runtime.stageFlightsForPresence(f.space, SYSTEM, 2, 99, NOW, true, { gateID: f.outgoing.itemID, parkSeconds: 30 });
  assert.equal(staged.length, 1, "one placed, one refused");
  assert.equal(staged.rejected["gate-placement-failed"], 1);
  assert.ok(f.lines.some((line) => /gate placement refused for .*TEST_REFUSED/.test(line)), "the refusal reason is logged");
  const refused = f.flights.find((row) => !staged.includes(row.flightID));
  assert.equal(refused.materialized === true, false, "the refused flight is not left on the grid");
  assert.ok(String(refused.phase).startsWith("virtual_"), `and keeps its own phase (${refused.phase})`);
});
