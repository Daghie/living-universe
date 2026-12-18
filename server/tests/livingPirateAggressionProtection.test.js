"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
// Its scenes carry no world data (stock 261115.2 agent scenery reads dungeonAuthority).
require("./helpers/noAgentScenery").stubAgentScenery();
const test = require("node:test");
const assert = require("node:assert/strict");
const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
const npc = require("../src/space/npc/npcService");
const registry = require("../src/space/npc/npcRegistry");
const space = require("../src/space/runtime");
const sessions = require("../src/services/chat/sessionRegistry");
const hostility = require("../src/services/character/factionHostilityRuntime");
const items = require("../src/services/inventory/itemTypeRegistry");
const NOW = 1_800_000_000_000, SYSTEM = 30_001_269, FACTION = 500010, CORP = 1000141;

function fixture(t, role = "hauler", attackerKind = "ship") {
  let wallNow = NOW;
  t.mock.method(Date, "now", () => wallNow);
  const masses = t.mock.method(items, "resolveItemByTypeID", id => ({ mass: id === 100 ? 4_000_000 : 9_000_000 }));
  const state = stateStore.buildDefaultState();
  const flight = { flightID: "production-client", actorIDs: ["client"], family: role,
    routeID: "ordinary-route", homeCorporationID: CORP, currentSystemID: SYSTEM,
    phase: "physical_transit", materialized: true, entityIDs: [8101] };
  const actor = { actorID: "client", flightID: flight.flightID, role, corporationID: CORP,
    factionID: FACTION, liveEntityID: 8101, currentSystemID: SYSTEM, state: "materialized" };
  state.actors[actor.actorID] = actor; state.flights[flight.flightID] = flight;
  runtime._testing.setRuntimeStateForTest(state, NOW);
  const target = { itemID: 8101, kind: "ship", nativeNpc: true, systemID: SYSTEM,
    livingUniverseActorID: actor.actorID, livingUniverseFlightID: flight.flightID, warFactionID: FACTION };
  const session = { characterID: 92000101, socket: { destroyed: false } };
  sessions.register(session);
  const attacker = { itemID: 99001, kind: attackerKind, typeID: 100, systemID: SYSTEM,
    ownerID: session.characterID, ...(attackerKind === "drone" ? { controllerOwnerID: session.characterID } : { session }) };
  const entities = new Map([[target.itemID, target], [attacker.itemID, attacker]]);
  const scene = { systemID: SYSTEM, sessions: new Map([[1, session]]), getEntityByID: id => entities.get(id) };
  t.mock.method(space, "ensureScene", () => scene);
  const previousScene = space.scenes.get(SYSTEM); space.scenes.set(SYSTEM, scene);
  registry.registerController({ entityID: target.itemID, systemID: SYSTEM,
    runtimeKind: "nativeAmbient", behaviorOverrides: {}, nextThinkAtMs: NOW });
  t.after(() => {
    registry.unregisterController(target.itemID); sessions.unregister(session); hostility._reset();
    if (previousScene) space.scenes.set(SYSTEM, previousScene); else space.scenes.delete(SYSTEM);
    runtime._testing.setRuntimeStateForTest(stateStore.buildDefaultState(), NOW);
  });
  const hit = (entity = attacker, simNow = NOW - 60_000) => npc.noteNpcIncomingAggression(target, entity, simNow);
  return { state, flight, actor, target, attacker, entities, masses, hit, setWall: now => { wallNow = now; } };
}

test("aggression cannot construct a default universe when no default universe is running", t => {
  assert.equal(runtime.getDefaultLivingUniverseRuntime({ create: false }), null);
  const target = { itemID: 8100, kind: "ship", livingUniverseFlightID: "other-runtime", systemID: SYSTEM };
  const attacker = { itemID: 99000, kind: "ship", systemID: SYSTEM };
  registry.registerController({ entityID: target.itemID, systemID: SYSTEM,
    runtimeKind: "nativeAmbient", behaviorOverrides: {}, nextThinkAtMs: NOW });
  t.after(() => registry.unregisterController(target.itemID));
  assert.equal(npc.noteNpcIncomingAggression(target, attacker, NOW).success, true);
  assert.equal(runtime.getDefaultLivingUniverseRuntime({ create: false }), null,
    "a hit in a separate runtime must not initialize or reconfigure a default universe");
});

test("a different-faction NPC attacker also produces the real aggression report", t => {
  const f = fixture(t, "miner");
  const attacker = { itemID: 99002, kind: "ship", typeID: 100, warFactionID: 500011, systemID: SYSTEM };
  assert.equal(f.hit(attacker).success, true);
  assert.deepEqual(f.flight.securityReports?.[0]?.attackerEntityIDs, [attacker.itemID]);
});

