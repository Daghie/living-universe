"use strict";

require("./helpers/testEnv")();

// Player corp fleet ops on grid: what the members may shoot (never a capsuleer or a
// non-pirate), kills credited at their bounty, losses, orders and the FC
// supervisor alliance code shares.
//
// Ported unchanged from the LU Corp test of the same name that #485
// (Dynamic Corp) deleted: #485 keeps this code, so the old assertions are
// run against it. Every old test is ported.
// Changed by #485's design: a held hull's travel to a point (move, keep at
// range, rejoin, align) is now posted as the engine's "align" order with a
// direction, not "goto" with a point (playerCorpCombatControl postTravel:
// a goto flies only from the NPC think's combat branch, so a held hull with
// no target was stopped every think). The three tests that read the posted
// goto point now check the align direction points at the same place.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const corpDir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createCombatSquads, foeGroupOf, teamGroupOf } = require(path.join(corpDir, "playerCorpCombatSquads"));
const { createCombatRelations } = require(path.join(__dirname, "..", "src", "space", "npc", "npcCombatRelations"));

const CORP = 98000001;
const SYSTEM = 30000142;
const NEXT = 30000144;
const PREVIOUS = 30000140;
const MERLIN = 603;
const BANTAM = 582;
const SITE_INSTANCE = 7001;

// A scene, an NPC service and an FC supervisor small enough to read: the
// supervisor records what it was asked and calls the first live enemy.
function harness(options = {}) {
  let nowMs = 5_000_000;
  let nextEntityID = 9_000_000_000;
  const scenes = new Map();
  const controllers = new Map();
  const destroyed = [];
  const spawnRequests = [];
  const supervised = [];
  const credited = [];
  const lost = [];
  const sceneOf = (systemID) => {
    if (!scenes.has(systemID)) {
      const scene = {
        systemID,
        sessions: new Map(),
        dynamicEntities: new Map(),
        getEntityByID: (id) => scene.dynamicEntities.get(Number(id)) || null,
        getCurrentSimTimeMs: () => nowMs,
        // EveJS 261028: a warp order waits in the scene's movement queue (entity -> where it goes).
        queuedWarps: new Map(),
        hasQueuedWarpOrder: (entity) => scene.queuedWarps.has(entity),
      };
      scenes.set(systemID, scene);
    }
    return scenes.get(systemID);
  };
  const addEntity = (systemID, fields, controller = {}) => {
    const itemID = (nextEntityID += 1);
    const entity = { itemID, kind: "ship", position: { x: 0, y: 0, z: 0 }, ...fields };
    sceneOf(systemID).dynamicEntities.set(itemID, entity);
    controllers.set(itemID, { entityID: itemID, ...controller });
    return entity;
  };
  const kill = (systemID, entityID) => {
    const scene = sceneOf(systemID);
    scene.dynamicEntities.delete(entityID);
    addEntity(systemID, { kind: "wreck", launcherID: entityID });
  };
  const watch = (systemID) => {
    const ship = addEntity(systemID, { position: { x: 1_000_000, y: 0, z: 0 } });
    sceneOf(systemID).sessions.set(1, { _space: { shipID: ship.itemID } });
    return ship;
  };
  const npc = {
    spawnNpcBatchInSystem(systemID, request) {
      spawnRequests.push(request);
      const entity = addEntity(systemID, { typeID: request.profileID === "hull_bantam" ? BANTAM : MERLIN, position: request.position },
        { operatorKind: request.operatorKind, operatorID: request.operatorID });
      return { success: true, data: { spawnedEntityIDs: [entity.itemID] } };
    },
    destroyNpcControllerByEntityID(entityID) {
      destroyed.push(entityID);
      for (const scene of scenes.values()) scene.dynamicEntities.delete(entityID);
    },
    getControllerByEntityID: (entityID) => controllers.get(Number(entityID)) || null,
    clearManualOrder: (entityID) => {
      const controller = controllers.get(Number(entityID));
      if (controller) controller.manualOrder = null;
      return { success: true };
    },
    setBehaviorOverrides: (entityID, overrides) => { controllers.get(entityID).behaviorOverrides = overrides; },
    wakeNpcController: (entityID) => { wakes.push(Number(entityID)); return { success: true }; },
    issueManualOrder: (entityID, order) => {
      posted.push({ entityID, order });
      controllers.get(Number(entityID)).manualOrder = { ...order };
      return { success: true };
    },
    setControllerAnchor: (entityID, anchorID) => { controllers.get(Number(entityID)).anchorID = anchorID; return { success: true }; },
    pauseNpcController: (entityID) => { controllers.get(Number(entityID)).controllerPaused = true; return { success: true }; },
    activateNpcController: (entityID) => { controllers.get(Number(entityID)).controllerPaused = false; return { success: true }; },
  };
  const posted = [];
  const warps = [];
  const wakes = [];
  const fc = {
    PHASE: { FORMING: "forming", ENGAGED: "engaged" },
    FC_TICK_MS: 1_500,
    FORMATION_RANGE_STEP_METERS: 500,
    buildFleetRecord: (fields) => ({ ...fields, phase: "forming", targetEntityID: 0, line: null }),
    ensureFleetLeader: (scene, fleet) => { fleet.fcEntityID = fleet.memberEntityIDs[0] || 0; },
    enterForming: (scene, fleet) => { fleet.phase = "forming"; fleet.targetEntityID = 0; },
    superviseFleet: (scene, fleet, enemy) => {
      supervised.push({ members: [...fleet.memberEntityIDs], enemies: [...enemy.memberEntityIDs], roles: fleet.roleOverrides || null });
      fleet.phase = "engaged";
      fleet.targetEntityID = enemy.memberEntityIDs.find((id) => scene.getEntityByID(id)) || 0;
      // What the real FC's brawlers would shoot: the called target, else the fleet's.
      supervised.at(-1).brawlerTarget = fleet.calledTargetID || fleet.targetEntityID;
    },
  };
  const threats = new Map();
  const relations = createCombatRelations();
  const siteActive = { value: true };
  const encountersCleared = { value: false };
  const squads = createCombatSquads({
    getScene: (systemID) => sceneOf(systemID),
    npc,
    fc,
    profileFor: (typeID) => (typeID === MERLIN ? { profileID: "hull_merlin" } : typeID === BANTAM ? { profileID: "hull_bantam" } : null),
    relations,
    threatMemory: { threats: (controller) => threats.get(controller && controller.entityID) || [] },
    deliverRecoveredDischarge: options.deliverRecoveredDischarge,
    isPirateNpc: (entity) => entity.pirate === true,
    sites: {
      materialize: (scene, instanceID) => (instanceID === SITE_INSTANCE ? { position: { x: 5_000_000, y: 0, z: 0 } } : null),
      isActive: () => siteActive.value,
      encountersCleared: () => encountersCleared.value,
      hackLeft: () => options.hackLeft || 0,
    },
    toHack: options.toHack,
    stargates: (systemID) => (systemID === NEXT
      ? [{ itemID: 50001, destinationSolarSystemID: SYSTEM, position: { x: -9_000_000, y: 0, z: 0 } }]
      : [{ itemID: 50002, destinationSolarSystemID: PREVIOUS, position: { x: 9_000_000, y: 0, z: 0 } },
        { itemID: 50003, destinationSolarSystemID: NEXT, position: { x: 7_000_000, y: 0, z: 0 } }]),
    hullSizeOf: (typeID) => ({ 603: "frigate", 621: "cruiser", 638: "battleship" })[typeID] || null,
    getCorporationRecord: () => ({ corporationName: "Test Corp", tickerName: "TST", allianceID: options.alliance || 0 }),
    celestials: () => [
      { itemID: 40001, position: { x: 5_500_000, y: 0, z: 0 }, radius: 3_000 },
      { itemID: 40002, position: { x: 900_000_000, y: 0, z: 0 }, radius: 6_000_000 },
    ],
    warp: (entityID, point) => {
      warps.push({ entityID, point });
      for (const scene of scenes.values()) {
        const entity = scene.getEntityByID(entityID);
        if (entity) scene.queuedWarps.set(entity, point);
      }
      return { success: true };
    },
    now: () => nowMs,
    setRepeating: () => ({}),
    clearRepeating: () => {},
    ops: options.noOps ? null : {
      creditLiveCombat: (corporationID, opID, live) => { credited.push({ corporationID, opID, live }); return { success: true }; },
      markLostLive: (corporationID, opID, characterID) => { lost.push({ opID, characterID }); return { success: true }; },
    },
  });
  // A warp in progress lands where it was going.
  const land = (entityID) => {
    for (const scene of scenes.values()) {
      const entity = scene.getEntityByID(entityID);
      if (entity && scene.queuedWarps.has(entity)) {
        entity.position = { ...scene.queuedWarps.get(entity) };
        scene.queuedWarps.delete(entity);
      }
    }
  };
  return { squads, spawnRequests, sceneOf, addEntity, kill, watch, controllers, destroyed, supervised, credited, lost, threats, relations,
    siteActive, encountersCleared, posted, warps, wakes, land, fc, advance: (ms) => { nowMs += ms; }, now: () => nowMs };
}

