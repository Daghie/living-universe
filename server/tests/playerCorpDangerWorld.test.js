"use strict";

require("./helpers/testEnv")();

// 73 WORLD row: a corp idle miner drawn on a real LU belt reacts to danger like
// a faction worker. Real pieces: scene (space.ensureScene), belt data, the
// engine's spawn/collect, npcCatalogRegistry rows, createOpSquads,
// createIdlePresence, the real livingPilotEvents bus and a real danger map.
// Faked: the member store (one member row), the player's ship, the attack feed
// sink. Needs the world data (reference). Ran green in the 73 gate on
// 0a676aa0b (2/2, world lane) and in the reviewer's head run.
//
// What this row does NOT prove: the warp animation (the order sits on the
// controller; the scene is not ticked) and the engine's yield maths.

const test = require("node:test");
const assert = require("node:assert/strict");

const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;

const SYSTEM_ID = 30005304;
const BELT_ID = 40335396;
const CORP = 98000731;
const MEMBER = 2129700001;
const PLAYER = 99090201;
const FACTION = 500003;
const OTHER_SYSTEM = 30005305;

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("73-corp-danger-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

test("an idle corp miner locks: it leaves by warp, its window settles once, and it is back when the player leaves", { skip }, (t) => {
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const engine = require("../src/services/mining/miningNpcOperations");
  const doctrineAuthoring = require("../src/space/npc/governance/doctrineAuthoring");
  const registry = require("../src/space/npc/governance/npcCatalogRegistry");
  const npcService = require("../src/modApi").npcService;
  const livingPilotEvents = require("../src/space/liveEvents/livingPilotEvents");
  const { createDangerMap } = require("../src/_secondary/livingDangerMap");
  const { createOpSquads, ROW_SOURCE_KEY, SPAWN_RETRY_MS } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");
  const { createIdlePresence } = require("../src/_secondary/playerCorporations/playerCorpIdlePresence");
  const { createPlayerCorpDanger, CORP_DANGER_FACTION_BASE } = require("../src/_secondary/playerCorporations/playerCorpDanger");
  const { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS } = require("../src/space/npc/ambientTraffic/livingFlightEscape");
  const { createWorkerWarnings } = require("../src/_secondary/livingWorkerWarnings");
  const { createWorkerEscape } = require("../src/space/npc/ambientTraffic/livingWorkerEscape");

  assert.ok(worldData.getAsteroidBeltsForSystem(SYSTEM_ID).some((row) => row.itemID === BELT_ID), "the belt exists in the world data");
  const scene = space.ensureScene(SYSTEM_ID);
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  assert.ok(scene.getEntityByID(BELT_ID), "the belt is in the scene");

  const venture = doctrineAuthoring.defineDoctrine({
    doctrineID: `player_corp_career_${CORP}_miner_1_f951`, role: "miner", equipmentBand: "standard",
    hull: "Venture", modules: ["Miner I x2"],
  });
  const shipTypeID = venture.shipTypeID;
  const member = { characterID: MEMBER, corporationID: CORP, state: "active", pilot: { characterName: "World Danger Miner" } };
  const row = { characterID: MEMBER, serial: 1, pending: null, hold: null, op: null,
    lastWindow: { activity: "mining", systemID: SYSTEM_ID, beltID: BELT_ID, shipTypeID, lost: false } };
  const clock = { wall: 1_800_000_000_000, scene: 1_800_000_000_000 };
  const logLines = [];
  const piloted = [];
  const attacks = [];
  const losses = { booked: 0 };

  // Built in wiring's order: the danger seam first (its hull hooks are set once
  // the squads exist), then the presence and the squads that read it.
  const dangerMap = createDangerMap({ now: () => clock.wall, log: () => false });
  const danger = createPlayerCorpDanger({
    getScene: (systemID) => (Number(systemID) === SYSTEM_ID ? scene : null),
    getCorporationRecord: () => ({ warFactionID: 0, factionID: 0 }),
    isLawful: () => false,
    on: (name, fn) => livingPilotEvents.on(name, fn),
    onAttack: () => () => {},
    emitAttack: (event) => { attacks.push(event); return true; },
    controllerOf: (entityID) => npcService.getControllerByEntityID(Number(entityID)),
    isFactionHostile: () => false,
    sameGrid: () => true,
    log: { info: (line) => logLines.push(line), warn: () => {} },
    pilot: (fields) => piloted.push(fields),
    dangerMap,
    now: () => clock.wall,
    thresholds: { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS },
    createWorkerWarnings,
    createWorkerEscape,
  });
  const presence = createIdlePresence({
    store: { listMembers: () => [member], getSimulation: () => row },
    getScene: (systemID) => (Number(systemID) === SYSTEM_ID ? scene : null),
    held: (characterID, systemID) => danger.isHeld(characterID, systemID),
    now: () => clock.wall,
  });
  const squads = createOpSquads({
    ladders: { isAvailable: () => true, listHullDoctrines: () => [{ doctrine: venture, careerRole: "miner" }] },
    miningOps: engine,
    doctrineAuthoring,
    registry,
    getScene: (systemID) => (Number(systemID) === SYSTEM_ID ? scene : null),
    getCorporationRecord: () => ({ allianceID: 0, ceoID: 1 }),
    idle: presence,
    danger,
    dangerPoll: (systemID) => danger.pollSystem(systemID),
    npc: npcService,
    recordLoss: () => { losses.booked += 1; },
    setRepeating: () => ({ fake: true }),
    clearRepeating: () => {},
    now: () => clock.wall,
  });
  presence.setLive((characterID) => squads.hasIdleHull(characterID));
  presence.setRelease((characterID) => squads.releaseMember(characterID));
  danger.setHullHooks({
    shelterHull: (facade) => (typeof squads.shelterIdle === "function"
      ? Boolean(squads.shelterIdle(facade.characterID).success) : false),
    onResume: () => squads.wake(),
  });
  danger.attach();
  t.after(() => {
    danger.shutdown();
    squads.stop();
    livingPilotEvents.resetForTests();
    scene.sessions.delete(PLAYER);
    registry.unregisterRuntimeNpcRowSource(ROW_SOURCE_KEY);
  });

  squads.wake();
  // Nobody watching: virtual, no hull.
  squads.poll();
  assert.equal(squads.hasIdleHull(MEMBER), false, "nobody watching: no hull");
  // A player arrives: the member's own hull flies at the belt.
  const playerShip = { itemID: 880001, systemID: SYSTEM_ID, corporationID: 111,
    session: { characterID: PLAYER, _space: { systemID: SYSTEM_ID } }, position: { x: 0, y: 0, z: 0 } };
  scene.dynamicEntities.set(playerShip.itemID, playerShip);
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  squads.poll();
  assert.equal(squads.hasIdleHull(MEMBER), true, "a player in the system: the hull is on grid");
  clock.wall += 5000;
  clock.scene += 5000;
  squads.poll();
  const opID = `${CORP}-idle-${SYSTEM_ID}`;
  const described = squads.describe({ opID, corporationID: CORP, staging: { solarSystemID: SYSTEM_ID, beltID: BELT_ID }, attendees: {} });
  assert.equal(described.live, true);
  const entityID = described.ships[0].entityID;
  const hull = scene.getEntityByID(entityID);
  assert.ok(hull, "the hull is a real entity in the scene");
  playerShip.position = { ...hull.position };

  // The player locks the member hull: the real lock event, the corp danger path.
  livingPilotEvents.emitNpcLock("npcTargeted", hull, playerShip, clock.scene);
  assert.equal(logLines.filter((line) => line.includes("[LivingFlee]")).length, 1, "one [LivingFlee] decision line");
  assert.match(logLines.join("\n"), new RegExp(`flight=corp:${MEMBER} .*decision=warp`));
  assert.ok(piloted.some((fields) => fields.flightID === `corp:${MEMBER}` && fields.to === "escaping"),
    "a [LivingPilot] escaping line names the member hull");
  assert.equal(danger.isHeld(MEMBER, SYSTEM_ID), true, "the hull is sheltered under a hold");
  const controller = npcService.getControllerByEntityID(entityID);
  assert.ok(controller && controller.manualOrder, "the hull has a manual order");
  assert.equal(controller.manualOrder.type, "warpOff", "the hull was told to warp off");
  assert.equal(losses.booked, 0, "73 books no loss on a shelter");

  // The engine takes the hull off the grid (the warp lands out of the bubble)
  // while the player stays. The loss is seen late inside the hold window, so a
  // reverted restage suppression would schedule its 30 s retry PAST the hold
  // end and delay the rematerialization -- that is what makes this row bite
  // (RV-73 F3).
  clock.wall += SPAWN_RETRY_MS + 10_000;
  clock.scene += SPAWN_RETRY_MS + 10_000;
  scene.dynamicEntities.delete(entityID);
  squads.poll();
  assert.equal(danger.isHeld(MEMBER, SYSTEM_ID), true, "still sheltered: the player did not leave");
  assert.equal(squads.hasIdleHull(MEMBER), false, "held: no restage");
  assert.equal(losses.booked, 0, "no loss row");
  const settled = presence.take(MEMBER, row.serial);
  assert.equal(settled.ms, 20_000, "the 5 s gap plus the 15 s poll-gap cap settle once (hiding time is on-grid time)");
  const again = presence.take(MEMBER, row.serial);
  assert.deepEqual([again.ms, again.ore], [0, []], "settled once: nothing left to take");

  // The window only re-checks while the locker is in space (shelter parity
  // with faction); the locker docks (its ship leaves the scene, the session
  // stays), the hold ends and the hull is back on the next poll. A reverted
  // restage suppression delays that by SPAWN_RETRY_MS -> red here (F3).
  clock.wall += 20_000;
  clock.scene += 20_000;
  squads.wake();
  squads.poll();
  assert.equal(danger.isHeld(MEMBER, SYSTEM_ID), true, "the locker is still in space: the window extended");
  scene.dynamicEntities.delete(playerShip.itemID);   // the player docks
  clock.wall += 5000;
  clock.scene += 5000;
  squads.poll();
  assert.equal(danger.isHeld(MEMBER, SYSTEM_ID), false, "the locker left space: the hold ended");
  const back = squads.describe({ opID, corporationID: CORP, staging: { solarSystemID: SYSTEM_ID, beltID: BELT_ID }, attendees: {} });
  assert.equal(back.live, true, "the hull is back as soon as the hold ends");
  const newEntityID = back.ships[0].entityID;
  const newController = npcService.getControllerByEntityID(newEntityID);
  assert.ok(newController, "the new hull has a controller");
  // A shot on it: the attack feed fires under the corp id, and the hull leaves.
  scene.dynamicEntities.set(playerShip.itemID, playerShip);   // the player undocks
  newController.lastAggressedAtMs = typeof scene.getCurrentSimTimeMs === "function"
    ? scene.getCurrentSimTimeMs() : clock.scene;
  newController.lastAggressorID = playerShip.itemID;
  danger.pollSystem(SYSTEM_ID);
  assert.equal(attacks.length, 1, "one attack emitted");
  assert.equal(attacks[0].factionID, CORP_DANGER_FACTION_BASE + CORP, "the red is the corp's own id");
  assert.notEqual(attacks[0].factionID, FACTION, "a corp event never paints the faction red");
  assert.equal(danger.isHeld(MEMBER, SYSTEM_ID), true, "a shot always leaves, in any security");

  // The player leaves: the hold lifts. A corpor hull is only drawn for an
  // observer, so the member works virtually at once and is drawn again for the
  // next player who comes (the hold never became a lost visit).
  clock.wall += 1000;
  clock.scene += 1000;
  scene.sessions.clear();
  scene.dynamicEntities.delete(playerShip.itemID);   // the player leaves space too
  livingPilotEvents.emitPlayerEvent("playerLeftSystem", playerShip, SYSTEM_ID, clock.scene);
  assert.equal(danger.isHeld(MEMBER, SYSTEM_ID), false, "the hold is released by the player leaving");
  squads.wake();
  clock.wall += 5000;
  clock.scene += 5000;
  squads.poll();
  assert.equal(squads.hasIdleHull(MEMBER), false, "nobody watching: virtual, no hull");
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  clock.wall += 5000;
  clock.scene += 5000;
  squads.poll();
  assert.equal(squads.hasIdleHull(MEMBER), true, "the hull is drawn again when a player is back");
});

test("the virtual danger pick: red skipped, all-red waits, 2 h all-red mines the least-attacked", () => {
  const { createDangerMap, ALL_RED_MINE_MS, RED_MS } = require("../src/_secondary/livingDangerMap");
  const { createPlayerCorpDanger, CORP_DANGER_FACTION_BASE } = require("../src/_secondary/playerCorporations/playerCorpDanger");
  const now = 1_800_000_000_000;
  const map = createDangerMap({ now: () => now, log: () => false });
  const danger = createPlayerCorpDanger({
    getScene: () => null, getCorporationRecord: () => ({ warFactionID: 0 }), isLawful: () => false,
    on: () => () => {}, emitAttack: () => true, controllerOf: () => null, isFactionHostile: () => false,
    log: { info: () => {}, warn: () => {} }, pilot: () => {}, dangerMap: map, now: () => now,
  });
  const corpID = CORP_DANGER_FACTION_BASE + CORP;
  // One red: skipped, the green is picked.
  map.onAttack({ factionID: corpID, systemID: SYSTEM_ID, attackerCharacterID: PLAYER, atMs: now });
  assert.deepEqual(danger.pickMining({ corporationID: CORP, candidates: [SYSTEM_ID, OTHER_SYSTEM], nowMs: now }),
    { mode: "go", systemID: OTHER_SYSTEM });
  // Every candidate red: wait until the earliest expiry.
  map.onAttack({ factionID: corpID, systemID: OTHER_SYSTEM, attackerCharacterID: PLAYER, atMs: now });
  const waiting = danger.pickMining({ corporationID: CORP, candidates: [SYSTEM_ID, OTHER_SYSTEM], nowMs: now });
  assert.equal(waiting.mode, "wait");
  assert.ok(waiting.untilMs > now, "it waits for an expiry");
  // Red continuously for over 2 h: mine the least-recently-attacked.
  const corp2 = CORP + 1;
  const corp2ID = CORP_DANGER_FACTION_BASE + corp2;
  const since = now - ALL_RED_MINE_MS - 60_000;
  for (let at = since; at <= now; at += RED_MS - 60_000) {
    map.onAttack({ factionID: corp2ID, systemID: SYSTEM_ID, attackerCharacterID: PLAYER, atMs: at });
  }
  for (let at = since; at <= now - 10 * 60_000; at += RED_MS - 60_000) {
    map.onAttack({ factionID: corp2ID, systemID: OTHER_SYSTEM, attackerCharacterID: PLAYER, atMs: at });
  }
  // Keep B's red alive but older than A's last attack, so the fallback pick is B.
  map.onAttack({ factionID: corp2ID, systemID: OTHER_SYSTEM, attackerCharacterID: PLAYER, atMs: now - 10 * 60_000 });
  const pick = danger.pickMining({ corporationID: corp2, candidates: [SYSTEM_ID, OTHER_SYSTEM], nowMs: now });
  assert.equal(pick.mode, "allRedMine", "past the 2 h cap it mines one anyway");
  assert.equal(pick.systemID, OTHER_SYSTEM, "the least-recently-attacked one");
});
