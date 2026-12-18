"use strict";

// #83: the sustained-fire early-out (2 s) refreshed only the hull that was hit, so a flight's
// wingmates kept their first-promotion aggression stamp. Past the threat-memory window (and the
// 15-minute faction hostility window) they could no longer admit an aggressor the tackled ship
// still counts (isLivingPlayerTargetWithoutHostility reads that stamp). While the fight goes on
// the whole flight is walked once a minute; the hot path stays an O(1) early-out between walks.
// Two rows: the no-runtime fallback in npcService, and the live path (the living runtime's
// combatPilots.onHit, which production always takes when the runtime is up).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const registry = require("../src/space/npc/npcRegistry");
const space = require("../src/space/runtime");
const npcService = require("../src/space/npc/npcService");
const policy = require("../src/space/npc/npcEngagementPolicy");
const transition = require("../src/space/npc/livingCombatTransition");
const { createCombatPilotsRuntime } = require("../src/space/npc/ambientTraffic/livingCombatPilotsRuntime");
const livingUniverseRuntime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

const SYSTEM = 30_000_142;
const FLIGHT = "flight-83";
const T0 = 1_000_000;
const WING = [9_830_001, 9_830_002, 9_830_003];

function fixture(t) {
  const controllers = WING.map((entityID) => ({ entityID, systemID: SYSTEM, runtimeKind: "nativeAmbient",
    operatorKind: "livingUniverse", lastAggressedAtMs: 0 }));
  const entities = new Map(WING.map((entityID, i) => [entityID,
    { itemID: entityID, kind: "ship", typeID: 621, livingUniverseFlightID: FLIGHT, npcRole: "police",
      npcEngagementPosture: "bystander", npcPilotCharacterID: 7000 + i }]));
  for (const controller of controllers) registry.registerController(controller);
  t.after(() => { for (const controller of controllers) registry.unregisterController(controller.entityID); });
  t.mock.method(space, "ensureScene", () => ({ getEntityByID: (id) => entities.get(Number(id)) || null }));
  const attacker = { itemID: 5, kind: "ship", session: { characterID: 9001 } };
  return {
    controllerOf: (entityID) => registry.getControllerByEntityID(entityID),
    hit(entityID, now) {
      const result = npcService.noteNpcIncomingAggression(entities.get(entityID), attacker, now);
      assert.equal(result.success, true, `the hit on ${entityID} was noted`);
    },
  };
}

test("#83: a sustained fight refreshes the whole flight's aggression stamps every 60 s", (t) => {
  const f = fixture(t);
  f.hit(WING[0], T0);
  assert.deepEqual(WING.map((id) => f.controllerOf(id).lastAggressedAtMs), [T0, T0, T0],
    "the first hit promotes - and stamps - the whole flight");

  // Sustained fire: one note a second on the same hull takes the 2 s early-out.
  for (let s = 1; s < 59; s++) f.hit(WING[0], T0 + s * 1_000);
  assert.deepEqual(WING.slice(1).map((id) => f.controllerOf(id).lastAggressedAtMs), [T0, T0],
    "inside the cadence only the hit hull's own stamp moves (the O(1) early-out)");

  // Past the cadence the whole flight is walked again: the wingmates' stamps stay inside the window.
  f.hit(WING[0], T0 + 60_000);
  assert.deepEqual(WING.map((id) => f.controllerOf(id).lastAggressedAtMs), [T0 + 60_000, T0 + 60_000, T0 + 60_000],
    "the wingmates' stamps are refreshed while the fight continues");
});

// #83 live path: production never reaches the fallback above. With the living runtime up, npcService
// delegates to combatPilots.onHit, whose 2 s repeat early-out used to return before walking anything,
// so NO hull's stamp moved on a sustained fight. This row drives the real runtime factory through
// npcService.noteNpcIncomingAggression (the engine hook), not the fallback helper alone.
const MASS = { 603: 997_000, 12015: 11_000_000 };