function attendee(characterID, typeID, squadID) {
  return { characterID, name: `Member ${characterID}`, shipTypeID: typeID, squadID, slot: squadID, fleetRole: squadID, state: "staged" };
}

function fleetOp(overrides = {}) {
  return {
    opID: `${CORP}-1`,
    corporationID: CORP,
    name: "Clear the site",
    type: "fleet",
    status: "running",
    staging: { solarSystemID: SYSTEM },
    target: { kind: "rat_site", siteID: "41", name: "Guristas Hideaway", instanceID: SITE_INSTANCE },
    roe: { mode: "npcs" },
    squads: { dps: { squadID: "dps", order: { kind: "engage" } }, logi: { squadID: "logi", order: null } },
    attendees: {
      2129000001: attendee(2129000001, MERLIN, "dps"),
      2129000002: attendee(2129000002, MERLIN, "dps"),
      2129000003: attendee(2129000003, BANTAM, "logi"),
    },
    ...overrides,
  };
}

test("nobody watching: a fleet op stays off grid", () => {
  const h = harness();
  h.squads.pollOne(fleetOp(), h.now());
  assert.equal(h.squads.isLive(fleetOp()), false);
  assert.equal(h.sceneOf(SYSTEM).dynamicEntities.size, 0);
});

test("watched, a fleet op lands its members off the site as one fleet hostile only to its foes", () => {
  const h = harness();
  h.watch(SYSTEM);
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  const live = h.squads.describe(op);
  assert.equal(live.live, true);
  assert.equal(live.anchor, "site");
  assert.equal(live.ships.length, 3);
  for (const ship of live.ships) {
    const entity = h.sceneOf(SYSTEM).getEntityByID(ship.entityID);
    assert.equal(entity.npcPilotCharacterID, ship.characterID, "the member flies its own hull");
    assert.equal(entity.livingUniverseActorID, undefined);
    // 20 km off the beacon, not on it.
    assert.ok(Math.abs(entity.position.x - 5_020_000) < 2_000);
  }
  assert.equal(h.relations.between({}, {}, { combatGroupID: teamGroupOf(op.opID) }, { combatGroupID: foeGroupOf(op.opID) }), "hostile");
  assert.equal(live.commanderID > 0, true, "the fleet elects a commander");
});

test("each combat hull is owned by its member and carries the corp, the alliance read at spawn and no NPC bounty", () => {
  const h = harness({ alliance: 99000002 });
  h.watch(SYSTEM);
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  assert.equal(h.spawnRequests.length, 3);
  const members = Object.keys(op.attendees).map(Number).sort();
  assert.deepEqual(h.spawnRequests.map((request) => request.ownerIDOverride).sort(), members);
  for (const request of h.spawnRequests) {
    assert.equal(request.corporationIDOverride, CORP);
    assert.equal(request.allianceIDOverride, 99000002);
    assert.equal(request.bountyOverride, 0);
    assert.equal(Object.hasOwn(request, "characterID"), false);
  }
  for (const entity of h.sceneOf(SYSTEM).dynamicEntities.values()) assert.equal(entity.characterID, undefined);
});

test("an already live fleet polls each issued discharge with its pilot and current scene hull", () => {
  const delivered = [];
  const h = harness({
    deliverRecoveredDischarge(op, pilot, ship, scene) {
      assert.equal(scene.getEntityByID(ship.itemID), ship);
      assert.equal(op.attendees[pilot.characterID], pilot);
      delivered.push([pilot.characterID, ship.itemID]);
    },
  });
  h.watch(SYSTEM);
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  const expected = h.squads.describe(op).ships.map(ship => [ship.characterID, ship.entityID]);
  delivered.length = 0;
  h.squads.pollOne(op, h.now());
  assert.deepEqual(delivered, expected);
});

