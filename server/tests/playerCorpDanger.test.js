"use strict";

require("./helpers/testEnv")();

// 73 (design CORP-DANGER-DESIGN r2): corp pilots outside an LU Command op use
// the faction danger path. Fakes only: a scene with the member hulls, a player
// ship and a faked event bus. The warnings instance is the real one.
//
// Rows: facade per operator kind; own lock/unlock proxy -> escape once per
// 60 s; prepare then unprepare; landing/local/attack; same-corp player
// ignored; highsec prepare only; imported thresholds; synthetic id stable;
// hold suppress/resume; emitAttack feed only (no call opened).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createPlayerCorpDanger, CORP_DANGER_FACTION_BASE } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpDanger"));
const {
  WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS,
} = require(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingFlightEscape"));
const { createWorkerWarnings } = require(path.join(__dirname, "..", "src", "_secondary", "livingWorkerWarnings"));
const { createWorkerEscape } = require(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingWorkerEscape"));

const CORP = 98000731;
const MEMBER = 2129700001;
const PLAYER = 99090201;
const FACTION = 500003;
const SYSTEM = 30005304;
const OTHER_SYSTEM = 30005305;
const LOWSEC = 0.2;
const CAPSULE_TYPE = 670;

// One scene with the hulls and the player ship; a wall clock and a scene clock
// that move together unless a test says otherwise.
function buildWorld({ security = LOWSEC, warFactionID = FACTION, factionID = 0, factionHostile = null, hostilityMs = null } = {}) {
  const clock = { wall: 1_800_000_000_000, scene: 1_800_000_000_000 };
  const entities = new Map();
  const controllers = new Map();
  const events = new Map();
  const attacks = [];
  const attackListeners = [];
  const sheltered = [];
  const burns = [];
  const resumed = [];
  const piloted = [];
  const notes = [];
  let serial = 1000;

  const scene = {
    systemID: SYSTEM,
    dynamicEntities: entities,
    sessions: new Map(),
    staticEntities: [],
    getEntityByID: (id) => entities.get(Math.trunc(Number(id))) || null,
    getCurrentSimTimeMs: () => clock.scene,
  };
  // A second system, for the "hidden where" rows: a member held in A can be
  // warned again while it is drawn in B.
  const sceneB = {
    systemID: OTHER_SYSTEM,
    dynamicEntities: new Map(),
    sessions: new Map(),
    staticEntities: [],
    getEntityByID: (id) => sceneB.dynamicEntities.get(Math.trunc(Number(id))) || null,
    getCurrentSimTimeMs: () => clock.scene,
  };
  const sceneOf = (systemID) => (Math.trunc(Number(systemID)) === OTHER_SYSTEM ? sceneB : scene);

  const on = (name, fn) => {
    let set = events.get(name);
    if (!set) { set = new Set(); events.set(name, set); }
    set.add(fn);
    return () => set.delete(fn);
  };
  const emit = (name, ...args) => { for (const fn of [...(events.get(name) || [])]) fn(...args); return (events.get(name) || []).size; };

  function addHull(operatorKind, characterID = MEMBER, extra = {}) {
    serial += 1;
    const entity = {
      itemID: serial, systemID: SYSTEM, nativeNpc: true, operatorKind, npcPilotCharacterID: characterID,
      corporationID: CORP, position: { x: 0, y: 0, z: 0 }, hostileModuleState: new Map(), ...extra,
    };
    entities.set(entity.itemID, entity);
    return entity;
  }

  function addPlayer(characterID = PLAYER, extra = {}) {
    serial += 1;
    const ship = {
      itemID: serial, systemID: SYSTEM, corporationID: 111,
      session: { characterID, _space: { systemID: SYSTEM } },
      position: { x: 10_000_000, y: 0, z: 0 }, ...extra,
    };
    entities.set(ship.itemID, ship);
    scene.sessions.set(characterID, { characterID });
    return ship;
  }

  // The same hull/player pair in the second system (the X10 row: warned in B
  // while the hold is in A).
  function addHullIn(systemID, operatorKind, characterID = MEMBER, extra = {}) {
    serial += 1;
    const target = sceneOf(systemID);
    const entity = {
      itemID: serial, systemID: target.systemID, nativeNpc: true, operatorKind, npcPilotCharacterID: characterID,
      corporationID: CORP, position: { x: 0, y: 0, z: 0 }, hostileModuleState: new Map(), ...extra,
    };
    target.dynamicEntities.set(entity.itemID, entity);
    return entity;
  }

  function addPlayerIn(systemID, characterID = PLAYER, extra = {}) {
    serial += 1;
    const target = sceneOf(systemID);
    const ship = {
      itemID: serial, systemID: target.systemID, corporationID: 111,
      session: { characterID, _space: { systemID: target.systemID } },
      position: { x: 10_000_000, y: 0, z: 0 }, ...extra,
    };
    target.dynamicEntities.set(ship.itemID, ship);
    target.sessions.set(characterID, { characterID });
    return ship;
  }

  const danger = createPlayerCorpDanger({
    getScene: (systemID) => {
      const id = Math.trunc(Number(systemID));
      return id === SYSTEM ? scene : id === OTHER_SYSTEM ? sceneB : null;
    },
    getCorporationRecord: () => ({ warFactionID, factionID }),
    isLawful: () => security >= 0.5,
    on,
    onAttack: (fn) => { attackListeners.push(fn); return () => {}; },
    emitAttack: (event) => { attacks.push(event); for (const fn of [...attackListeners]) fn(event); return true; },
    controllerOf: (entityID) => controllers.get(Math.trunc(Number(entityID))) || null,
    sceneNow: (sceneObj, fallback) => (sceneObj && typeof sceneObj.getCurrentSimTimeMs === "function"
      ? sceneObj.getCurrentSimTimeMs() : fallback),
    isFactionHostile: typeof factionHostile === "function" ? factionHostile : () => false,
    sameGrid: () => true,
    log: { info: (line) => notes.push(line), warn: () => {} },
    pilot: (fields) => piloted.push(fields),
    burnAway: (sceneArg, entity, point) => { burns.push({ entity, point }); return true; },
    sourceShipID: (entity) => (entity && entity.kind === "drone" ? Math.trunc(Number(entity.controllerID) || 0) : 0),
    isCapsuleTypeID: (typeID) => Math.trunc(Number(typeID) || 0) === CAPSULE_TYPE,
    now: () => clock.wall,
    thresholds: { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS },
    createWorkerWarnings,
    createWorkerEscape,
    ...(hostilityMs ? { hostilityMs } : {}),
  });
  danger.setHullHooks({
    shelterHull: (facade) => { sheltered.push(facade.characterID); return true; },
    resumeHull: (facade) => { resumed.push(facade.characterID); },
    onResume: () => {},
  });
  danger.attach();

  return { clock, scene, sceneB, entities, controllers, addHull, addPlayer, addHullIn, addPlayerIn,
    emit, danger, attacks, sheltered, burns, resumed, piloted, notes };
}

test("one facade per on-grid member hull, an op hull is never one", () => {
  const world = buildWorld();
  const idle = world.addHull("player_corp_idle");
  const haul = world.addHull("player_corp_haul", MEMBER + 1);
  const combat = world.addHull("player_corp_combat_view", MEMBER + 2);
  world.addHull("player_corp_op", MEMBER + 3);
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  const flights = world.danger.listFlights(SYSTEM);
  assert.equal(flights.length, 3, "the op hull is not a danger facade");
  const byChar = new Map(flights.map((facade) => [facade.characterID, facade]));
  assert.equal(byChar.get(MEMBER).family, "miner");
  assert.equal(byChar.get(MEMBER).npcRole, "miner");
  assert.equal(byChar.get(MEMBER + 1).family, "hauler");
  assert.equal(byChar.get(MEMBER + 1).npcRole, "hauler");
  assert.equal(byChar.get(MEMBER + 2).family, "miner", "the unarmed combat view flees like a worker");
  assert.equal(byChar.get(MEMBER).materialized, true);
  assert.equal(byChar.get(MEMBER).entityID, idle.itemID);
  assert.equal(byChar.get(MEMBER + 1).entityID, haul.itemID);
  assert.equal(byChar.get(MEMBER + 2).entityID, combat.itemID);
  assert.equal(byChar.get(MEMBER).corporationID, CORP);
  // A hull that leaves the scene loses its facade.
  world.entities.delete(haul.itemID);
  assert.equal(world.danger.listFlights(SYSTEM).length, 2);
});

test("lowsec lock: the hull warps off once per episode and stays sheltered", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.deepEqual(world.sheltered, [MEMBER], "one warp-off");
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  assert.match(world.notes.join("\n"), /\[LivingFlee\] flight=corp:2129700001 .*decision=warp/);
  assert.ok(world.piloted.some((row) => row.flightID === `corp:${MEMBER}` && row.to === "escaping" && row.reason === "warp"));
  // A second lock inside the warning episode does nothing.
  world.clock.wall += 1_000;
  world.clock.scene += 1_000;
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.sheltered.length, 1, "one escape per episode");
  // The locker is still in space, so the window only re-checks (shelter
  // parity with faction); once it leaves, the hold ends and the hull returns.
  world.clock.wall += WARNING_HOLD_MS;
  world.clock.scene += WARNING_HOLD_MS;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "the locker is still in space");
  world.entities.delete(player.itemID);
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false);
  assert.deepEqual(world.resumed, [MEMBER]);
  // Clear, a lock again: leaves a second time.
  world.clock.wall += 1_000;
  world.clock.scene += 1_000;
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.sheltered.length, 2);
});