for (const refusal of ["empire", "same faction", "same LU faction", "plain NPC", "combat pilot", "stale hull", "lost hull", "docked",
  "scripted encounter", "wrong victim faction", "other system"]) {
  test(`${refusal} does not acquire a pirate-client aggression report`, t => {
    const f = fixture(t);
    if (refusal === "empire") {
      f.flight.homeCorporationID = f.actor.corporationID = 1000035;
      f.actor.factionID = f.target.warFactionID = 500001;
    }
    if (refusal === "same faction") f.attacker.warFactionID = FACTION;
    if (refusal === "same LU faction") {
      f.attacker.livingUniverseActorID = "friendly";
      f.state.actors.friendly = { actorID: "friendly", factionID: FACTION, liveEntityID: f.attacker.itemID };
    }
    if (refusal === "plain NPC") delete f.target.livingUniverseFlightID;
    if (refusal === "combat pilot") f.actor.role = "pirate";
    if (refusal === "stale hull") f.actor.liveEntityID++;
    if (refusal === "lost hull") f.actor.lastRecordedLossEntityID = f.target.itemID;
    if (refusal === "docked") f.flight.phase = "docked";
    if (refusal === "scripted encounter") f.flight.encounterID = "existing-distress-owner";
    if (refusal === "wrong victim faction") f.actor.factionID = 500011;
    if (refusal === "other system") f.target.systemID++;
    assert.equal(f.hit().success, true);
    assert.equal(f.flight.securityReports, undefined);
  });
}

test("repeated hits do bounded work and new attackers update one measured report", t => {
  const f = fixture(t);
  const actors = f.state.actors, flights = f.state.flights;
  for (let i = 0; i < 5000; i++) {
    actors[`unrelated-${i}`] = { actorID: `unrelated-${i}` };
    flights[`unrelated-${i}`] = { flightID: `unrelated-${i}` };
  }
  const noScan = table => new Proxy(table, { ownKeys() { assert.fail("per-hit reporting must not scan the world"); } });
  f.state.actors = noScan(actors); f.state.flights = noScan(flights);
  assert.equal(f.hit().success, true);
  assert.equal(f.flight.securityReports?.length, 1);
  const first = f.flight.securityReports[0];
  for (let i = 0; i < 1000; i++) f.hit();
  assert.equal(f.flight.securityReports.length, 1, "sustained damage does not create a report storm");
  assert.strictEqual(f.flight.securityReports[0], first, "duplicate damage does not rewrite saved evidence");
  assert.equal(f.masses.mock.callCount(), 1, "duplicate damage does not repeat hull measurements");
  const second = { ...f.attacker, itemID: 99002, typeID: 101 };
  f.entities.set(second.itemID, second); f.hit(second);
  const updated = f.flight.securityReports[0];
  assert.equal(f.flight.securityReports.length, 1);
  assert.deepEqual(updated.attackerEntityIDs, [99001, 99002]);
  assert.equal(updated.strength, 5, "the second measured attacker contributes to the same call");
  assert.equal(updated.expiresAtMs, first.expiresAtMs, "new attackers do not extend the original call indefinitely");
  f.setWall(first.expiresAtMs - 1);
  f.hit({ ...f.attacker, itemID: 99003 });
  assert.equal(f.flight.securityReports[0].expiresAtMs, first.expiresAtMs,
    "an attacker observed in the last millisecond cannot extend expiry through the report minimum lifetime");
});

test("an attack report bounds retained attackers and renews only after expiry", t => {
  const f = fixture(t);
  for (let i = 0; i < 80; i++) f.hit({ ...f.attacker, itemID: 99001 + i });
  assert.equal(f.flight.securityReports?.length, 1);
  assert.equal(f.flight.securityReports[0].attackerEntityIDs.length, 64);
  assert.equal(f.masses.mock.callCount(), 64);
  const expires = f.flight.securityReports[0].expiresAtMs;
  f.setWall(expires + 1); f.hit();
  assert.equal(f.flight.securityReports.length, 1);
  assert.equal(f.flight.securityReports[0].observedAtMs, expires + 1);
  assert.deepEqual(f.flight.securityReports[0].attackerEntityIDs, [f.attacker.itemID]);
});

test("unknown attacker hulls retain unknown strength", t => {
  const f = fixture(t);
  f.masses.mock.mockImplementation(() => null);
  f.hit();
  assert.equal(f.flight.securityReports?.length, 1);
  assert.equal(f.flight.securityReports[0].strength, null);
});

for (const role of ["miner", "hauler"]) for (const kind of ["ship", "drone"]) {
  test(`real player ${kind} aggression reports a Production ${role} before any loss`, t => {
    const f = fixture(t, role, kind);
    assert.equal(f.hit().success, true);
    assert.equal(f.state.metrics.shipLosses, 0);
    assert.equal(f.actor.lastRecordedLossEntityID, undefined);
    const report = f.flight.securityReports?.[0];
    assert.ok(report, "actual incoming aggression must create a usable protection report before death");
    assert.equal(report.source, "witness");
    assert.equal(report.factionID, FACTION); assert.equal(report.corporationID, CORP);
    assert.equal(report.systemID, SYSTEM); assert.equal(report.routeID, f.flight.routeID);
    assert.deepEqual(report.attackerEntityIDs, [f.attacker.itemID]);
    assert.equal(report.strength, 2, "threat is measured from the observed hull mass");
    assert.equal(report.observedAtMs, NOW, "reports use wall time, independently of scene time dilation");
    assert.equal(report.expiresAtMs - NOW, 15 * 60_000);
  });
}