test("the op fights site rats and pirates its rules allow, never a capsuleer or a non-pirate", () => {
  const h = harness();
  h.watch(SYSTEM);
  const near = { x: 5_010_000, y: 0, z: 0 };
  const siteRat = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: near, bounty: 30_000 });
  const pirate = h.addEntity(SYSTEM, { typeID: 638, pirate: true, position: near, bounty: 250_000 });
  const trader = h.addEntity(SYSTEM, { typeID: 621, livingUniverseFlightID: "f1", position: near });
  const farPirate = h.addEntity(SYSTEM, { typeID: 603, pirate: true, position: { x: 50_000_000, y: 0, z: 0 } });
  const hireling = h.addEntity(SYSTEM, { typeID: 603, pirate: true, position: near }, { operatorKind: "industrial_hireling" });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.describe(op).foes, 2);
  assert.equal(h.controllers.get(siteRat.itemID).combatGroupID, foeGroupOf(op.opID));
  assert.equal(h.controllers.get(pirate.itemID).combatGroupID, foeGroupOf(op.opID));
  for (const other of [trader, farPirate, hireling]) assert.equal(h.controllers.get(other.itemID).combatGroupID, undefined);

  // Below cruiser: the battleship and the cruiser rat are left alone.
  const timid = harness();
  timid.watch(SYSTEM);
  timid.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: near });
  timid.addEntity(SYSTEM, { typeID: 638, pirate: true, position: near });
  const frigate = timid.addEntity(SYSTEM, { typeID: 603, pirate: true, position: near });
  const below = fleetOp({ roe: { mode: "below", belowHullSize: "cruiser" } });
  timid.squads.pollOne(below, timid.now());
  timid.squads.pollOne(below, timid.now());
  assert.equal(timid.squads.describe(below).foes, 1);
  assert.equal(timid.controllers.get(frigate.itemID).combatGroupID, foeGroupOf(below.opID));
});

test("a foe whose controller is rebuilt stays the op's foe and hostile, and no other op can claim it", () => {
  const h = harness();
  h.watch(SYSTEM);
  const siteRat = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: { x: 5_010_000, y: 0, z: 0 } });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const team = { combatGroupID: teamGroupOf(op.opID) };
  assert.equal(siteRat.combatGroupID, foeGroupOf(op.opID), "the entity carries the tag too");
  // A rebuilt controller for the same entity carries none of the old one's tags.
  h.controllers.set(siteRat.itemID, { entityID: siteRat.itemID });
  assert.equal(h.relations.between({}, siteRat, team, h.controllers.get(siteRat.itemID)), "hostile",
    "hostile at once, before any poll: the relation reads the entity's group");
  // Another op on the same grid sees it as this op's, not a free rat.
  const other = fleetOp({ opID: CORP + "-2" });
  h.squads.pollOne(other, h.now());
  h.squads.pollOne(other, h.now());
  assert.equal(h.squads.describe(other).foes, 0);
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.describe(op).foes, 1);
});

test("a rat that already carries another group is never the op's, and stand-down clears only the op's own tags", () => {
  const h = harness();
  h.watch(SYSTEM);
  const near = { x: 5_010_000, y: 0, z: 0 };
  const claimed = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: near, combatGroupID: "alliance-ai:other" });
  const free = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: near });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.describe(op).foes, 1);
  assert.equal(claimed.combatGroupID, "alliance-ai:other");
  assert.equal(free.combatGroupID, foeGroupOf(op.opID));
  h.squads.standDown(op);
  assert.equal(free.combatGroupID, null, "the op's tag is gone from the entity");
  assert.equal(h.controllers.get(free.itemID).combatGroupID, null, "and from the controller");
  assert.equal(claimed.combatGroupID, "alliance-ai:other", "another group is left alone");
});

test("a foe re-created under its itemID is tagged again, and one that leaves the grid alive loses the op's tag", () => {
  const h = harness();
  h.watch(SYSTEM);
  const near = { x: 5_010_000, y: 0, z: 0 };
  const siteRat = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: near });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  // A fresh entity object and controller under the same itemID carry no tag.
  const fresh = { ...siteRat, combatGroupID: undefined };
  h.sceneOf(SYSTEM).dynamicEntities.set(siteRat.itemID, fresh);
  h.controllers.set(siteRat.itemID, { entityID: siteRat.itemID });
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.equal(fresh.combatGroupID, foeGroupOf(op.opID), "the re-created entity is the op's foe again");
  // It leaves this system alive: the op drops it and its tag goes with it.
  h.sceneOf(SYSTEM).dynamicEntities.delete(siteRat.itemID);
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.describe(op).foes, 0);
  assert.equal(fresh.combatGroupID, null, "no op's tag follows it off the grid");
  assert.equal(h.controllers.get(siteRat.itemID).combatGroupID, null);
});

test("a real kill report keeps its bounty and quiet polls wait for the dungeon to close", () => {
  const h = harness();
  h.watch(SYSTEM);
  const rat = h.addEntity(SYSTEM, { typeID: 621, itemName: "Pithi Despoiler", dungeonSiteInstanceID: SITE_INSTANCE,
    position: { x: 5_010_000, y: 0, z: 0 }, bounty: 42_000 });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const [shooter] = h.squads.describe(op).ships;
  h.squads.tick();
  assert.deepEqual(h.supervised.at(-1).enemies, [rat.itemID]);
  h.threats.set(rat.itemID, [{ targetID: shooter.entityID, damageDone: 900 }, { targetID: 1234, damageDone: 100 }]);
  h.squads.tick();
  h.kill(SYSTEM, rat.itemID);
  h.squads.pollOne(op, h.now());
  const kill = h.credited.find((entry) => entry.live.kills.length > 0);
  assert.ok(kill, "the kill was credited");
  assert.deepEqual(kill.live.kills.map((entry) => [entry.name, entry.bounty, entry.killerCharacterID]),
    [["Pithi Despoiler", 42_000, shooter.characterID]]);
  assert.equal(kill.live.cleared, false);
  // A pending wave can leave the site empty across several polls.
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  assert.equal(h.credited.some(entry => entry.live.cleared), false);
  h.siteActive.value = false;
  h.squads.pollOne(op, h.now());
  assert.equal(h.credited.at(-1).live.cleared, true);
});

test("a site with hackable cans is handed off only after the dungeon records all waves clear", () => {
  const bookmarks = [];
  const h = harness({ hackLeft: 2, toHack: {
    bookmarkSite(site) { bookmarks.push(site); return { success: true }; },
  } });
  h.watch(SYSTEM);
  const rat = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE,
    position: { x: 5_010_000, y: 0, z: 0 }, bounty: 42_000 });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const [shooter] = h.squads.describe(op).ships;
  h.threats.set(rat.itemID, [{ targetID: shooter.entityID, damageDone: 900 }]);
  h.squads.tick();
  h.kill(SYSTEM, rat.itemID);
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  assert.equal(bookmarks.length, 0);
  assert.equal(h.credited.some(entry => entry.live.cleared), false);

  h.encountersCleared.value = true;
  h.squads.pollOne(op, h.now());
  assert.equal(bookmarks.length, 1);
  assert.equal(bookmarks[0].instanceID, SITE_INSTANCE);
  assert.equal(h.credited.at(-1).live.cleared, true);
  assert.equal(h.siteActive.value, true);
});

