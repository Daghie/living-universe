"use strict";
// b20 start check on a real grid (SPEC-start-check-real-attackers-20261103, FROZEN): the GH2 gatecamp. A pirate camp of 4 real
// kestrels at a real lowsec gate, a passive same-faction convoy escort (a real Raven) parked with it, real NPC controllers and the
// real admission. A passive Apocalypse lands: the camp must not count the escort and must hold (live 03 Nov 17:48 it allowed:
// own=15.5 = camp ~4.0 + escort ~11.5 vs 9.9, and the 4 frigates attacked alone).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

if (!skip) {
  const fs = require("node:fs"), path = require("node:path");
  fs.cpSync(path.join(require("./helpers/referenceData").LIVE_DATA_DIR, "factions"),
    path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "factions"), { recursive: true });
}

const SYSTEM_ID = 30002813;   // lowsec: every non-friendly player on the grid is hostile to the camp
const CORP = 1000127;         // the camp's pirate corporation
const PREY_ID = 92000981, PREY_ITEM = 9988400012680;

function spawnGroupOfSize(npcData, size) {
  const group = npcData.listNpcSpawnGroups().find(g => Array.isArray(g.entries) && !/concord/i.test(g.spawnGroupID) &&
    g.entries.every(e => npcData.getNpcProfile(e.profileID)) &&
    g.entries.reduce((n, e) => n + Math.max(1, Number(e.count) || 1), 0) === size);
  assert.ok(group, `a spawn group of ${size} exists`);
  return group.spawnGroupID;
}

// wings: [{ id, doctrine, hulls, kind: "camp" | "escort" | "predator" }]. "camp" is the roaming camp (pirate, predator posture,
// roamingGroupID); "predator" a second pirate wing on the predator posture; "escort" a passive convoy escort of the same
// faction (npcRole escort, responder posture, no pirate flag).
function stage(t, { preyName = "Apocalypse", wings }) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const native = require("../src/space/npc/nativeNpcService");
  const behavior = require("../src/space/npc/npcBehaviorLoop");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const helpers = require("./helpers/livingWorld");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const affiliations = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  const fightRoles = require("../src/_secondary/livingCombatPilots/fightRoles").fightRoles;
  fightRoles.reset();
  runtime.combatPilots.dropGrid(SYSTEM_ID);
  t.after(() => { fightRoles.reset(); runtime.combatPilots.dropGrid(SYSTEM_ID); });
  const now = Date.now();
  const scene = space.ensureScene(SYSTEM_ID);
  let simNow = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  const gate = worldData.getStargatesForSystem(SYSTEM_ID)[0];
  const anchor = worldData.getStaticSceneForSystem(SYSTEM_ID).find(a => Number(a.itemID) === Number(gate.itemID)) || gate;
  const plan = runtime.createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const homeStationID = Object.values(plan.actors).find(a => a.corporationID === CORP).homeStationID;
  const factionID = affiliations.getCorporationAffiliation(CORP).factionID;
  const actors = [], flights = [], specs = [];
  for (const wing of wings) {
    const profileID = catalog.getLivingProfileID(wing.doctrine);
    const profile = npcData.getNpcProfile(profileID);
    const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
    const rows = Array.from({ length: wing.hulls }, (_x, i) => helpers.actor(`${wing.id}-${i}`, { ...governance, profileID,
      shipTypeID: profile.shipTypeID, corporationID: CORP, homeStationID, currentSystemID: SYSTEM_ID, flightID: wing.id }));
    const camp = wing.kind === "camp";
    const flight = helpers.flight(wing.id, rows, { family: wing.kind === "escort" ? "hauler" : "pirate", homeCorporationID: CORP,
      homeStationID, homeFactionID: factionID, routeID: "startcheck-test", spawnGroupID: spawnGroupOfSize(npcData, wing.hulls),
      currentSystemID: SYSTEM_ID, currentNodeIndex: 0, direction: 1, phase: camp ? "roaming_camping" : "roaming",
      ...(camp ? { roamingGroupID: "roaming_startcheck", roamingPhase: "camping", roamingGateID: gate.itemID } : {}),
      entityIDs: [], materialized: true });
    actors.push(...rows); flights.push(flight); specs.push({ wing, profileID, rows, flight });
  }
  helpers.installUniverse({ runtime, actors, flights, nowMs: now, corporateTerritories: plan.corporateTerritories });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "startcheck-test", kind: "network", systemIDs: [SYSTEM_ID],
    endpointStationIDs: [homeStationID, homeStationID] }]);
  const preyType = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID)).find(x => x.name === preyName && x.published);
  const prey = space._testing.buildShipEntityForTesting({ characterID: PREY_ID, corporationID: 1000035 }, {
    itemID: PREY_ITEM, typeID: preyType.typeID, groupID: preyType.groupID, categoryID: 6,
    spaceState: { position: { x: anchor.position.x + 6_000, y: anchor.position.y, z: anchor.position.z }, mode: "STOP" }, radius: 30,
  }, SYSTEM_ID);
  prey.session = { characterID: PREY_ID, _space: { shipID: prey.itemID } };
  scene.dynamicEntities.set(prey.itemID, prey);
  const spawned = [], byWing = {};
  t.after(() => {
    for (const e of spawned) native.destroyNativeNpcController(e.itemID);
    scene.dynamicEntities.delete(prey.itemID); scene.sessions.delete(999981);
  });
  for (const { wing, profileID, rows, flight } of specs) {
    byWing[wing.id] = [];
    rows.forEach(actor => {
      const result = native.spawnNativeNpcEntityInSystem(SYSTEM_ID, { profileQuery: profileID, entityType: "npc", transient: true,
        runtimeKind: "nativeAmbient", anchorEntity: anchor, operatorKind: "livingUniverse", broadcast: false,
        skipInitialBehaviorTick: true, distanceFromSurfaceMeters: 8000, corporationIDOverride: CORP });
      assert.equal(result.success, true, result.errorMsg);
      const e = result.data.entity;
      e.livingUniverseFlightID = wing.id;
      if (wing.kind === "escort") {
        e.livingUniversePirate = false; e.npcRole = "escort"; e.npcEngagementPosture = "responder";
      } else {
        e.livingUniversePirate = true; e.npcEngagementPosture = "predator";
      }
      actor.liveEntityID = e.itemID; flight.entityIDs.push(e.itemID); spawned.push(e); byWing[wing.id].push(e);
    });
  }
  return { runtime, scene, prey, spawned, byWing, factionID, anchor, behavior,
    inSessions: () => scene.sessions.set(999981, prey.session),
    land: () => require("../src/space/liveEvents/livingPilotEvents").emit("playerLandedOnGrid", prey, SYSTEM_ID, simNow),
    // What the runtime's hostility sync does for pirates with a player in a hunting-ground room (they wake for his presence).
    wakePirates: () => {
      const npc = require("../src/space/npc/npcService"), transition = require("../src/space/npc/livingCombatTransition");
      for (const e of spawned.filter(x => x.livingUniversePirate)) transition.promote({ controller: npc.getControllerByEntityID(e.itemID),
        entity: e, arm: false, setBehaviorOverrides: npc.setBehaviorOverrides });
    },
    tick(seconds) {
      const npc = require("../src/space/npc/npcService");
      const ids = spawned.map(e => e.itemID);
      for (let i = 0; i < seconds; i += 1) {
        simNow += 1000; scene.tick(simNow);
        for (const id of ids) { const c = npc.getControllerByEntityID(id); if (c) c.nextThinkAtMs = 0; }
        behavior.tickControllersByEntityID(scene, ids, simNow);
      }
    }, get simNow() { return simNow; } };
}