test("highsec lock only prepares; unlock carries on", () => {
  const world = buildWorld({ security: 0.9 });
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.sheltered.length, 0, "a highsec lock does not leave");
  assert.equal(world.danger.counters.prepares, 1);
  assert.equal(world.danger.sizes().prepared, 1);
  assert.match(world.notes.join("\n"), /decision=prepare/);
  world.emit("npcUntargeted", hull, player);
  assert.equal(world.danger.sizes().prepared, 0);
});

test("highsec lock pressed: the locker inside the prepare radius sends it away", () => {
  const world = buildWorld({ security: 0.9 });
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.sheltered.length, 0);
  // The locker closes in: leave.
  player.position = { x: PREPARE_RADIUS_METERS - 1, y: 0, z: 0 };
  world.danger.pollSystem(SYSTEM);
  assert.deepEqual(world.sheltered, [MEMBER]);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
});

test("landing warning sends a stranger's miners away; a same-corp player is a member", () => {
  const world = buildWorld();
  world.addHull("player_corp_idle");
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  const stranger = world.addPlayer(PLAYER);
  world.emit("playerLandedOnGrid", stranger, SYSTEM, world.clock.scene);
  assert.deepEqual(world.sheltered, [MEMBER], "a stranger on the grid warns the miner");
  // Same corp: a member, no warning.
  const second = buildWorld();
  second.addHull("player_corp_idle");
  second.scene.sessions.set(PLAYER, { characterID: PLAYER });
  const mate = second.addPlayer(PLAYER, { corporationID: CORP });
  second.emit("playerLandedOnGrid", mate, SYSTEM, second.clock.scene);
  assert.equal(second.sheltered.length, 0, "its own player is not a stranger");
});