test("a wreck the members did not mostly make is nobody's kill", () => {
  const h = harness();
  h.watch(SYSTEM);
  const rat = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position: { x: 5_010_000, y: 0, z: 0 }, bounty: 42_000 });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const [shooter] = h.squads.describe(op).ships;
  h.threats.set(rat.itemID, [{ targetID: shooter.entityID, damageDone: 100 }, { targetID: 1234, damageDone: 900 }]);
  h.squads.tick();
  h.kill(SYSTEM, rat.itemID);
  h.squads.pollOne(op, h.now());
  assert.equal(h.credited.filter((entry) => entry.live.kills.length > 0).length, 0);
});

test("a member hull that leaves a wreck is lost; one that just vanishes comes back", () => {
  const h = harness();
  h.watch(SYSTEM);
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  const [first, second] = h.squads.describe(op).ships;
  h.kill(SYSTEM, first.entityID);
  h.sceneOf(SYSTEM).dynamicEntities.delete(second.entityID);
  h.squads.pollOne(op, h.now());
  assert.deepEqual(h.lost, [{ opID: op.opID, characterID: first.characterID }]);
  assert.equal(op.attendees[first.characterID].state, "lost");
  assert.equal(h.squads.describe(op).ships.length, 1);
  // The vanished one is restaged after the retry delay; the lost one never.
  h.advance(31_000);
  h.squads.pollOne(op, h.now());
  const back = h.squads.describe(op).ships.map((ship) => ship.characterID).sort();
  assert.deepEqual(back, [second.characterID, 2129000003].sort());
});

test("standby takes a squad out of the fleet, and the watcher leaving stands the op down", () => {
  const h = harness();
  h.watch(SYSTEM);
  h.addEntity(SYSTEM, { typeID: 603, pirate: true, position: { x: 5_010_000, y: 0, z: 0 } });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  h.squads.tick();
  assert.equal(h.supervised.at(-1).members.length, 3);
  const standing = { ...op, squads: { ...op.squads, logi: { squadID: "logi", order: { kind: "standby" } } } };
  const ordered = h.squads.orderSquad(standing, "logi", { kind: "standby" });
  assert.equal(ordered.success, true);
  h.squads.tick();
  assert.equal(h.supervised.at(-1).members.length, 2);
  const logi = h.squads.describe(op).ships.find((ship) => ship.squadID === "logi");
  assert.equal(h.controllers.get(logi.entityID).behaviorOverrides.autoActivateWeapons, false);

  h.sceneOf(SYSTEM).sessions.clear();
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.isLive(op), false);
  assert.equal(h.destroyed.length, 3);
  assert.equal(h.relations.between({}, {}, { combatGroupID: teamGroupOf(op.opID) }, { combatGroupID: foeGroupOf(op.opID) }), null);
  const pirates = [...h.sceneOf(SYSTEM).dynamicEntities.values()].filter((entity) => entity.pirate);
  assert.equal(h.controllers.get(pirates[0].itemID).combatGroupID, null, "the pirate's tag is cleared");
});

test("a roam lands at the gate it came in by for the dwell, says so, and leaves when it jumps", () => {
  const h = harness();
  h.watch(NEXT);
  const roam = {
    ...fleetOp({ type: "roam", target: null }),
    route: { systemIDs: [SYSTEM, NEXT], index: 1, phase: "dwell", dwellUntilMs: h.now() + 180_000 },
  };
  h.squads.pollOne(roam, h.now());
  const live = h.squads.describe(roam);
  assert.equal(live.systemID, NEXT);
  assert.equal(live.anchor, "gate");
  const entity = h.sceneOf(NEXT).getEntityByID(live.ships[0].entityID);
  assert.ok(Math.abs(entity.position.x - (-9_000_000 + 12_000)) < 2_000, "off the gate from the system it came from");
  assert.equal(h.credited.length, 1, "the stop is marked as fought on grid");
  h.squads.pollOne(roam, h.now());
  assert.equal(h.credited.length, 1, "announced once per stop");

  const jumping = { ...roam, route: { ...roam.route, phase: "jump", index: 1 } };
  h.squads.pollOne(jumping, h.now());
  assert.equal(h.squads.isLive(jumping), false);
});

test("an attack with no ships named calls the foe as the fleet's primary", () => {
  const h = harness();
  h.watch(SYSTEM);
  const rat = h.addEntity(SYSTEM, { typeID: 603, pirate: true, position: { x: 5_010_000, y: 0, z: 0 } });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.shipOrder(op, { order: "attack", targetID: rat.itemID }).success, true);
  assert.equal(h.squads.describe(op).primaryID, rat.itemID);
  h.squads.tick();
  h.squads.tick();
  assert.equal(h.squads.describe(op).targetEntityID, rat.itemID);
  assert.equal(h.squads.shipOrder(op, { order: "attack", targetID: 42 }).errorMsg, "PLAYER_CORP_OP_TARGET_INVALID");
  assert.equal(h.squads.shipOrder(op, { order: "orbit", targetID: rat.itemID }).errorMsg, "PLAYER_CORP_OP_SHIPS_REQUIRED");
});

// ---- Phase 10: the player's control of the hulls ----

// A watched fleet op with a pirate on the site, two polls and one tick in: the
// fleet is engaged against it.
// #485: travel is an engine "align" along a unit direction; true when the
// posted order heads from `from` to `to`.
function headsTowards(order, from, to) {
  if (!order || order.type !== "align" || !order.direction) return false;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dz = to.z - from.z;
  const length = Math.hypot(dx, dy, dz);
  const dot = (order.direction.x * dx + order.direction.y * dy + order.direction.z * dz) / length;
  return dot > 0.999;
}

function engagedOp(h, extraFoes = 0) {
  h.watch(SYSTEM);
  const near = { x: 5_010_000, y: 0, z: 0 };
  const rat = h.addEntity(SYSTEM, { typeID: 603, pirate: true, position: near, bounty: 10_000 });
  const others = [];
  for (let index = 0; index < extraFoes; index += 1) {
    others.push(h.addEntity(SYSTEM, { typeID: 603, pirate: true, position: { x: 5_010_000 + index * 100, y: 0, z: 0 } }));
  }
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  h.squads.tick();
  const ships = h.squads.describe(op).ships;
  const dps = ships.filter((ship) => ship.squadID === "dps");
  const logi = ships.find((ship) => ship.squadID === "logi");
  return { op, rat, others, dps, logi };
}

