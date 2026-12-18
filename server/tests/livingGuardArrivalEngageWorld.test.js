"use strict";
// World proof for the 29 Oct 11:22 report (bundle 15, Utopia/Litom gate): the owner attacked an Archangels hauler;
// Salvation Angels wings were called, reached the gate, and stood still. Cause: the wing spawns at its ingress gate and
// warps across the system, and the combat leash (150 km) measures from the controller's spawn point, so a hull with a
// valid attack order was "beyond leash", dropped its target and walked home. Real scene, real materialised wing
// (police role and the coverage combat wing, role "combat" = the Merlins), real NPC controllers.
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function setup(t, { role = "combat", profileName = "jita_police_standard_caracal_v1", preyName = "Confessor", wingSize = 2 } = {}) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const world = require("./helpers/livingWorld");
  const data = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const space = require("../src/space/runtime");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const hostility = require("../src/services/character/factionHostilityRuntime");
  const NOW = 1_800_000_000_000, UTOPIA = 30001045, LITOM = 30001048, HOME = 30001047;
  const POLICE = 1000133, ARCHANGELS = 1000124, ANGELS = 500011, BERTH = 60012781, OWNER = 92000992;
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const gateBetween = (a, b) => data.getStargatesForSystem(a).find(g => g.destinationSolarSystemID === b);
  const edges = ids => ids.slice(1).map((id, i) => ({ sourceSystemID: ids[i], destinationSystemID: id,
    sourceGateID: gateBetween(ids[i], id).itemID, destinationGateID: gateBetween(id, ids[i]).itemID }));
  const gate = gateBetween(UTOPIA, LITOM);
  const archangelsStation = data.getStations().find(s => Number(s.corporationID || s.ownerID) === ARCHANGELS);
  const trade = { routeID: "archangels-utopia-litom", kind: "network", systemIDs: [UTOPIA, LITOM],
    endpointStationIDs: [data.getStationsForSystem(UTOPIA)[0]?.itemID || BERTH, data.getStationsForSystem(LITOM)[0]?.itemID || BERTH],
    edges: edges([UTOPIA, LITOM]) };
  const patrolSystems = [HOME, UTOPIA, HOME];
  const patrol = { routeID: "lowsec_patrol_60012781_test", kind: "network", systemIDs: patrolSystems,
    endpointStationIDs: [BERTH, BERTH], territorialPatrol: true, edges: edges(patrolSystems) };
  function actor(id, name, corporationID, extra = {}) {
    const profileID = catalog.getLivingProfileID(name), profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    return world.actor(id, { ...governance, actorID: id, flightID: id === "hauler" ? "client" : "guard",
      profileID, shipTypeID: profile.shipTypeID, corporationID, factionID: ANGELS,
      homeStationID: corporationID === ARCHANGELS ? archangelsStation.stationID || archangelsStation.itemID : BERTH,
      currentSystemID: UTOPIA, skillTier: "specialist", ...extra });
  }
  const clientActor = actor("hauler", "jita_hauler_standard_tayra_v1", ARCHANGELS);
  const guards = Array.from({ length: wingSize }, (_, i) => `g-${i}`).map(id => actor(id, profileName, POLICE, { role, currentSystemID: HOME }));
  const client = world.flight("client", [clientActor], { family: "hauler", routeID: trade.routeID,
    homeCorporationID: ARCHANGELS, operationalBaseStationID: clientActor.homeStationID,
    homeSystemID: archangelsStation.solarSystemID, currentSystemID: LITOM, currentNodeIndex: 1, direction: 1,
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: NOW + 600_000 });
  const guard = world.flight("guard", guards, { family: "police", routeID: patrol.routeID,
    homeCorporationID: POLICE, operationalBaseStationID: BERTH, homeSystemID: HOME, homeFactionID: ANGELS,
    currentSystemID: HOME, currentNodeIndex: 0, direction: 1, phase: "virtual_transit",
    nextTransitionAtMs: NOW + 20_000, entityIDs: [] });
  const { state } = world.installUniverse({ nowMs: NOW, actors: [clientActor, ...guards], flights: [client, guard],
    corporateTerritories: { rules: { empireTerritoryRevision: 1 },
      corporations: [POLICE, ARCHANGELS].map(corporationID => ({ corporationID,
        bases: [{ stationID: corporationID === ARCHANGELS ? clientActor.homeStationID : BERTH,
          systemID: corporationID === ARCHANGELS ? archangelsStation.solarSystemID : HOME,
          operatingSystemIDs: [...new Set([...patrolSystems, UTOPIA, LITOM])] }] })) } });
  runtime._testing.setRouteDefinitionsForTest([trade, patrol]);
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, NOW).issued, wingSize + 1);
  const scene = space.ensureScene(UTOPIA);
  scene.broadcastAddBalls = () => {};
  const shipType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: OWNER, corporationID: 1000035 }, {
    itemID: 9988400012653, typeID: shipType.typeID, groupID: shipType.groupID, categoryID: 6,
    spaceState: { position: { ...gate.position, x: gate.position.x + 9000 }, mode: "STOP" }, radius: 50 }, UTOPIA);
  scene.dynamicEntities.set(prey.itemID, prey);
  prey.session = { characterID: OWNER };
  scene.sessions.set(999998, { characterID: OWNER });
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  t.after(() => {
    runtime.machines.cleanupPhysicalFlight(guard);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.clear(); hostility._reset();
  });
  return { runtime, space, scene, state, client, guard, guards, prey, gate, hostility, UTOPIA, LITOM, ANGELS, OWNER, NOW,
    clock: { get now() { return simNow; }, set now(v) { simNow = v; } } };
}