test("local warning: a known hostile in local sends the corp miner away", () => {
  // The corp is aligned; the faction runtime calls this player hostile.
  const world = buildWorld({
    warFactionID: FACTION,
    factionHostile: (characterID, factionID) => Number(factionID) === FACTION,
  });
  world.addHull("player_corp_idle");
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  const player = world.addPlayer();
  world.emit("playerEnteredSystem", player, SYSTEM, null, world.clock.scene);
  assert.deepEqual(world.sheltered, [MEMBER], "a faction-hostile player in local warns the aligned corp miner");
});

test("shot: one attack feed event per episode, then the hull warps off", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: player.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.attacks.length, 1, "one emitAttack");
  const event = world.attacks[0];
  assert.equal(event.factionID, CORP_DANGER_FACTION_BASE + CORP, "the red is written under the corp id");
  assert.notEqual(event.factionID, FACTION, "a corp event never paints the faction red");
  assert.equal(event.systemID, SYSTEM);
  assert.equal(event.attackerCharacterID, PLAYER);
  assert.equal(event.source, "player");
  assert.deepEqual(world.sheltered, [MEMBER], "a shot always leaves");
  // Another poll inside the episode does not repeat the feed.
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.attacks.length, 1);
  // A shot after the window is a new episode.
  world.clock.wall += WARNING_HOLD_MS + SHOT_GRACE_MS;
  world.clock.scene += WARNING_HOLD_MS + SHOT_GRACE_MS;
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: player.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.attacks.length, 2);
});