test("ordered hulls leave the fleet for the player's order, keep it each tick, and rejoin on resume", () => {
  const h = harness();
  const { op, rat, dps } = engagedOp(h);
  const before = h.supervised.at(-1).members.length;
  const result = h.squads.shipOrder(op, { order: "orbit", ships: [dps[0].entityID], targetID: rat.itemID, rangeMeters: 12_000 });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.entityIDs, [dps[0].entityID]);
  h.squads.tick();
  assert.equal(h.supervised.at(-1).members.length, before - 1, "the held hull is out of the fleet");
  assert.equal(h.supervised.at(-1).members.includes(dps[0].entityID), false);
  const controller = h.controllers.get(dps[0].entityID);
  assert.equal(controller.manualOrder.type, "orbit");
  assert.equal(controller.manualOrder.orbitDistanceMeters, 12_000);
  assert.equal(controller.behaviorOverrides.autoAggro, false);
  const shown = h.squads.describe(op).ships.find((ship) => ship.entityID === dps[0].entityID);
  assert.equal(shown.held, true);
  assert.deepEqual([shown.order.kind, shown.order.targetID, shown.order.rangeKm], ["orbit", rat.itemID, 12]);

  // Posted once: later ticks do not churn the order.
  const posts = h.posted.filter((entry) => entry.entityID === dps[0].entityID).length;
  for (let index = 0; index < 5; index += 1) h.squads.tick();
  assert.equal(h.posted.filter((entry) => entry.entityID === dps[0].entityID).length, posts);

  // Hulls only left an engaged fleet: it kept fighting rather than re-forming.
  assert.equal(h.squads.describe(op).phase, "engaged");

  let reformed = 0;
  const enterForming = h.fc.enterForming;
  h.fc.enterForming = (...args) => { reformed += 1; return enterForming(...args); };
  assert.equal(h.squads.shipOrder(op, { order: "resume", ships: [dps[0].entityID] }).success, true);
  h.squads.tick();
  assert.equal(h.squads.describe(op).ships.find((ship) => ship.entityID === dps[0].entityID).held, false);
  h.squads.tick();
  assert.equal(h.supervised.at(-1).members.includes(dps[0].entityID), true, "back in the fleet");
  assert.equal(reformed, 0, "the engaged fleet took it back without forming up again");
});

test("keep at range opens the gap when too close and closes it when too far; approach only closes", () => {
  const h = harness();
  const { op, rat, dps } = engagedOp(h);
  const hull = h.sceneOf(SYSTEM).getEntityByID(dps[0].entityID);
  hull.position = { x: rat.position.x + 3_000, y: 0, z: 0 };
  assert.equal(h.squads.shipOrder(op, { order: "keep_range", ships: [hull.itemID], targetID: rat.itemID, rangeMeters: 20_000 }).success, true);
  h.squads.tick();
  let order = h.controllers.get(hull.itemID).manualOrder;
  // #485: an align order, not goto (see the header).
  assert.equal(order.type, "align");
  assert.ok(headsTowards(order, hull.position, { x: rat.position.x + 20_000, y: 0, z: 0 }), "out to 20 km on its own side");
  hull.position = { x: rat.position.x + 20_200, y: 0, z: 0 };
  h.squads.tick();
  assert.equal(h.controllers.get(hull.itemID).manualOrder.type, "stop", "held at range");
  hull.position = { x: rat.position.x + 30_000, y: 0, z: 0 };
  h.squads.tick();
  order = h.controllers.get(hull.itemID).manualOrder;
  assert.equal(order.type, "align");
  assert.ok(headsTowards(order, hull.position, { x: rat.position.x + 20_000, y: 0, z: 0 }), "back in to 20 km");

  hull.position = { x: rat.position.x + 3_000, y: 0, z: 0 };
  assert.equal(h.squads.shipOrder(op, { order: "approach", ships: [hull.itemID], targetID: rat.itemID, rangeMeters: 20_000 }).success, true);
  h.squads.tick();
  assert.equal(h.controllers.get(hull.itemID).manualOrder.type, "stop", "already inside: approach does not back off");
});

test("a resumed hull far from its commander flies back before the fleet takes it, or after a minute", () => {
  const h = harness();
  const { op, rat, dps, logi } = engagedOp(h);
  const commanderID = h.squads.describe(op).commanderID;
  const far = [...dps, logi].find((ship) => ship.entityID !== commanderID);
  assert.equal(h.squads.shipOrder(op, { order: "attack", ships: [far.entityID], targetID: rat.itemID }).success, true);
  h.squads.tick();
  const entity = h.sceneOf(SYSTEM).getEntityByID(far.entityID);
  const lead = h.sceneOf(SYSTEM).getEntityByID(commanderID);
  entity.position = { x: lead.position.x + 40_000, y: 0, z: 0 };
  assert.equal(h.squads.shipOrder(op, { order: "resume", ships: [far.entityID] }).success, true);
  h.squads.tick();
  const shown = () => h.squads.describe(op).ships.find((ship) => ship.entityID === far.entityID);
  assert.equal(shown().held, true, "still the player's while it flies back");
  assert.equal(shown().order.kind, "rejoin");
  const order = h.controllers.get(far.entityID).manualOrder;
  // #485: an align order, not goto (see the header).
  assert.equal(order.type, "align");
  assert.ok(order.direction.x < 0, "toward the commander");
  assert.equal(h.controllers.get(far.entityID).behaviorOverrides.autoAggro, false, "it does not stop to chase");
  assert.equal(h.warps.length, 0, "40 km is flown, not warped");
  entity.position = { x: lead.position.x + 9_000, y: 0, z: 0 };
  h.squads.tick();
  assert.equal(shown().held, false);
  h.squads.tick();
  assert.equal(h.supervised.at(-1).members.includes(far.entityID), true);

  // One that cannot close the gap is handed back after a minute anyway.
  assert.equal(h.squads.shipOrder(op, { order: "hold", ships: [far.entityID] }).success, true);
  h.squads.tick();
  entity.position = { x: lead.position.x + 40_000, y: 0, z: 0 };
  assert.equal(h.squads.shipOrder(op, { order: "resume", ships: [far.entityID] }).success, true);
  h.squads.tick();
  assert.equal(shown().held, true);
  h.advance(61_000);
  h.squads.tick();
  assert.equal(shown().held, false);
});