// The owner hit an Archangels hauler: the report and the faction timer are what that hit leaves behind.
function ownerHitsHauler(f) {
  f.hostility.markHostile(f.OWNER, f.ANGELS);
  f.runtime.protection.report(f.client, { id: `aggression:${f.client.flightID}:${f.UTOPIA}`, source: "witness",
    systemID: f.UTOPIA, anchorID: f.gate.itemID, strength: 3, attackerEntityIDs: [f.prey.itemID], replace: true,
    lifetimeMs: 15 * 60_000 }, f.NOW);
}

// Drive the called wing to the gate: protection tick, journey ticks, and (no warp physics in a test) the landing
// at the gate once it is materialised.
function flyToGate(f, steps = 900) {
  let now = f.NOW;
  for (let i = 0; i < steps; i++) {
    now += 1000; f.clock.now = now;
    f.scene.tick(now);
    f.runtime.protection.tick(now);
    if (f.guard.missionJourney) f.runtime.journeys.tick(f.space, f.guard, Math.max(now, f.guard.nextTransitionAtMs));
    if (f.guard.missionJourney?.status === "arrived") break;
  }
  return now;
}

for (const role of ["police", "combat"]) test(`the called ${role} wing arrives and is ordered at the attacker`, { skip }, async t => {
  const f = setup(t, { role });
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  const order = f.client.securityAssignment;
  assert.ok(order?.engage, "a wing is called");
  assert.deepEqual(order.flightIDs, ["guard"]);
  const arrivedAt = flyToGate(f);
  t.diagnostic(`arrived after ${(arrivedAt - f.NOW) / 1000} s of simulated time`);
  assert.equal(f.guard.missionJourney?.status, "arrived", `arrived (${f.guard.lastError} ${f.guard.phase})`);
  assert.equal(f.guard.materialized, true);
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const entityIDs = f.guard.entityIDs.slice();
  assert.ok(entityIDs.length > 0);
  let now = f.clock.now;
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    f.runtime.protection.tick(now);
    for (const id of entityIDs) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, entityIDs, now);
  }
  const states = entityIDs.map(id => { const c = npc.getControllerByEntityID(id), e = f.scene.getEntityByID(id);
    return { order: c?.manualOrder?.type, target: c?.currentTargetID, locks: [...(e?.lockedTargets?.keys() || [])].length,
      kind: c?.runtimeKind, posture: e?.npcEngagementPosture }; });
  assert.ok(states.every(s => s.order === "attack"), "every hull has the engage order");
  assert.ok(states.some(s => s.locks > 0), "and locks the attacker");
});

// Shot with no call and no faction timer: does the arrived wing lock the pilot who shot it?
async function shotWingLocks(t, opts) {
  const f = setup(t, opts);
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  f.hostility._reset();
  for (const id of ids) npc.getControllerByEntityID(id).manualOrder = null;
  f.client.securityAssignment = null;
  let now = f.clock.now;
  assert.equal(npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, now).success, true);
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  return ids.map(id => [...(f.scene.getEntityByID(id)?.lockedTargets?.keys() || [])].length);
}

for (const role of ["police", "combat"]) test(`an arrived ${role} wing shot by a non-criminal pilot retaliates`, { skip }, async t => {
  const locks = await shotWingLocks(t, { role });
  assert.ok(locks.some(n => n > 0), `retaliates: ${locks}`);
});

