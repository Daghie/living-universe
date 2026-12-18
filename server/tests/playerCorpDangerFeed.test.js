"use strict";

require("./helpers/testEnv")();

// 73: the member-hull attack feed, entered through the presence seam (the same
// 5 s poll the drawn hulls use). A shot on a corp member hull goes through
// calls.emitAttack (never calls.report: no LU force answers a player corp),
// so the shared danger map turns red for the corp's own synthetic id only.
// Rows: red for the corp id; expiry; no standing/war leak; a corp event never
// paints a faction red. RED on the base presence: it has no dangerPoll dep, so
// no shot is ever seen (the map stays green).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createCalls } = require(path.join(__dirname, "..", "src", "_secondary", "livingCombatPilots", "calls"));
const { createDangerMap, RED_MS } = require(path.join(__dirname, "..", "src", "_secondary", "livingDangerMap"));
const { createHaulPresence } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpHaulPresence"));
const { createPlayerCorpDanger, CORP_DANGER_FACTION_BASE } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpDanger"));
const { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS } = require(path.join(
  __dirname, "..", "src", "space", "npc", "ambientTraffic", "livingFlightEscape"));
const { createWorkerWarnings } = require(path.join(__dirname, "..", "src", "_secondary", "livingWorkerWarnings"));
const { createWorkerEscape } = require(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingWorkerEscape"));

const CORP = 98000731;
const MEMBER = 2129700001;
const PLAYER = 99090201;
const FACTION = 500003;
const OTHER_FACTION = 500004;
const SYSTEM = 30005304;

test("a shot on a member hull seen in the presence poll paints the system red for the corp id only, and expires", () => {
  const clock = { ms: 1_800_000_000_000 };
  const calls = createCalls({ now: () => clock.ms, log: { warn: () => {} } });
  const map = createDangerMap({ now: () => clock.ms, log: () => false });
  const unsubscribe = calls.onAttack.subscribe((event) => map.onAttack(event));
  const entities = new Map();
  let serial = 1000;
  const scene = {
    systemID: SYSTEM, dynamicEntities: entities, sessions: new Map(),
    getEntityByID: (id) => entities.get(Math.trunc(Number(id))) || null,
    getCurrentSimTimeMs: () => clock.ms,
  };
  const controller = { lastAggressedAtMs: clock.ms, lastAggressorID: 0 };
  serial += 1;
  const hull = { itemID: serial, systemID: SYSTEM, nativeNpc: true, operatorKind: "player_corp_haul",
    npcPilotCharacterID: MEMBER, corporationID: CORP, position: { x: 0, y: 0, z: 0 },
    hostileModuleState: new Map(), warFactionID: 0 };
  entities.set(hull.itemID, hull);
  serial += 1;
  const player = { itemID: serial, systemID: SYSTEM, corporationID: 111,
    session: { characterID: PLAYER, _space: { systemID: SYSTEM } }, position: { x: 1, y: 0, z: 0 } };
  entities.set(player.itemID, player);
  controller.lastAggressorID = player.itemID;
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  let reports = 0;
  const realReport = calls.report;
  calls.report = (...args) => { reports += 1; return realReport(...args); };

  const danger = createPlayerCorpDanger({
    getScene: (systemID) => (Math.trunc(Number(systemID)) === SYSTEM ? scene : null),
    getCorporationRecord: () => ({ warFactionID: FACTION }),
    isLawful: () => false,
    on: () => () => {},
    onAttack: (fn) => calls.onAttack.subscribe(fn),
    emitAttack: (event) => calls.emitAttack(event),
    controllerOf: (entityID) => (Math.trunc(Number(entityID)) === hull.itemID ? controller : null),
    isFactionHostile: () => false,
    sameGrid: () => true,
    log: { info: () => {}, warn: () => {} },
    pilot: () => {},
    now: () => clock.ms,
    thresholds: { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS },
    createWorkerWarnings,
    createWorkerEscape,
  });
  danger.setHullHooks({ shelterHull: () => true });
  const presence = createHaulPresence({
    listTrips: () => [{ key: "courier:test", kind: "courier", corporationID: CORP, characterID: MEMBER,
      hullID: "h", hullTypeID: 648, fromSystemID: SYSTEM, toSystemID: SYSTEM,
      startedAtMs: clock.ms, arriveAtMs: clock.ms + 60_000 }],
    routeOf: () => [SYSTEM],
    getScene: (systemID) => (Math.trunc(Number(systemID)) === SYSTEM ? scene : null),
    anchorsFor: () => ({ from: { x: 0, y: 0, z: 0 }, to: { x: 1000, y: 0, z: 0 } }),
    hulls: { spawn: () => 0, goto: () => {}, warpOff: () => {}, remove: () => {}, exists: () => true },
    held: (characterID, systemID) => danger.isHeld(characterID, systemID),
    dangerPoll: (systemID) => danger.pollSystem(systemID),
    enabled: () => true,
    now: () => clock.ms,
    setRepeating: () => ({}),
    clearRepeating: () => {},
  });
  try {
    presence.poll();
    const corpID = CORP_DANGER_FACTION_BASE + CORP;
    assert.equal(map.isRed(corpID, SYSTEM, clock.ms), true, "the corp's own id is red");
    assert.equal(map.isRed(FACTION, SYSTEM, clock.ms), false, "a corp event never paints the faction red");
    assert.equal(map.isRed(OTHER_FACTION, SYSTEM, clock.ms), false);
    assert.deepEqual(map.redSystemIDs(FACTION, clock.ms), []);
    assert.equal(map.stats().factions, 1, "one danger row, under the corp id");
    assert.equal(reports, 0, "calls.report is never used: no call, no filing");
    assert.equal(hull.warFactionID, 0, "the hull's entity identity is untouched (no standing/war leak)");
    // Expiry: the red is RED_MS long.
    assert.equal(map.isRed(corpID, SYSTEM, clock.ms + RED_MS - 1), true);
    assert.equal(map.isRed(corpID, SYSTEM, clock.ms + RED_MS + 1), false);
  } finally {
    calls.report = realReport;
    unsubscribe();
    danger.shutdown();
    calls.reset();
  }
});

test("the same attacker is throttled: a corp red is refreshed, never duplicated", () => {
  const clock = { ms: 1_800_000_000_000 };
  const calls = createCalls({ now: () => clock.ms, log: { warn: () => {} } });
  const map = createDangerMap({ now: () => clock.ms, log: () => false });
  const unsubscribe = calls.onAttack.subscribe((event) => map.onAttack(event));
  const corpID = CORP_DANGER_FACTION_BASE + CORP;
  const emitted = calls.emitAttack({ factionID: corpID, systemID: SYSTEM, attackerCharacterID: PLAYER, atMs: clock.ms });
  assert.equal(emitted, true);
  const again = calls.emitAttack({ factionID: corpID, systemID: SYSTEM, attackerCharacterID: PLAYER, atMs: clock.ms + 30_000 });
  assert.equal(again, false, "inside the 60 s throttle");
  assert.equal(map.redSystemIDs(corpID, clock.ms).length, 1);
  assert.equal(map.stats().factions, 1);
  unsubscribe();
  calls.reset();
});

test("73 fix3: a hull shot in system A is drawn normally in system B while the shooter stays in A", () => {
  const clock = { ms: 1_800_000_000_000 };
  const SYSTEM_B = 30005305;
  const PLAYER_B = 99090202;
  const map = createDangerMap({ now: () => clock.ms, log: () => false });
  const scenes = new Map();
  function makeScene(systemID) {
    const entities = new Map();
    const scene = {
      systemID, dynamicEntities: entities, sessions: new Map(),
      getEntityByID: (id) => entities.get(Math.trunc(Number(id))) || null,
      getCurrentSimTimeMs: () => clock.ms,
    };
    scenes.set(systemID, scene);
    return scene;
  }
  const sceneA = makeScene(SYSTEM);
  const sceneB = makeScene(SYSTEM_B);
  sceneA.sessions.set(PLAYER, { characterID: PLAYER });     // the shooter watches A
  sceneB.sessions.set(PLAYER_B, { characterID: PLAYER_B }); // a second player watches B
  let serial = 1000;
  serial += 1;
  const hull = { itemID: serial, systemID: SYSTEM, nativeNpc: true, operatorKind: "player_corp_haul",
    npcPilotCharacterID: MEMBER, corporationID: CORP, position: { x: 0, y: 0, z: 0 },
    hostileModuleState: new Map(), warFactionID: 0 };
  sceneA.dynamicEntities.set(hull.itemID, hull);
  serial += 1;
  const player = { itemID: serial, systemID: SYSTEM, corporationID: 111,
    session: { characterID: PLAYER, _space: { systemID: SYSTEM } }, position: { x: 1, y: 0, z: 0 } };
  sceneA.dynamicEntities.set(player.itemID, player);
  const controller = { lastAggressedAtMs: 0, lastAggressorID: player.itemID };
  const danger = createPlayerCorpDanger({
    getScene: (systemID) => scenes.get(Math.trunc(Number(systemID))) || null,
    getCorporationRecord: () => ({ warFactionID: FACTION }),
    isLawful: () => false,
    on: () => () => {},
    onAttack: () => () => {},
    emitAttack: () => true,
    controllerOf: (entityID) => (Math.trunc(Number(entityID)) === hull.itemID ? controller : null),
    isFactionHostile: () => false,
    sameGrid: () => true,
    log: { info: () => {}, warn: () => {} },
    pilot: () => {},
    dangerMap: map,
    now: () => clock.ms,
    thresholds: { WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS },
    createWorkerWarnings,
    createWorkerEscape,
  });
  const spawned = [];
  const warped = [];
  let nextEntity = 7000;
  // The trip's own clock: fixed at the start, it never slides with `now`.
  const tripStart = clock.ms;
  const presence = createHaulPresence({
    listTrips: () => [{ key: "courier:fix3", kind: "courier", corporationID: CORP, characterID: MEMBER,
      hullID: "h", hullTypeID: 648, fromSystemID: SYSTEM, toSystemID: SYSTEM_B,
      startedAtMs: tripStart, arriveAtMs: tripStart + 180_000 }],
    routeOf: () => [SYSTEM, SYSTEM_B],
    getScene: (systemID) => scenes.get(Math.trunc(Number(systemID))) || null,
    anchorsFor: () => ({ from: { x: 0, y: 0, z: 0 }, to: { x: 1000, y: 0, z: 0 } }),
    hulls: {
      spawn: (request) => { spawned.push(request.systemID); return (nextEntity += 1); },
      goto: () => {},
      warpOff: (entityID) => { warped.push(entityID); },
      remove: () => {},
      exists: () => true,
    },
    held: (characterID, systemID) => danger.isHeld(characterID, systemID),
    dangerPoll: (systemID) => danger.pollSystem(systemID),
    enabled: () => true,
    now: () => clock.ms,
    setRepeating: () => ({}),
    clearRepeating: () => {},
  });
  // The real seam: the danger path shelters through the presence.
  danger.setHullHooks({ shelterHull: (facade) => presence.shelter(facade.characterID) });
  try {
    // The trip starts in A: the hull is drawn there.
    presence.poll();
    assert.deepEqual(spawned, [SYSTEM], "the hull is drawn in A");
    // The shooter shoots it; the next 5 s poll sees the shot and shelters it.
    controller.lastAggressedAtMs = clock.ms;
    clock.ms += 5000;
    presence.poll();
    assert.equal(danger.isHeld(MEMBER, SYSTEM), true, "the hold is in A");
    assert.equal(danger.isHeld(MEMBER, SYSTEM_B), false, "and nowhere else");
    assert.equal(presence.isLive(MEMBER), false, "the hull was warped off in A");
    assert.deepEqual(warped, [7001], "the A picture left by warp-off");
    assert.deepEqual(spawned, [SYSTEM], "held in A: the hull is not drawn again there");
    // The trip moves on to B while the shooter stays in space in A: the
    // member is drawn normally there (hidden only where it fled from).
    clock.ms += 120_000;   // 125 s in: the B slice of the trip (120..180 s)
    presence.poll();
    assert.equal(danger.isHeld(MEMBER, SYSTEM), true, "the shooter is still in space in A");
    assert.deepEqual(spawned.slice(1), [SYSTEM_B], "drawn normally in B while the shooter stays in A");
    assert.equal(presence.isLive(MEMBER), true, "the B picture is live");
  } finally {
    danger.shutdown();
  }
});