test("synthetic id is stable and above every real faction/corp id", () => {
  const world = buildWorld();
  const first = world.danger.dangerIDOf(CORP);
  const second = world.danger.dangerIDOf(CORP);
  assert.equal(first, second);
  assert.equal(first, CORP_DANGER_FACTION_BASE + CORP);
  assert.ok(first > 100_000_000, "above every NPC corp id");
  assert.equal(world.danger.alignedFactionOf(CORP), FACTION, "war faction read first");
  assert.deepEqual(world.danger.dangerFactionIDsOf(CORP), [first, FACTION]);
  const unaligned = buildWorld({ warFactionID: 0, factionID: 0 });
  assert.equal(unaligned.danger.alignedFactionOf(CORP), 0);
  assert.deepEqual(unaligned.danger.dangerFactionIDsOf(CORP), [CORP_DANGER_FACTION_BASE + CORP]);
});

test("the thresholds are the faction module's own, not copies", () => {
  assert.equal(WARNING_HOLD_MS, 60_000);
  assert.equal(SHOT_GRACE_MS, 60_000);
  assert.equal(PREPARE_RADIUS_METERS, 30_000);
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  const hold = world.danger.holdOf(MEMBER, SYSTEM);
  assert.equal(hold.untilMs - world.clock.wall, WARNING_HOLD_MS, "the hold is the imported warning window");
});

test("hold suppress/resume: a player leaving the system brings the hull back", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  world.entities.delete(player.itemID);   // the player left space, then the system
  world.scene.sessions.delete(PLAYER);
  world.emit("playerLeftSystem", player, SYSTEM, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false);
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("an escape the owner cannot take yet (a fleet hold handing off) is retried on the next watch", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  let tries = 0;
  world.danger.setHullHooks({ shelterHull: () => { tries += 1; return tries > 1; } });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(tries, 1);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "not sheltered yet");
  assert.equal(world.danger.sizes().pending, 1, "pending");
  world.clock.wall += 1000;
  world.clock.scene += 1000;
  world.danger.pollSystem(SYSTEM);
  assert.equal(tries, 2, "the watch retried the escape");
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "sheltered on the retry");
  assert.equal(world.danger.sizes().pending, 0);
});

test("the lock proxy carries the hull itemID (warn/log read it)", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_haul");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  const fence = world.piloted.find((row) => row.to === "escaping");
  assert.equal(fence.entityID, hull.itemID, "the pilot line names the member hull");
});

test("73 F1: a warped-off hull that leaves the grid stays sheltered while the player is still in the system", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  // The warp lands: the engine removes the hull (syncNpcWarpOff destroys it);
  // the hostile player never leaves.
  world.entities.delete(hull.itemID);
  world.clock.wall += 5000;
  world.clock.scene += 5000;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "a gone hull is the shelter, not the end of it");
  assert.deepEqual(world.resumed, [], "no resume while the player is still there");
  // The window only re-checks while the locker is still in space (shelter
  // parity); the hold ends once it goes.
  world.clock.wall += WARNING_HOLD_MS;
  world.clock.scene += WARNING_HOLD_MS;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "the locker is still in space");
  world.entities.delete(player.itemID);
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "the locker left: the hold ends");
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("73 F2: the attacker window is livingHostilityMinutes from the faction runtime, not a hardcoded 15 min", () => {
  // The module's own default must be the runtime's window (RV-73 F2): set the
  // setting to 5 minutes for the factory, then restore it.
  const config = require("../src/config");
  const windowMs = 5 * 60_000;
  const previous = config.livingHostilityMinutes;
  let world;
  try {
    config.livingHostilityMinutes = 5;
    world = buildWorld();
  } finally {
    config.livingHostilityMinutes = previous;
  }
  const hull = world.addHull("player_corp_idle");
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: player.itemID });
  world.danger.pollSystem(SYSTEM);
  const dangerID = CORP_DANGER_FACTION_BASE + CORP;
  assert.equal(world.danger.isHostile(PLAYER, dangerID, world.clock.wall + windowMs - 1), true,
    "inside the configured window");
  assert.equal(world.danger.isHostile(PLAYER, dangerID, world.clock.wall + windowMs + 1), false,
    "over at the configured window, not at 15 min");
});

test("73 F6 scram: a scrambled hull stays pinned (no warp, no shelter, no hold)", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  hull.hostileModuleState = { incomingEffects: new Map([["scram-1", { family: "warpScrambler", rangeMultiplier: 1, sourceBallID: 990001 }]]) };
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.deepEqual(world.sheltered, [], "a scram holds it where it is");
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "no shelter hold while pinned");
  assert.ok(world.piloted.some((row) => row.to === "pinned"), "the [LivingPilot] pinned line");
  assert.match(world.notes.join("\n"), /decision=stay/);
});

