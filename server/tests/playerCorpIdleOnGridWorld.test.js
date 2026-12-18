"use strict";

// b33 corp mining in view, WORLD row: a corp miner whose last window mined a
// real LU belt flies there as a real hull when a player is in the system, the
// real mining engine (miningNpcOperations) owns the hull, and it is gone again
// when the player leaves; a restarted presence/squads pair (memory lost) puts
// no second hull out. Real pieces: scene (space.ensureScene), belt data, the
// engine's spawn/collect/destroy, npcCatalogRegistry rows, createOpSquads,
// createIdlePresence. Faked: the member store (one member row). Needs the world
// data (reference). Single world file: EVEJS_TEST_WORLD=1, no server boot.
// NOT RUN when written (23 Nov): the fixture is unverified; a fixture red is
// not a product red until it fails the same way against the engine alone.
//
// What this row does NOT prove: ore yield maths (the engine's own cycles are
// the hired crews' and ops' proven path) and the settle pay (fast rows in
// playerCorpSimulation.test.js: on-grid ore + virtual remainder, restart pays
// once). It must FAIL on the old code: there is no deps.idle on 12d831d18, so
// createOpSquads never spawns an idle hull (the first assert after the player
// arrives).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;

const SYSTEM_ID = 30005304;
const BELT_ID = 40335396;
const CORP = 98000601;
const MEMBER = 2129600001;
const PLAYER = 99090101;

// Optional-call helper: on code without idle squads (12d831d18) the missing API must fail as an
// assertion about the hull, not as a TypeError.
const hasHull = (squads, characterID) => typeof squads.hasIdleHull === "function" && squads.hasIdleHull(characterID);

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("b33-idle-on-grid-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

test("a corp miner flies its belt as a real hull for a player in the system, and leaves with him", { skip }, (t) => {
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const engine = require("../src/services/mining/miningNpcOperations");
  const doctrineAuthoring = require("../src/space/npc/governance/doctrineAuthoring");
  const registry = require("../src/space/npc/governance/npcCatalogRegistry");
  const { createOpSquads, ROW_SOURCE_KEY } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");
  const { createIdlePresence } = require("../src/_secondary/playerCorporations/playerCorpIdlePresence");

  assert.ok(worldData.getAsteroidBeltsForSystem(SYSTEM_ID).some((row) => row.itemID === BELT_ID), "the belt exists in the world data");
  const scene = space.ensureScene(SYSTEM_ID);
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  assert.ok(scene.getEntityByID(BELT_ID), "the belt is in the scene");

  const venture = doctrineAuthoring.defineDoctrine({
    doctrineID: `player_corp_career_${CORP}_miner_1_f951`, role: "miner", equipmentBand: "standard",
    hull: "Venture", modules: ["Miner I x2"],
  });
  const shipTypeID = venture.shipTypeID;
  const member = { characterID: MEMBER, corporationID: CORP, state: "active", pilot: { characterName: "World Idle Miner" } };
  const row = { characterID: MEMBER, serial: 1, pending: null, lastWindow: { activity: "mining", systemID: SYSTEM_ID, beltID: BELT_ID, shipTypeID, lost: false } };
  let nowMs = 1_800_000_000_000;

  function pair() {
    const presence = createIdlePresence({
      store: { listMembers: () => [member], getSimulation: () => row },
      getScene: (systemID) => (systemID === SYSTEM_ID ? scene : null),
      now: () => nowMs,
    });
    const squads = createOpSquads({
      ladders: { isAvailable: () => true, listHullDoctrines: () => [{ doctrine: venture, careerRole: "miner" }] },
      miningOps: engine,
      doctrineAuthoring,
      registry,
      getScene: (systemID) => (systemID === SYSTEM_ID ? scene : null),
      getCorporationRecord: () => ({ allianceID: 0, ceoID: 1 }),
      idle: presence,
      setRepeating: () => ({ fake: true }),
      clearRepeating: () => {},
      now: () => nowMs,
    });
    presence.setLive((characterID) => hasHull(squads, characterID));
    presence.setRelease((characterID) => { if (typeof squads.releaseMember === "function") squads.releaseMember(characterID); });
    return { presence, squads };
  }
  const first = pair();
  t.after(() => {
    first.squads.stop();
    scene.sessions.delete(PLAYER);
    registry.unregisterRuntimeNpcRowSource(ROW_SOURCE_KEY);
  });
  if (typeof first.squads.wake === "function") first.squads.wake();

  // Nobody in the system: the member works virtually, no hull.
  first.squads.poll();
  assert.equal(hasHull(first.squads, MEMBER), false, "nobody watching: no hull");

  // A player arrives: the member's own hull flies at the belt, owned by the engine.
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  first.squads.poll();
  assert.equal(hasHull(first.squads, MEMBER), true, "a player in the system: the member's hull is on grid");
  nowMs += 5000;
  first.squads.poll();
  const opID = `${CORP}-idle-${SYSTEM_ID}`;
  const described = first.squads.describe({ opID, corporationID: CORP, staging: { solarSystemID: SYSTEM_ID, beltID: BELT_ID }, attendees: {} });
  assert.equal(described.live, true);
  assert.equal(described.ships.length, 1);
  assert.equal(described.ships[0].characterID, MEMBER);
  const hull = scene.getEntityByID(described.ships[0].entityID);
  assert.ok(hull, "the hull is a real entity in the scene");
  assert.equal(hull.nativeNpc, true, "an engine-owned native hull");
  assert.equal(Number(hull.typeID || hull.shipTypeID), shipTypeID, "the member's own hull type");
  assert.equal(first.presence.take(MEMBER, 1).ms, 5000, "5 s of a live hull counted, once");

  // The player leaves: the hull is gone and no engine fleet is left for this op.
  scene.sessions.delete(PLAYER);
  first.squads.poll();
  assert.equal(hasHull(first.squads, MEMBER), false, "nobody watching: the hull is removed");
  assert.equal(scene.getEntityByID(described.ships[0].entityID), null, "the entity is gone from the scene");

  // A restart (memory lost) with a player present: exactly one hull, not two.
  const second = pair();
  if (typeof second.squads.wake === "function") second.squads.wake();
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  t.after(() => second.squads.stop());
  second.squads.poll();
  assert.equal(hasHull(second.squads, MEMBER), true);
  second.squads.poll();
  const again = second.squads.describe({ opID, corporationID: CORP, staging: { solarSystemID: SYSTEM_ID, beltID: BELT_ID }, attendees: {} });
  assert.equal(again.ships.length, 1, "one hull per member after a restart");
});