test("the primary holds the fleet's guns until it dies, then the secondary takes its place", () => {
  const h = harness();
  const { op, rat, others } = engagedOp(h, 2);
  const [second, third] = others;
  assert.equal(h.squads.fleetOrder(op, { order: "primary", targetID: third.itemID }).success, true);
  assert.equal(h.squads.fleetOrder(op, { order: "secondary", targetID: second.itemID }).success, true);
  assert.equal(h.squads.fleetOrder(op, { order: "secondary", targetID: third.itemID }).errorMsg, "PLAYER_CORP_OP_ALREADY_PRIMARY");
  h.squads.tick();
  // The fake supervisor calls the first enemy; the player's primary wins.
  assert.notEqual(rat.itemID, third.itemID);
  assert.equal(h.squads.describe(op).targetEntityID, third.itemID);
  h.kill(SYSTEM, third.itemID);
  h.squads.tick();
  const live = h.squads.describe(op);
  assert.equal(live.primaryID, second.itemID);
  assert.equal(live.secondaryID, 0);
  assert.equal(live.targetEntityID, second.itemID);
  assert.equal(h.squads.fleetOrder(op, { order: "clear" }).success, true);
  assert.equal(h.squads.describe(op).primaryID, 0);
});

test("a primary is called to the FC's brawlers too, and a clear hands them back their own picks", () => {
  const h = harness();
  const { op, rat, others } = engagedOp(h, 2);
  const [, third] = others;
  h.squads.tick();
  assert.equal(h.supervised.at(-1).brawlerTarget, rat.itemID);
  assert.equal(h.squads.fleetOrder(op, { order: "primary", targetID: third.itemID }).success, true);
  h.squads.tick();
  assert.equal(h.supervised.at(-1).brawlerTarget, third.itemID, "the brawlers were on the primary this pass");
  assert.equal(h.squads.fleetOrder(op, { order: "clear" }).success, true);
  h.squads.tick();
  assert.equal(h.supervised.at(-1).brawlerTarget, rat.itemID);
});

test("the logi squad reps a named brawler, and guarding with a logi hull is repairing", () => {
  const h = harness();
  const { op, dps, logi } = engagedOp(h);
  const result = h.squads.shipOrder(op, { order: "repair", ships: [logi.entityID], targetID: dps[0].entityID });
  assert.equal(result.success, true);
  const order = h.controllers.get(logi.entityID).manualOrder;
  assert.deepEqual([order.type, order.targetID, order.assistTargetID, order.movementMode], ["repair", dps[0].entityID, dps[0].entityID, "follow"]);
  assert.equal(h.squads.describe(op).ships.find((ship) => ship.entityID === logi.entityID).repairingID, dps[0].entityID);
  // A repair names an op mate, never a foe or itself.
  const refused = h.squads.shipOrder(op, { order: "repair", ships: [dps[1].entityID], targetID: dps[1].entityID });
  assert.deepEqual(refused.data.skipped, [{ entityID: dps[1].entityID, why: "targets_itself" }]);
  h.squads.shipOrder(op, { order: "guard", ships: [logi.entityID], targetID: dps[1].entityID });
  assert.equal(h.controllers.get(logi.entityID).manualOrder.type, "repair");
  assert.equal(h.controllers.get(logi.entityID).manualOrder.assistTargetID, dps[1].entityID);
});

test("a player's attack may call a pirate the rules left alone, never a capsuleer or a trader", () => {
  const h = harness();
  h.watch(SYSTEM);
  const near = { x: 5_010_000, y: 0, z: 0 };
  const battleship = h.addEntity(SYSTEM, { typeID: 638, pirate: true, position: near });
  const trader = h.addEntity(SYSTEM, { typeID: 621, livingUniverseFlightID: "f1", position: near });
  const capsuleer = h.addEntity(SYSTEM, { typeID: 603, position: near, session: { characterID: 140000001 } });
  const op = fleetOp({ roe: { mode: "below", belowHullSize: "cruiser" } });
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.describe(op).foes, 0);
  const [ship] = h.squads.describe(op).ships;
  assert.equal(h.squads.shipOrder(op, { order: "attack", ships: [ship.entityID], targetID: trader.itemID }).errorMsg, "PLAYER_CORP_OP_TARGET_INVALID");
  assert.equal(h.squads.shipOrder(op, { order: "attack", ships: [ship.entityID], targetID: capsuleer.itemID }).errorMsg, "PLAYER_CORP_OP_TARGET_INVALID");
  assert.equal(h.squads.shipOrder(op, { order: "tackle", ships: [ship.entityID], targetID: battleship.itemID }).success, true);
  const order = h.controllers.get(ship.entityID).manualOrder;
  assert.deepEqual([order.type, order.targetID, order.allowWeapons, order.orbitDistanceMeters], ["tackle", battleship.itemID, true, 7_500]);
  assert.equal(h.controllers.get(battleship.itemID).combatGroupID, foeGroupOf(op.opID), "it is the op's foe now");
  assert.equal(h.squads.describe(op).ships.find((entry) => entry.entityID === ship.entityID).shootingID, battleship.itemID);
});

test("a formation re-cuts the fleet's stations by squad, and is kept on the op", () => {
  const h = harness();
  const { op, dps, logi } = engagedOp(h);
  assert.equal(h.squads.fleetOrder(op, { order: "formation", formation: "wedge" }).errorMsg, "PLAYER_CORP_OP_FORMATION_INVALID");
  assert.equal(h.squads.fleetOrder(op, { order: "formation", formation: "brawl" }).success, true);
  h.squads.tick();
  assert.equal(h.squads.describe(op).formation, "brawl");
  const roles = h.supervised.at(-1).roles;
  assert.equal(roles[dps[0].entityID], "brawler");
  assert.equal(roles[logi.entityID], "logi");
  assert.equal(h.supervised.at(-2).roles, null, "the doctrine formation overrides nothing");
  // A fleet that forms later reads the formation off the op.
  const formed = harness();
  formed.watch(SYSTEM);
  formed.squads.pollOne(fleetOp({ formation: "line" }), formed.now());
  assert.equal(formed.squads.describe(fleetOp()).formation, "line");
});

