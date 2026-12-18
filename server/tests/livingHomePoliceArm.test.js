"use strict";
// b22 B2 / #392: the hostility sweep wakes a pirate-faction police wing in its OWN home when a non-friendly player is on its
// GRID (not merely in the system), holds it awake >= 60 s after the player is gone, and logs one line per change (Perf f97edd35).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const npcEngagementPolicy = require("../src/space/npc/npcEngagementPolicy");
const world = require("./helpers/livingWorld");

const HUNTING_GROUND = 31_000_007, ENTITY_ID = 8_101, PLAYER = 92_000_101, GURISTAS = 500_010, EMPIRE = 500_001;
const NOW = 1_800_000_000_000, SYNC = 5_000, HOLD = 60_000, GRID = "bubble-1";

function setup(t, { family = "police", faction = GURISTAS, home = true, standing = 0, playerBubble = GRID, flightExtra = {} } = {}) {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  t.mock.method(corridors, "forWorld", () => ({
    corridors: [{ pirateFactionID: GURISTAS, homeSystemIDs: home ? [HUNTING_GROUND] : [] }], corridorsFor: () => [],
  }));
  t.mock.method(require("../src/services/character/standingRuntime"), "getCharacterRawStanding", () => standing);
  const controller = { entityID: ENTITY_ID, runtimeKind: "nativeAmbient", nextThinkAtMs: Number.MAX_SAFE_INTEGER };
  const infos = [];
  const npcService = { getControllerByEntityID: id => (id === ENTITY_ID ? controller : null),
    setBehaviorOverrides: (id, o) => { controller.behaviorOverrides = o; return { success: true }; } };
  const universe = createLivingUniverseRuntime({ npcService });
  const actor = world.actor("living_actor_0", { role: "police", factionID: faction, currentSystemID: HUNTING_GROUND,
    liveEntityID: ENTITY_ID, pilot: { characterID: 3_100_001, factionID: faction } });
  const flight = world.installUniverse({ actors: [actor], flights: [world.flight("flight-under-test", [actor], {
    family, homeFactionID: faction, currentSystemID: HUNTING_GROUND, phase: "in_space", materialized: true,
    entityIDs: [ENTITY_ID], leadEntityID: ENTITY_ID, ...flightExtra })], runtime: universe }).flight;
  const hull = { itemID: ENTITY_ID, kind: "ship", nativeNpc: true, livingUniverseFlightID: "flight-under-test",
    npcEngagementPosture: npcEngagementPolicy.POSTURE.RESPONDER, npcRole: "police", warFactionID: faction, bubbleID: GRID,
    position: { x: 0, y: 0, z: 0 }, systemID: HUNTING_GROUND, activeModuleEffects: new Map(), lockedTargets: new Map() };
  const ship = { itemID: 77, kind: "ship", session: { characterID: PLAYER }, bubbleID: playerBubble, position: { x: 1, y: 0, z: 0 } };
  const scene = { systemID: HUNTING_GROUND, sessions: new Map([[1, { characterID: PLAYER, _space: { shipID: 77 } }]]),
    getEntityByID: id => (id === ENTITY_ID ? hull : id === 77 ? ship : null), getSortedPendingTargetLocks: () => [],
    getShipEntityForSession: s => (s._space?.shipID === 77 ? ship : null) };
  const runtime = { scenes: new Map([[HUNTING_GROUND, scene]]) };
  return { universe, controller, runtime, scene, flight, sweep: at => universe.machines.syncHostilityPostures(runtime, at) };
}

test("HN1 arm: a home-police wing wakes (armed, RESPONDER, no predator stamp) for a neutral player on its grid", t => {
  const s = setup(t); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeCombat");
  assert.equal(s.controller.livingHostilityPromoted, true);
  assert.equal(s.scene.getEntityByID(ENTITY_ID).npcEngagementPosture, "responder", "HN5: never PREDATOR");
});
test("Perf 1: a player elsewhere in the system (another grid) wakes nobody", t => {
  const s = setup(t, { playerBubble: "bubble-2" }); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeAmbient");
});
test("friendly player (standing > 0) on the grid wakes nobody", t => {
  const s = setup(t, { standing: 5 }); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeAmbient");
});
test("control (a): empire police stay aggression-only", t => {
  const s = setup(t, { faction: EMPIRE }); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeAmbient");
});
test("control (b): a pirate escort / convoy wing does not arm", t => {
  for (const family of ["escort", "convoy"]) {
    const s = setup(t, { family }); s.sweep(NOW);
    assert.equal(s.controller.runtimeKind, "nativeAmbient", family);
  }
  const s = setup(t, { flightExtra: { isEscortFlight: true } }); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeAmbient", "police wing on escort duty");
});
test("control (c): a home-police wing outside its home does not arm", t => {
  const s = setup(t, { home: false }); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeAmbient");
});
test("Perf 2: the player leaves -> still armed before 60 s, disarmed after", t => {
  const s = setup(t); s.sweep(NOW);
  assert.equal(s.controller.runtimeKind, "nativeCombat");
  s.scene.sessions.clear();
  s.sweep(NOW + SYNC);
  assert.equal(s.controller.runtimeKind, "nativeCombat", "no flapping on the next sync");
  s.sweep(NOW + HOLD - 1);
  assert.equal(s.controller.runtimeKind, "nativeCombat");
  s.sweep(NOW + HOLD + SYNC + 1);
  assert.equal(s.controller.runtimeKind, "nativeAmbient");
});


test("Perf gate flag: the sweep marks a home-police controller armed and clears it on release; empire police never get it", t => {
  const s = setup(t); s.sweep(NOW);
  assert.equal(s.controller.homePoliceArmed, true);
  s.scene.sessions.clear();
  s.sweep(NOW + HOLD + SYNC + 1);
  assert.equal(s.controller.homePoliceArmed, false);
  const e = setup(t, { faction: EMPIRE }); e.sweep(NOW);
  assert.notEqual(e.controller.homePoliceArmed, true);
});