// Owner rule, 29 Oct 2026, for the coverage combat wings (Merlins): shot outside a help call, the wing fights fully
// if its combined strength matches the attacker's ship, else it escapes; arriving at a help call it always fights.
const MERLIN = { role: "combat", profileName: "jita_combat_standard_merlin_v1" };
test("a combat wing that matches the attacker's ship fights fully when shot", { skip }, async t => {
  const locks = await shotWingLocks(t, { ...MERLIN, preyName: "Merlin" });
  assert.ok(locks.some(n => n > 0), `fights: ${locks}`);
});
test("a combat wing weaker than the attacker's ship escapes when shot", { skip }, async t => {
  const locks = await shotWingLocks(t, { ...MERLIN, preyName: "Muninn" });
  assert.deepEqual(locks, [0, 0], "no lock: it flees");
});
test("four frigates that together match a cruiser fight it when shot", { skip }, async t => {
  const locks = await shotWingLocks(t, { ...MERLIN, preyName: "Muninn", wingSize: 4 });
  assert.ok(locks.some(n => n > 0), `fights: ${locks}`);
});
test("the same weak combat wing, arriving at a help call, always fights", { skip }, async t => {
  const f = setup(t, { ...MERLIN, preyName: "Muninn" });
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  assert.equal(f.guard.missionJourney?.status, "arrived");
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  let now = f.clock.now;
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now); f.runtime.protection.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  assert.ok(ids.some(id => f.scene.getEntityByID(id)?.lockedTargets?.size > 0), "locks the attacker despite being weaker");
});

// Task E (LU Logic, 29 Oct): a wing already promoted by a player's PRESENCE (syncHostilityPostures) was never woken by
// the first shot: the aggression note stamped lastAggressedAtMs before the sustained-fire early-out measured it, so the
// early-out always fired. No flight-wide wake, no [LivingRetaliation] line, no combat-wing match-or-escape decision.
async function presencePromotedThenShot(t, opts) {
  const f = setup(t, opts);
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  const npc = require("../src/space/npc/npcService");
  const transition = require("../src/space/npc/npcEngagementPolicy") && require("../src/space/npc/livingCombatTransition");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  f.hostility._reset();
  f.client.securityAssignment = null;
  for (const id of ids) {
    const c = npc.getControllerByEntityID(id);
    c.manualOrder = null; c.preferredTargetID = 0; c.currentTargetID = 0; c.lastAggressedAtMs = 0;
    // What the presence sync does: promote with no attacker.
    transition.promote({ controller: c, entity: f.scene.getEntityByID(id), setBehaviorOverrides: npc.setBehaviorOverrides,
      nowMs: f.clock.now });
    assert.equal(c.livingHostilityPromoted, true);
  }
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  // C1 weighs the attacker's CONDITION too: the prey item id is shared by every case in this file and the scene ticks
  // above can reload an earlier case's destroyed record onto it, so each case shoots with it undamaged.
  f.prey.conditionState = { ...(f.prey.conditionState || {}), damage: 0, armorDamage: 0, shieldCharge: 1 };
  const now = f.clock.now + 60_000; f.clock.now = now;
  assert.equal(npc.noteNpcIncomingAggression(f.scene.getEntityByID(ids[0]), f.prey, now).success, true);
  return { f, ids, lines, npc };
}

test("a presence-promoted wing shot for the first time wakes its flight-mates and logs the retaliation", { skip }, async t => {
  const { f, ids, lines, npc } = await presencePromotedThenShot(t, { role: "police" });
  assert.ok(lines.some(l => l.includes("[LivingRetaliation]")), "[LivingRetaliation] logged");
  assert.equal(npc.getControllerByEntityID(ids[1]).preferredTargetID, f.prey.itemID, "flight-mate is aimed at the attacker");
});

test("a presence-promoted combat wing shot for the first time decides: matched fights, weaker keeps the escape posture", { skip }, async t => {
  const POSTURE = require("../src/space/npc/npcEngagementPolicy").POSTURE;
  const matched = await presencePromotedThenShot(t, { ...MERLIN, preyName: "Merlin" });
  assert.equal(matched.f.scene.getEntityByID(matched.ids[1]).npcEngagementPosture, POSTURE.RESPONDER);
  const weak = await presencePromotedThenShot(t, { ...MERLIN, preyName: "Muninn" });
  assert.equal(weak.f.scene.getEntityByID(weak.ids[1]).npcEngagementPosture, POSTURE.BYSTANDER);
});