// Every module cycle by hull (point / web / weapon / other), from the first tick.
function record(t, s) {
  const equipment = require("../src/space/npc/npcEquipment");
  const port = require("../src/space/npc/npcScenePort").getNpcCombatPort(s.scene);
  const events = [], ours = new Set(s.spawned.map(e => e.itemID));   // (hulls of an earlier case may still cycle on the scene)
  const activate = port.activateGenericModule.bind(port);
  t.mock.method(port, "activateGenericModule", (entity, moduleItem, effectName, options) => {
    const def = equipment.resolveNpcHostileModuleDefinition(moduleItem);
    const family = def ? def.family : "";
    const isGun = equipment.getNpcWeaponModules(entity).some(m => m.itemID === moduleItem.itemID);
    if (ours.has(entity.itemID)) events.push({ id: entity.itemID, kind: /warp(Scrambler|Disruptor)/.test(family) ? "point"
      : family === "stasisWebifier" ? "web" : isGun ? "weapon" : "other" });
    return activate(entity, moduleItem, effectName, options);
  });
  return events;
}
function pilotLog(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  require("../src/_secondary/livingPilotLog/livingPilotLog").resetForTests();
  return lines;
}
const assessLines = (lines, to) => lines.filter(l => /\[LivingPilot\]/.test(l) && l.includes(`state=idle->${to}`) && /reason=assess/.test(l));
const locking = s => s.spawned.filter(e => e.lockedTargets && e.lockedTargets.size > 0);
const keepAlive = s => Object.assign(s.prey, { shieldCapacity: 1e9, armorHP: 1e9, structureHP: 1e9 });

const CAMP = { id: "camp", doctrine: "jita_pirate_standard_kestrel_v4", hulls: 4, kind: "camp" };
const ESCORT = { id: "escort", doctrine: "jita_pirate_command_raven_v4", hulls: 1, kind: "escort" };