test("73 F6 disruptor: a pointed hull burns out to a point outside the point's range, then leaves when clear", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle", MEMBER, { position: { x: 0, y: 0, z: 0 } });
  const pointer = { itemID: 990002, kind: "ship", position: { x: 10_000, y: 0, z: 0 }, radius: 100,
    activeModuleEffects: new Map([[21, { hostileMaxRangeMeters: 24_000, hostileFalloffMeters: 0 }]]) };
  world.entities.set(pointer.itemID, pointer);
  hull.hostileModuleState = { incomingEffects: new Map([["point-1", { family: "warpDisruptor",
    rangeMultiplier: 1, sourceBallID: pointer.itemID, moduleID: 21 }]]) };
  const player = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.equal(world.burns.length, 1, "one burn-out through the injected runtime burnAway");
  assert.deepEqual(world.sheltered, [], "no warp while the point holds");
  const point = world.burns[0].point;
  const outside = Math.hypot(point.x - pointer.position.x, point.y - pointer.position.y, point.z - pointer.position.z);
  assert.ok(outside > 24_000, `the burn target is outside the disruptor range (${Math.round(outside)} m)`);
  assert.match(world.notes.join("\n"), /decision=burn-out/);
  // The point drops: the next warning episode takes it out by warp.
  hull.hostileModuleState = { incomingEffects: new Map() };
  world.clock.wall += WARNING_HOLD_MS + 1000;
  world.clock.scene += WARNING_HOLD_MS + 1000;
  world.emit("npcTargeted", hull, player, world.clock.scene);
  assert.deepEqual(world.sheltered, [MEMBER], "clear: it leaves by warp");
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
});

test("73 fix2: the hold outlives its window while the shooter is still in space, and releases when it goes", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const shooter = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: shooter.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  assert.deepEqual(world.danger.holdOf(MEMBER, SYSTEM).attackerIDs, [shooter.itemID], "the shooter is remembered on the hold");
  // The 60 s mark re-checks, as the faction shelter does: the shooter is in space.
  world.clock.wall += WARNING_HOLD_MS + 5000;
  world.clock.scene += WARNING_HOLD_MS + 5000;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "still held at +65 s: the shooter is in space");
  assert.deepEqual(world.resumed, []);
  world.clock.wall += WARNING_HOLD_MS;
  world.clock.scene += WARNING_HOLD_MS;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "and at +125 s");
  // The shooter's ship leaves space (warp out / dock): the next check releases.
  world.entities.delete(shooter.itemID);
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "released on the poll after the shooter leaves");
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("73 fix2: a shooter who boarded a capsule counts as gone", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const shooter = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: shooter.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  world.clock.wall += WARNING_HOLD_MS + 5000;
  world.clock.scene += WARNING_HOLD_MS + 5000;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "still held at +65 s while the shooter's ship is in space");
  shooter.typeID = CAPSULE_TYPE;   // the ship died; the shooter is a pod now
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "a capsule is not a threat that keeps it hiding");
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("73 fix2: a bystander leaving does not release the hold while the locker is in space", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const locker = world.addPlayer(PLAYER);
  const bystander = world.addPlayer(PLAYER + 1);
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.scene.sessions.set(PLAYER + 1, { characterID: PLAYER + 1 });
  world.emit("npcTargeted", hull, locker, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  // The bystander leaves the system: the locker is still in space there.
  world.entities.delete(bystander.itemID);
  world.scene.sessions.delete(PLAYER + 1);
  world.emit("playerLeftSystem", bystander, SYSTEM, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "the locker still keeps it hidden");
  assert.deepEqual(world.resumed, []);
  // The locker follows: the hold ends.
  world.entities.delete(locker.itemID);
  world.scene.sessions.delete(PLAYER);
  world.emit("playerLeftSystem", locker, SYSTEM, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false);
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("73 fix2 add: a lock by the corp's own member is not danger; a foreign lock is", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const mate = world.addPlayer(PLAYER, { corporationID: CORP });
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.emit("npcTargeted", hull, mate, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "its own member's lock is not danger");
  assert.deepEqual(world.sheltered, [], "no warp-off for a corp mate's lock");
  assert.equal(world.danger.counters.locks, 0, "the lock was not handled");
  // A stranger's lock still sends it away.
  const stranger = world.addPlayer(PLAYER + 1);
  world.emit("npcTargeted", hull, stranger, world.clock.scene);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "a stranger's lock still sends it away");
  assert.deepEqual(world.sheltered, [MEMBER]);
});