test("retreat warps a hull out with its controller paused, and it stops where it lands", () => {
  const h = harness();
  const { op, dps } = engagedOp(h);
  const entityID = dps[0].entityID;
  assert.equal(h.squads.shipOrder(op, { order: "retreat", ships: [entityID] }).success, true);
  assert.equal(h.warps.length, 1);
  // The far planet: the near one sits on the fight.
  assert.ok(h.warps[0].point.x > 800_000_000);
  assert.equal(h.controllers.get(entityID).controllerPaused, true);
  assert.equal(h.squads.describe(op).ships.find((ship) => ship.entityID === entityID).order.kind, "retreat");
  h.squads.tick();
  assert.equal(h.controllers.get(entityID).controllerPaused, true, "still paused in warp");
  h.land(entityID);
  h.advance(5_000);
  h.squads.tick();
  assert.equal(h.controllers.get(entityID).controllerPaused, false);
  assert.equal(h.controllers.get(entityID).manualOrder.type, "stop");
  // Resumed far from the fleet, it warps back before rejoining.
  h.squads.shipOrder(op, { order: "resume", ships: [entityID] });
  assert.equal(h.warps.length, 2);
  assert.equal(h.squads.describe(op).ships.find((ship) => ship.entityID === entityID).order.kind, "rejoin");
  h.land(entityID);
  h.advance(5_000);
  h.squads.tick();
  assert.equal(h.squads.describe(op).ships.find((ship) => ship.entityID === entityID).held, false);
});

test("queued moves run one after the other as each mark is reached", () => {
  const h = harness();
  const { op, dps } = engagedOp(h);
  const entityID = dps[0].entityID;
  const first = { x: 5_050_000, y: 0, z: 0 };
  const second = { x: 5_050_000, y: 0, z: 30_000 };
  h.squads.shipOrder(op, { order: "move", ships: [entityID], point: first });
  assert.equal(h.squads.shipOrder(op, { order: "move", ships: [entityID], point: second, queue: true }).success, true);
  assert.equal(h.squads.describe(op).ships.find((ship) => ship.entityID === entityID).order.queued, 1);
  // #485: an align order toward each mark, not goto (see the header).
  const hull = h.sceneOf(SYSTEM).getEntityByID(entityID);
  assert.ok(headsTowards(h.controllers.get(entityID).manualOrder, hull.position, first), "toward the first mark");
  hull.position = { ...first };
  h.squads.tick();
  h.squads.tick();
  assert.ok(headsTowards(h.controllers.get(entityID).manualOrder, first, second), "toward the second mark");
  h.sceneOf(SYSTEM).getEntityByID(entityID).position = { ...second };
  h.squads.tick();
  h.squads.tick();
  assert.equal(h.controllers.get(entityID).manualOrder.type, "stop");
});

test("a member sent home warps out and leaves the grid, neither lost nor restaged", () => {
  const h = harness();
  const { op, dps } = engagedOp(h);
  const { entityID, characterID } = dps[0];
  assert.equal(h.squads.leave(op, [characterID]).data.leaving, 1);
  assert.equal(h.warps.length, 1);
  assert.equal(h.squads.describe(op).ships.some((ship) => ship.characterID === characterID), false);
  h.squads.tick();
  assert.equal(h.destroyed.includes(entityID), false, "still in warp");
  h.land(entityID);
  h.advance(6_000);
  h.squads.tick();
  assert.equal(h.destroyed.includes(entityID), true);
  op.attendees[characterID] = { ...op.attendees[characterID], state: "returning" };
  h.advance(31_000);
  h.squads.pollOne(op, h.now());
  assert.equal(h.lost.length, 0);
  assert.equal(h.squads.describe(op).ships.some((ship) => ship.characterID === characterID), false);
});

test("work count: held hulls cost one post per order change, whatever the foes on grid", () => {
  const h = harness();
  const { op, dps, logi } = engagedOp(h, 40);
  const ships = [...dps.map((ship) => ship.entityID), logi.entityID];
  h.squads.shipOrder(op, { order: "hold", ships });
  const afterOrder = h.posted.length;
  for (let index = 0; index < 20; index += 1) h.squads.tick();
  assert.equal(h.posted.length, afterOrder, "a hold on a living foe is not re-posted");
});

test("the FC supervisor is exported for others to fly, and alliance code is unchanged by it", () => {
  const fcFleet = require(path.join(__dirname, "..", "src", "_secondary", "allianceAi", "allianceFcFleet"));
  for (const name of ["buildFleetRecord", "ensureFleetLeader", "enterForming", "superviseFleet"]) {
    assert.equal(typeof fcFleet.external[name], "function", name);
  }
  assert.equal(fcFleet.external.FC_TICK_MS, fcFleet.FC_TICK_MS);
  const record = fcFleet.external.buildFleetRecord({ sideIndex: 0, allianceKey: "player-corp-op:1-1", fcEntityID: 0,
    memberEntityIDs: [11, 12], stationStepMeters: 500, nowMs: 0 });
  assert.equal(record.phase, fcFleet.PHASE.FORMING);
  assert.deepEqual(record.stationOffsets, { 11: 0, 12: 500 });
});

// Producer provenance controls use the existing injected Scene/NPC/FC fixture.
// They exercise the real CombatSquads capture/report path, not Native damage,
// dungeon persistence, materialization or physical/virtual lifecycle authority.
function reportedOrigin(fields, { manual = false, mutate = null } = {}) {
  const h = harness();
  h.watch(SYSTEM);
  const rat = h.addEntity(SYSTEM, { typeID: 621, itemName: "Provenance fixture rat", pirate: true,
    bounty: 42000, position: { x: manual ? 5_900_000 : 5_010_000, y: 0, z: 0 }, ...fields });
  const id = rat.itemID, op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  if (manual) assert.equal(h.squads.fleetOrder(op, { order: "primary", targetID: id }).success, true);
  const shooter = h.squads.describe(op).ships[0];
  h.threats.set(id, [{ targetID: shooter.entityID, damageDone: 900 }]);
  h.squads.tick();
  if (mutate) mutate(rat);
  h.kill(SYSTEM, id);
  h.squads.pollOne(op, h.now());
  const report = h.credited.find(entry => entry.live.kills.length > 0);
  assert.ok(report, "the existing real producer reported the fixture's kill");
  return { id, kill: report.live.kills[0] };
}

test("producer: a reported site kill retains the immutable body origin captured before later mutation", () => {
  const { id, kill } = reportedOrigin({ dungeonSiteInstanceID: SITE_INSTANCE }, {
    mutate: body => { body.dungeonSiteInstanceID = 0; body.itemID = 123; },
  });
  assert.deepEqual(kill.origin, { entityID: id, dungeonSiteInstanceID: SITE_INSTANCE });
  assert.equal(Object.isFrozen(kill.origin), true);
  assert.throws(() => { kill.origin.dungeonSiteInstanceID = 0; }, TypeError);
});

