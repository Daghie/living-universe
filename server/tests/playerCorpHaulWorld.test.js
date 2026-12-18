"use strict";

// b34 corp hauling in view, WORLD row: a corp hauler on a courier trip between
// two real joined LU systems is drawn as a real hull when a player is in the
// system its clock says it is in, and is gone again when the player leaves; a
// restarted presence (memory lost) draws one hull, not two. Real pieces: scene
// (space.ensureScene), static gates and stations (worldData), the npc service,
// npcCatalogRegistry rows, createHaulPresence, buildHaulHulls. Faked: the trip
// list (one trip) and the route (the two systems). Needs the world data
// (reference). Single world file: EVEJS_TEST_WORLD=1, no server boot.
// NOT RUN when written (23 Nov): the fixture is unverified; a fixture red is
// not a product red until it fails the same way against the engine alone.
//
// What this row does NOT prove: the slice maths and hand-over rules (fast rows
// in playerCorpHaulTrips / playerCorpHaulPresence) and that cargo, pay and
// arrival are untouched (nothing here writes a row; couriers' own rows).
// It must FAIL on the old code: there is no playerCorpHaulPresence on 8497d2505.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? false : linked.reason;

const CORP = 98000701;
const MEMBER = 2129700001;
const PLAYER = 99090701;
const BADGER = 648;

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("b34-haul-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

test("a corp hauler on its trip is a real hull for a player in the system, and leaves with him", { skip }, (t) => {
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const registry = require("../src/space/npc/governance/npcCatalogRegistry");
  const npc = require("../src/modApi").npcService;
  const { createHaulPresence } = require("../src/_secondary/playerCorporations/playerCorpHaulPresence");
  const { buildHaulHulls } = require("../src/_secondary/playerCorporations/playerCorpHaulWiring");
  const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");

  // Two joined systems that both have a station: the trip's origin and destination.
  let origin = 0;
  let destination = 0;
  for (const system of worldData.getSolarSystems()) {
    const id = Number(system.solarSystemID);
    if (!id || (worldData.getStationsForSystem(id) || []).length === 0) continue;
    const gate = (worldData.getStargatesForSystem(id) || []).find((candidate) => (worldData.getStationsForSystem(Number(candidate.destinationSolarSystemID)) || []).length > 0);
    if (gate) { origin = id; destination = Number(gate.destinationSolarSystemID); break; }
  }
  assert.ok(origin && destination, "the world data has two joined systems with stations");

  const scene = space.ensureScene(origin);
  const startedAtMs = 1_800_000_000_000;
  let nowMs = startedAtMs + 20_000; // 20 s into the origin slice
  const trip = {
    key: "courier:1", kind: "courier", corporationID: CORP, characterID: MEMBER, hullID: "h-1", hullTypeID: BADGER, name: "World Hauler",
    fromSystemID: origin, toSystemID: destination, startedAtMs, arriveAtMs: startedAtMs + TRIP_BASE_MS + TRIP_PER_JUMP_MS,
  };
  const getScene = (systemID) => (systemID === origin ? scene : null);

  function presence() {
    const built = buildHaulHulls({ engine: { worldData }, core: { npcCatalogRegistry: registry }, npc, getScene, typeName: () => "Badger" });
    assert.ok(built, "the engine side builds with the real registry");
    return createHaulPresence({
      listTrips: () => [trip],
      routeOf: () => [origin, destination],
      getScene,
      anchorsFor: built.anchorsFor,
      hulls: built.hulls,
      now: () => nowMs,
      setRepeating: () => ({ fake: true }),
      clearRepeating: () => {},
    });
  }
  const first = presence();
  t.after(() => {
    first.stop();
    scene.sessions.delete(PLAYER);
    registry.unregisterRuntimeNpcRowSource("playerCorpHaulHulls");
  });

  first.poll();
  assert.equal(first.isLive(MEMBER), false, "nobody in the system: no hull");

  scene.sessions.set(PLAYER, { characterID: PLAYER });
  first.poll();
  assert.equal(first.isLive(MEMBER), true, "a player in the system: the hauler is drawn");
  const hulls = [...scene.dynamicEntities.values()].filter((entity) => entity && entity.nativeNpc === true && Number(entity.typeID || entity.shipTypeID) === BADGER);
  assert.equal(hulls.length, 1, "one real native hull of the member's hull type");
  const entityID = hulls[0].itemID;
  first.poll();
  assert.equal([...scene.dynamicEntities.values()].filter((entity) => entity && entity.itemID === entityID).length, 1, "a second poll adds nothing");

  scene.sessions.delete(PLAYER);
  first.poll();
  assert.equal(first.isLive(MEMBER), false);
  assert.equal(scene.getEntityByID(entityID), null, "the hull is gone from the scene");

  // A restart (memory lost) with a player present: one hull.
  const second = presence();
  t.after(() => second.stop());
  scene.sessions.set(PLAYER, { characterID: PLAYER });
  nowMs += 5000;
  second.poll();
  second.poll();
  assert.equal(second.isLive(MEMBER), true);
  assert.equal([...scene.dynamicEntities.values()].filter((entity) => entity && entity.nativeNpc === true && Number(entity.typeID || entity.shipTypeID) === BADGER).length, 1, "one hull after a restart");
});