test("R1 (world): camp of 4 kestrels + a passive same-faction escort Raven vs a passive Apocalypse -> hold, 0 locks, 0 hostile/weapon effects for 60 s", { skip }, t => {
  const s = stage(t, { wings: [CAMP, ESCORT] });
  const lines = pilotLog(t), events = record(t, s);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.land();
  const hold = assessLines(lines, "hold");
  assert.equal(hold.length, 1, `one hold line: ${lines.filter(l => /LivingPilot|CombatPilots/.test(l)).join(" | ")}`);
  assert.match(hold[0], /flight=camp\b/);
  const own = Number(/\bown=([\d.]+)/.exec(hold[0])[1]);
  assert.ok(own < 5, `only the 4 kestrels are counted (own=${own}), not the Raven escort`);
  assert.equal(assessLines(lines, "allow").length, 0, "no allow line");
  assert.equal(s.runtime.pirateGangs.gangs.size(), 0, "no camp roles");
  s.inSessions(); s.wakePirates(); s.tick(60);
  assert.equal(locking(s).length, 0, "no hull locks the Apocalypse in 60 s");
  assert.deepEqual(events.filter(e => e.kind !== "other"), [], "no point, web or weapon cycle in 60 s");
});

test("C1 (world): the same camp + escort vs a Rifter -> allow, roles and tackle", { skip }, t => {
  const s = stage(t, { preyName: "Rifter", wings: [CAMP, ESCORT] });
  keepAlive(s);
  const lines = pilotLog(t), events = record(t, s);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.runtime.pirateGangs.layoutCamp(s.scene, s.runtime.pilots.listFlightsInSystem(SYSTEM_ID).find(f => f.flightID === "camp"), s.anchor);
  s.land();
  assert.equal(assessLines(lines, "allow").length, 1, lines.filter(l => /LivingPilot/.test(l)).join(" | "));
  const roles = s.byWing.camp.map(e => require("../src/space/npc/npcFightFlying").roleOf(e));
  assert.deepEqual(roles.slice().sort(), ["damage", "damage", "reserve", "tackler"]);
  s.inSessions(); s.wakePirates(); s.tick(40);
  assert.ok(events.some(e => e.kind === "point" && e.id === s.byWing.camp[roles.indexOf("tackler")].itemID), "the named tackler points");
});

test("C2 (world): a predator camp strong enough on its own (4 kestrels + a pirate Raven wing on the predator posture) vs the Apocalypse -> allow", { skip }, t => {
  const s = stage(t, { wings: [CAMP, { ...ESCORT, id: "raven", kind: "predator" }] });
  const lines = pilotLog(t);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.land();
  const allow = assessLines(lines, "allow");
  assert.equal(allow.length, 1, lines.filter(l => /LivingPilot/.test(l)).join(" | "));
  assert.equal(s.runtime.pirateGangs.gangs.size(), 1, "the camp engages");
});

test("C3 (world, 29 Oct rule kept): after the R1 hold the pilot fires on the escort -> fight verdict, the escort and the camp fight", { skip }, t => {
  const s = stage(t, { wings: [CAMP, ESCORT] });
  const lines = pilotLog(t);
  s.runtime.pirateGangs.attach();
  t.after(() => s.runtime.pirateGangs.shutdown());
  s.land();
  assert.equal(assessLines(lines, "hold").length, 1, "R1 first: hold");
  s.inSessions();
  const escort = s.byWing.escort[0];
  s.runtime.combatPilots.onHit(escort, s.prey.itemID, s.simNow, PREY_ID);
  assert.equal(s.runtime.combatPilots.brain.verdictOf(SYSTEM_ID, s.factionID), "fight", "camp + escort (~14) vs ~9.9");
  const fight = lines.filter(l => /\[LivingPilot\]/.test(l) && /->fight/.test(l));
  assert.ok(fight.some(l => /flight=escort\b/.test(l)), "the escort fights");
  assert.ok(fight.some(l => /flight=camp\b/.test(l)), "the camp fights with it (all friends count)");
});

test("E1 (world): an escort-only grid (no predator) + a passive Apocalypse -> 0 locks for 60 s, no allow line", { skip }, t => {
  const s = stage(t, { wings: [ESCORT] });
  const lines = pilotLog(t), events = record(t, s);
  assert.equal(s.runtime.combatPilots.startAllowed(s.byWing.escort[0], undefined, { arriving: s.prey }), false);
  s.inSessions(); s.tick(60);
  assert.equal(locking(s).length, 0);
  assert.deepEqual(events.filter(e => e.kind !== "other"), []);
  assert.ok(!lines.some(l => /\[LivingPilot\]/.test(l) && /->allow/.test(l)), "no allow line");
});