test("producer: manual adoption of a non-site pirate captures explicit outside-site zero", () => {
  const { id, kill } = reportedOrigin({}, { manual: true });
  assert.deepEqual(kill.origin, { entityID: id, dungeonSiteInstanceID: 0 });
});

test("producer: a different dungeon's pirate retains its own actual body instance", () => {
  const { id, kill } = reportedOrigin({ dungeonSiteInstanceID: SITE_INSTANCE + 1 });
  assert.deepEqual(kill.origin, { entityID: id, dungeonSiteInstanceID: SITE_INSTANCE + 1 });
});

for (const invalid of ["7001", -1, 0.5, null, NaN]) test(`producer: malformed body dungeon metadata ${String(invalid)} stays unknown`, () => {
  const { kill } = reportedOrigin({ dungeonSiteInstanceID: invalid });
  assert.equal(kill.origin, null);
});

// The existing harness injects Scene/NPC/FC and records death as body removal
// plus a matching wreck. This is a real CombatSquads producer-boundary test,
// not Native damage, canonical dungeon progress or accepted financial credit.
test("a captured kill survives a refused credit when the last observer leaves", t => {
  const h = harness(), deliveries = [];
  t.after(() => h.squads.stop());
  h.squads.attach({ creditLiveCombat(corporationID, opID, live) {
    deliveries.push({ corporationID, opID, live: structuredClone(live) });
    return deliveries.length === 1 ? { success: false, errorMsg: "TEST_REFUSED_KILL_CREDIT" } : { success: true };
  } });
  h.watch(SYSTEM);
  const rat = h.addEntity(SYSTEM, { typeID: 621, itemName: "Departure-boundary Pithi",
    dungeonSiteInstanceID: SITE_INSTANCE, position: { x: 5_010_000, y: 0, z: 0 }, bounty: 42000 });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const shooter = h.squads.describe(op).ships[0];
  h.threats.set(rat.itemID, [{ targetID: shooter.entityID, damageDone: 900 }]);
  h.squads.tick();
  assert.equal(h.squads.isLive(op), true);
  assert.equal(deliveries.length, 0, "no kill DTO existed before the recorded death");
  h.kill(SYSTEM, rat.itemID);
  const scene = h.sceneOf(SYSTEM);
  assert.equal(scene.getEntityByID(rat.itemID), null);
  assert.ok([...scene.dynamicEntities.values()].some(entity => entity.kind === "wreck" && entity.launcherID === rat.itemID));
  // No normal poll between the recorded death and the last observer leaving.
  scene.sessions.clear();
  h.squads.pollOne(op, h.now());
  assert.equal(deliveries.length, 1);
  assert.equal(h.squads.isLive(op), true, "a refused credit keeps ownership until the next poll");
  h.squads.pollOne(op, h.now());
  assert.equal(h.squads.isLive(op), false, "the acknowledged credit releases the live scope");
  for (let i = 0; i < 3; i++) { h.advance(5000); h.squads.pollOne(op, h.now()); }
  h.squads.stop();
  const reports = deliveries.filter(entry => entry.live.kills.length > 0);
  assert.equal(reports.length, 2, "only the refused attempt and its retry receive the captured kill");
  assert.deepEqual(reports[1], reports[0], "the retry delivers the same evidence");
  assert.equal(reports[0].corporationID, CORP); assert.equal(reports[0].opID, op.opID);
  assert.equal(reports[0].live.cleared, false, "a captured death is not canonical site-completion authority");
  assert.deepEqual(reports[0].live.kills[0], { name: "Departure-boundary Pithi", typeID: 621,
    bounty: 42000, hullSize: "cruiser", flightID: null,
    origin: { entityID: rat.itemID, dungeonSiteInstanceID: SITE_INSTANCE }, killerCharacterID: shooter.characterID });
});

// #506: a settled fight re-thinks only every 3-4.25 s (EveJS 261115.2), so a foe that gains or
// loses the op's tag mid-fight must wake the op's hulls at once -- otherwise they keep the old
// target for up to about 4 s (the issue's symptom).
test("#506: tagging a new foe, and untagging one that leaves, wakes the op's hulls at once", () => {
  const h = harness();
  h.watch(SYSTEM);
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const hullIDs = h.squads.describe(op).ships.map((ship) => ship.entityID).sort();
  assert.equal(hullIDs.length, 3, "the op has three hulls on the grid");

  // A new foe appears mid-fight: it is tagged during the poll, and every hull must re-think now.
  h.wakes.length = 0;
  const late = h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE,
    position: { x: 5_010_000, y: 0, z: 0 } });
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.equal(late.combatGroupID, foeGroupOf(op.opID), "the new foe carries the op's tag");
  assert.deepEqual([...new Set(h.wakes)].sort(), hullIDs,
    "every op hull is woken when a foe is tagged (no 3-4.25 s wait)");

  // It leaves the grid alive: the tag is cleared, and the hulls must re-think to drop it.
  h.wakes.length = 0;
  h.sceneOf(SYSTEM).dynamicEntities.delete(late.itemID);
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.equal(late.combatGroupID, null, "the op's tag is gone");
  assert.deepEqual([...new Set(h.wakes)].sort(), hullIDs,
    "every op hull is woken when a foe is untagged");
});

// Adopted from PR #739 2114b5f20 (V0nCleef): a changed foe group wakes only live hulls.
test("a changed foe group wakes the live squad and leaves other controllers and destroyed hulls alone", () => {
  const h = harness();
  h.watch(SYSTEM);
  const position = { x: 5_010_000, y: 0, z: 0 };
  const makeRat = () => h.addEntity(SYSTEM, { typeID: 621, dungeonSiteInstanceID: SITE_INSTANCE, position });
  makeRat();
  const unrelated = h.addEntity(SYSTEM, { typeID: MERLIN });
  const op = fleetOp();
  h.squads.pollOne(op, h.now());
  h.squads.pollOne(op, h.now());
  const members = h.squads.describe(op).ships.map(({ entityID }) => entityID).sort();
  assert.equal(members.length, 3);
  const unique = () => [...new Set(h.wakes)].sort();

  h.wakes.length = 0;
  makeRat();
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.deepEqual(unique(), members, "every live hull wakes once the foe group changes");
  assert.ok(!h.wakes.includes(unrelated.itemID), "an unrelated controller is not woken");

  // A hull whose controller is gone (destroyed) must not be woken: the real
  // wake would re-materialize it from the store.
  const gone = members[0];
  h.controllers.delete(gone);
  h.wakes.length = 0;
  makeRat();
  h.advance(2_000);
  h.squads.pollOne(op, h.now());
  assert.deepEqual(unique(), members.filter((id) => id !== gone), "a destroyed hull is not woken");
});