function liveFixture(t) {
  const scenes = new Map();
  const scene = { systemID: SYSTEM, entities: new Map(), sessions: new Map(),
    getEntityByID(id) { return this.entities.get(Number(id)) || null; },
    getShipEntityForSession(session) { return this.entities.get(session?._space?.shipID) || null; },
    getCurrentSimTimeMs: () => 0, ensurePublicGridComposition() {}, clearTargets() {} };
  scenes.set(SYSTEM, scene);
  const flight = { flightID: FLIGHT, materialized: true, currentSystemID: SYSTEM, homeFactionID: 10, entityIDs: [] };
  const clock = { now: T0 };
  const runtime = createCombatPilotsRuntime({
    policy, transition,
    escape: { active: () => false, order: () => true, cancel() {} },
    hostility: { isAggressionHostile: () => false },
    npc: () => npcService,
    scene: (systemID) => scenes.get(Number(systemID)) || null,
    listFlights: (systemID) => Number(systemID) === SYSTEM ? [flight] : [],
    flight: (id) => String(id) === FLIGHT ? flight : null,
    flightFactionID: (f) => f.homeFactionID,
    entitySystemID: (e) => e.systemID,
    itemType: (typeID) => (MASS[typeID] ? { mass: MASS[typeID] } : null),
    hullClass: () => null,
    fleetOf: () => 0,
    friendly: () => false,
    endHunt() {}, reportDistress() {}, fighterCall: () => null,
    clearThreats() {}, nudge() {},
    wallNow: () => clock.now,
    log() {}, info() {}, warn() {},
    schedule: () => () => {},
    onFlightArrived: () => () => {}, onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {},
  });
  const entities = new Map(WING.map((entityID, i) => [entityID,
    { itemID: entityID, systemID: SYSTEM, kind: "ship", typeID: 603, livingUniverseFlightID: FLIGHT,
      npcRole: "police", npcEngagementPosture: "bystander", npcPilotCharacterID: 7000 + i, warFactionID: 10,
      conditionState: { damage: 0, armorDamage: 0 } }]));
  for (const entityID of WING) {
    const entity = entities.get(entityID);
    scene.entities.set(entityID, entity);
    flight.entityIDs.push(entityID);
    registry.registerController({ entityID, systemID: SYSTEM, runtimeKind: "nativeAmbient",
      operatorKind: "livingUniverse", lastAggressedAtMs: 0 });
  }
  t.after(() => { for (const entityID of WING) registry.unregisterController(entityID); });
  const attacker = { itemID: 5_000_005, systemID: SYSTEM, kind: "ship", typeID: 12015,
    session: { characterID: 9001 }, conditionState: { damage: 0, armorDamage: 0 } };
  scene.entities.set(attacker.itemID, attacker);
  scene.sessions.set(9001, { characterID: 9001, _space: { shipID: attacker.itemID } });
  t.mock.method(space, "ensureScene", () => scene);
  return {
    runtime,
    hit(entityID, now) {
      clock.now = now;
      const result = npcService.noteNpcIncomingAggression(entities.get(entityID), attacker, now);
      assert.equal(result.success, true, `the hit on ${entityID} was noted`);
    },
    stamp: (entityID) => registry.getControllerByEntityID(entityID).lastAggressedAtMs,
  };
}

test("#83 live path: a sustained fight through the living runtime onHit refreshes the flight's stamps", (t) => {
  const f = liveFixture(t);
  t.mock.method(livingUniverseRuntime, "getDefaultLivingUniverseRuntime", () => ({
    combatPilots: f.runtime,
    protection: { reportHit() {} },
  }));
  f.hit(WING[0], T0);
  assert.deepEqual(WING.map(f.stamp), [T0, T0, T0],
    "the first hit wakes - and stamps - the whole flight through onHit");

  // Sustained fire: one note a second on the same hull takes onHit's 2 s repeat early-out (a gap of
  // WAKE_WINDOW_MS or more would be a fresh wake and re-walk the flight, which would hide the bug).
  for (let s = 1; s <= 59; s++) f.hit(WING[0], T0 + s * 1_000);
  assert.deepEqual([f.stamp(WING[1]), f.stamp(WING[2])], [T0, T0],
    "inside the cadence the wingmates keep their first-promotion stamp (the O(1) early-out)");
  assert.equal(f.stamp(WING[0]), T0 + 59_000, "the hit hull's own stamp follows every shot");

  // Past the cadence the repeat branch walks the flight again: the wingmates stay inside the window.
  f.hit(WING[0], T0 + 60_000);
  assert.deepEqual(WING.map(f.stamp), [T0 + 60_000, T0 + 60_000, T0 + 60_000],
    "the wingmates' stamps are refreshed while the fight continues");

  // The walk was noted: the next shots are the O(1) early-out again until the next minute.
  f.hit(WING[0], T0 + 61_000);
  assert.deepEqual([f.stamp(WING[1]), f.stamp(WING[2])], [T0 + 60_000, T0 + 60_000],
    "right after a walk the wingmates are not re-walked");
});
