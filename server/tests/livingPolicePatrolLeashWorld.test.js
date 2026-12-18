"use strict";
// Base fixture from livingGuardArrivalEngageWorld. Original header: World proof for the 29 Oct 11:22 report (bundle 15, Utopia/Litom gate): the owner attacked an Archangels hauler;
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
  // Test isolation (b20 fight-wing-range, Test Orch OK): every row here flies flight "guard" at the same NOW, so the C4 roles and
  // the pilot log's 6-lines-a-minute budget of one row must not carry into the next (as livingWingCohesionWorld / fightFlyingWorld).
  require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles.reset();
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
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


// C5 / P6: a patrol that warped across the system still fights. The combat leash (150 km) measures from the controller's home,
// which was the spawn point; every warp now re-homes it where it lands (no fight-start anchor).
async function warpedThenShot(t, { warp }) {
  const f = setup(t, { role: "police" });
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  const npc = require("../src/space/npc/npcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const ids = f.guard.entityIDs.slice();
  f.hostility._reset();
  f.client.securityAssignment = null;
  for (const id of ids) npc.getControllerByEntityID(id).manualOrder = null;
  let now = f.clock.now;
  if (warp) {
    // The tour's warp: a real align + warp across the system (> 150 km from where the wing spawned).
    const away = { itemID: 0, position: { x: f.gate.position.x + 3_000_000, y: f.gate.position.y, z: f.gate.position.z + 1_000_000 }, radius: 0 };
    assert.equal(f.runtime.pilots.warpFlightTo(f.space, f.guard, away, 0, now).success, true);
    for (let i = 0; i < 400 && !(f.guard.phase === "gate_dwell"); i++) {
      now += 1000; f.clock.now = now; f.scene.tick(now);
      f.runtime.machines.tickPhysical(f.space, f.runtime._testing.getRouteForTest(f.guard.routeID), f.guard, now);
    }
    assert.equal(f.guard.phase, "gate_dwell", `warp landed (${f.guard.phase})`);
  }
  const lead = f.scene.getEntityByID(ids[0]);
  const home = npc.getControllerByEntityID(ids[0]).homePosition;
  const distFromHome = Math.hypot(lead.position.x - home.x, lead.position.y - home.y, lead.position.z - home.z);
  f.prey.position = { x: lead.position.x + 9000, y: lead.position.y, z: lead.position.z };
  f.prey.conditionState = { ...(f.prey.conditionState || {}), damage: 0, armorDamage: 0, shieldCharge: 1 };
  assert.equal(npc.noteNpcIncomingAggression(lead, f.prey, now).success, true);
  for (let i = 0; i < 40; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
    behavior.tickControllersByEntityID(f.scene, ids, now);
  }
  return { distFromHome, locks: ids.map(id => [...(f.scene.getEntityByID(id)?.lockedTargets?.keys() || [])].length) };
}

test("a patrol that never warped fights from its spawn leash (control)", { skip }, async t => {
  const r = await warpedThenShot(t, { warp: false });
  assert.ok(r.locks.some(n => n > 0), `fights: ${r.locks}`);
});

test("a patrol that warped across the system fights the attacker who shoots it (leash re-homed at the landing)", { skip }, async t => {
  const r = await warpedThenShot(t, { warp: true });
  assert.ok(r.distFromHome < 5_000, `home is where the warp landed (${Math.round(r.distFromHome)} m)`);
  assert.ok(r.locks.some(n => n > 0), `still fights after the warp: ${r.locks}`);
});

// Item 2 with combat-w3, real runtime: the patrol is an ordinary peacetime patrol (no call, no journey) that the observed lane put on
// the grid; the real W3 call manager's mark book names the attacker (the 15-min mark of an escape); the patrol warps on its tour and,
// on grid with him, engages: reason=marked. RED with the W3 marks path (deps.callMarks / callManager.markedShips) removed.
async function markedAttackerWorld(t, { marks }) {
  const f = setup(t, { role: "police" });
  ownerHitsHauler(f);
  f.runtime.protection.tick(f.NOW + 500);
  flyToGate(f);
  const g = f.guard;
  const route = f.runtime._testing.getRouteForTest(g.routeID);
  const ids = g.entityIDs.slice();
  const npc = require("../src/space/npc/npcService");
  f.hostility._reset();
  // The call that brought the wing is over and the victim's reports are spent: it is an ordinary peacetime patrol again.
  f.runtime.protection.release(f.client, f.clock.now, "test-peacetime");
  f.client.securityAssignment = null; f.client.securityReports = [];
  f.client.encounterID = "test-client-not-a-client";   // the hauler asks for no further cover (no new call takes the patrol)
  g.securityAssignment = null; g.missionJourney = null;
  g.currentNodeIndex = 1; g.direction = 1;   // back on its patrol route, at Utopia (route index 1)
  for (const id of ids) npc.getControllerByEntityID(id).manualOrder = null;
  let now = f.clock.now;
  // The tour warp (a real align + warp 3,000 km across the system), then the patrol holds there.
  const away = { itemID: 0, position: { x: f.gate.position.x + 3_000_000, y: f.gate.position.y, z: f.gate.position.z + 1_000_000 }, radius: 0 };
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, g, away, 0, now).success, true);
  for (let i = 0; i < 400 && g.phase !== "gate_dwell"; i++) {
    now += 1000; f.clock.now = now; f.scene.tick(now);
    f.runtime.machines.tickPhysical(f.space, route, g, now);
  }
  assert.equal(g.phase, "gate_dwell", "the tour warp landed");
  const lead = f.scene.getEntityByID(ids[0]);
  f.prey.position = { x: lead.position.x + 9000, y: lead.position.y, z: lead.position.z };
  f.prey.conditionState = { ...(f.prey.conditionState || {}), damage: 0, armorDamage: 0, shieldCharge: 1 };
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  // The mark book of the real call manager, as an escaped call leaves it: faction -> attacker's CURRENT ship -> expiry.
  const book = marks ? new Map([[f.ANGELS, new Map([[f.prey.itemID, now + 900_000]])]]) : new Map();
  t.mock.method(f.runtime.protection.callManager, "markedShips", () => book);
  g.nextTransitionAtMs = now + 120_000;
  now += 1000; f.clock.now = now; f.scene.tick(now);
  g.missionJourney = null;
  f.runtime.protection.tick(now);
  return { f, g, lines };
}

test("W3 mark -> a patrol that warped across the system meets the attacker on grid and engages (reason=marked)", { skip }, async t => {
  const { g, lines } = await markedAttackerWorld(t, { marks: true });
  assert.deepEqual(g.securityAssignment?.engage?.attackerEntityIDs?.length, 1, `engaged (${g.securityStatus})`);
  assert.equal(g.securityAssignment.engage.marked, true);
  assert.ok(lines.some(l => /\[LivingPilot\] flight=guard .*state=watch->engage reason=marked/.test(l)),
    lines.filter(l => /LivingPilot/.test(l)).join("\n"));
});

test("no W3 mark (the path removed): the same patrol on the same grid does not engage", { skip }, async t => {
  const { g } = await markedAttackerWorld(t, { marks: false });
  assert.equal(g.securityAssignment?.engage, undefined, "red without the marks path");
});
