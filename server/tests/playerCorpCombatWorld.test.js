"use strict";

// b34 corp combat in view, WORLD row: a corp pilot whose last closed window is a
// ratting window is drawn as a real hull at a site (here a belt: the fixture
// system has no anomaly) when a player is in the system, and is gone again when
// the player leaves; a restarted presence (memory lost) draws one hull, not two.
// Real pieces: scene (space.ensureScene), worldData belts, the npc service,
// npcCatalogRegistry rows, createCombatPresence, buildCombatHulls. Faked: the
// pilot list (one pilot). Needs the world data (reference). Single world file:
// EVEJS_TEST_WORLD=1, no server boot. NOT RUN when written (23 Nov): the fixture
// is unverified; a fixture red is not a product red until it fails the same way
// against the engine alone (see NOTES-haul-world-row-fixture-20261123.md).
//
// What this row does NOT prove: the poll rules (fast rows in
// playerCorpCombatPresence) and that the window result is untouched (the
// presence has no write path to a row). It must FAIL on the old code: there is
// no playerCorpCombatPresence on 854b6c9d5.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;

const CORP = 98000801;
const MEMBER = 2129800001;
const PLAYER = 99090801;
const RIFTER = 587;

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("b34-combat-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

test("a ratting corp pilot is a real hull at a site for a player in the system, and leaves with him", { skip }, (t) => {
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const registry = require("../src/space/npc/governance/npcCatalogRegistry");
  const npc = require("../src/modApi").npcService;
  const { createCombatPresence, REFRESH_MS } = require("../src/_secondary/playerCorporations/playerCorpCombatPresence");
  const { buildCombatHulls } = require("../src/_secondary/playerCorporations/playerCorpCombatWiring");

  let systemID = 0;
  for (const system of worldData.getSolarSystems()) {
    const id = Number(system.solarSystemID);
    if (id && (worldData.getAsteroidBeltsForSystem(id) || []).some((belt) => belt && belt.position)) { systemID = id; break; }
  }
  assert.ok(systemID, "the world data has a system with a belt");

  const scene = space.ensureScene(systemID);
  let nowMs = 1_800_000_000_000;
  const getScene = (id) => (id === systemID ? scene : null);
  const pilots = [{ characterID: MEMBER, corporationID: CORP, name: "World Ratter", shipTypeID: RIFTER, systemID, serial: 3 }];

  function presence() {
    const built = buildCombatHulls({
      engine: { worldData, dungeonRuntime: { listActiveInstancesBySystem: () => [], getInstance: () => null } },
      core: { npcCatalogRegistry: registry },
      npc,
      getScene,
      typeName: () => "Rifter",
    });
    assert.ok(built, "the engine side builds with the real registry");
    return createCombatPresence({
      listRatters: () => pilots,
      stillRatting: () => true,
      getScene,
      siteFor: built.siteFor,
      hulls: built.hulls,
      now: () => nowMs,
      setRepeating: () => ({ fake: true }),
      clearRepeating: () => {},
    });
  }
  const riftersIn = () => [...scene.dynamicEntities.values()].filter((entity) => entity && entity.nativeNpc === true && Number(entity.typeID || entity.shipTypeID) === RIFTER);
  const first = presence();
  t.after(() => {
    first.stop();
    scene.sessions.delete(PLAYER);
    registry.unregisterRuntimeNpcRowSource("playerCorpCombatViewHulls");
  });

  first.poll();
  assert.equal(first.isLive(MEMBER), false, "nobody in the system: no hull");

  scene.sessions.set(PLAYER, { characterID: PLAYER });
  nowMs += 5000;
  first.poll();
  assert.equal(first.isLive(MEMBER), true, "a player in the system: the pilot is drawn");
  assert.equal(riftersIn().length, 1, "one real native hull of the member's hull type");
  const entityID = riftersIn()[0].itemID;
  first.poll();
  assert.equal(riftersIn().length, 1, "a second poll adds nothing");

  scene.sessions.delete(PLAYER);
  nowMs += 5000;
  first.poll();
  assert.equal(first.isLive(MEMBER), false);
  assert.equal(scene.getEntityByID(entityID), null, "the hull is gone from the scene");

  // A restart (memory lost) with a player present: one hull.
  const second = presence();
  t.after(() => second.stop());
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  nowMs += REFRESH_MS + 5000;
  second.poll();
  second.poll();
  assert.equal(second.isLive(MEMBER), true);
  assert.equal(riftersIn().length, 1, "one hull after a restart");
});