test("73 fix3: a hold hides the member only in the system it fled from", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const shooter = world.addPlayer();
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: shooter.itemID });
  world.danger.pollSystem(SYSTEM);
  // The one "hidden where" query: hidden in A, a normal picture everywhere else.
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "hidden in the system it fled from");
  assert.equal(world.danger.isHeld(MEMBER, OTHER_SYSTEM), false, "not hidden in another system");
  assert.equal(world.danger.isHeld(MEMBER), false, "a member-wide call is never a yes (every caller names its system)");
  assert.equal(world.danger.holdOf(MEMBER, OTHER_SYSTEM), null, "no hold exists elsewhere");
  // The A hold still follows the fix2 shooter rules: it outlives its window
  // while the shooter's ship is in space in A, and ends when it goes.
  world.clock.wall += WARNING_HOLD_MS + 5000;
  world.clock.scene += WARNING_HOLD_MS + 5000;
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "still held at +65 s: the shooter is in space");
  assert.equal(world.danger.isHeld(MEMBER, OTHER_SYSTEM), false, "still not hidden elsewhere");
  world.entities.delete(shooter.itemID);
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "released on the poll after the shooter leaves");
  assert.equal(world.danger.isHeld(MEMBER, OTHER_SYSTEM), false, "and never was hidden elsewhere");
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("73 fix3 R6: a second shooter on an existing hold keeps it held after the first leaves", () => {
  const world = buildWorld();
  const hull = world.addHull("player_corp_idle");
  const first = world.addPlayer(PLAYER);
  const second = world.addPlayer(PLAYER + 1);
  world.scene.sessions.set(PLAYER, { characterID: PLAYER });
  world.scene.sessions.set(PLAYER + 1, { characterID: PLAYER + 1 });
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: first.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true);
  assert.deepEqual(world.danger.holdOf(MEMBER, SYSTEM).attackerIDs, [first.itemID], "the first shooter is remembered");
  // A second ship shoots the held hull: the hold remembers it too.
  world.clock.wall += 1000;
  world.clock.scene += 1000;
  world.controllers.set(hull.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: second.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.deepEqual(world.danger.holdOf(MEMBER, SYSTEM).attackerIDs, [first.itemID, second.itemID],
    "both shooters are on the hold");
  // The first shooter leaves: the second still keeps it hidden.
  world.entities.delete(first.itemID);
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "the second shooter still holds it");
  assert.deepEqual(world.resumed, []);
  // Past the shot grace (a shot always leaves); the second leaves too.
  world.clock.wall += SHOT_GRACE_MS + 1000;
  world.clock.scene += SHOT_GRACE_MS + 1000;
  world.entities.delete(second.itemID);
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), false, "none of the shooters is left: the hold ends");
  assert.deepEqual(world.resumed, [MEMBER]);
});

test("73 fix3 X10: warned in system B while held in system A still leaves B", () => {
  const world = buildWorld();
  // Held in A: a shot by a player who stays in space there.
  const hullA = world.addHull("player_corp_idle");
  const shooterA = world.addPlayer();
  world.controllers.set(hullA.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: shooterA.itemID });
  world.danger.pollSystem(SYSTEM);
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "the hold is in A");
  // The same member is drawn in B (its trip) and is warned there too.
  const hullB = world.addHullIn(OTHER_SYSTEM, "player_corp_haul");
  const shooterB = world.addPlayerIn(OTHER_SYSTEM, PLAYER + 1);
  world.controllers.set(hullB.itemID, { lastAggressedAtMs: world.clock.scene, lastAggressorID: shooterB.itemID });
  world.danger.pollSystem(OTHER_SYSTEM);
  // The A hold is not a member-wide answer: the warning in B is not swallowed,
  // the hull is told to leave B as well and B gets its own hold.
  assert.deepEqual(world.sheltered, [MEMBER, MEMBER], "the hull was told to leave B as well");
  assert.equal(world.danger.isHeld(MEMBER, OTHER_SYSTEM), true, "B holds it too (the warning was not swallowed)");
  assert.equal(world.danger.holdOf(MEMBER, OTHER_SYSTEM).cause, "shot", "B's own hold, from the B warning");
  assert.equal(world.danger.isHeld(MEMBER, SYSTEM), true, "the A hold is untouched by the B warning");
});
