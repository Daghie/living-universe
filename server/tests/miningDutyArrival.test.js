require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");

test("a mining warp lands within laser range of the belt's rocks", () => {
  const systemID = 30000140;
  const belt = { itemID: 40000001, kind: "asteroidBelt", radius: 50000,
    position: { x: 1000000, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
  const rock = { itemID: 40000002, kind: "asteroid", beltID: belt.itemID, radius: 100,
    position: { x: 1000000, y: 0, z: 0 } };
  const ship = { itemID: 90000001, kind: "ship", nativeNpc: true, radius: 100,
    position: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map(), lockedTargets: new Map() };
  const scene = { systemID, sessions: new Map([[1, {}]]), staticEntities: [belt, rock],
    dynamicEntities: new Map([[ship.itemID, ship]]), getCurrentSimTimeMs: () => 10000,
    getEntityByID: id => [belt, rock, ship].find(row => row.itemID === id),
    getSortedPendingTargetLocks: () => [] };
  const space = { scenes: new Map([[systemID, scene]]) };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    log: { warn() {}, info() {}, debug() {} },
    livingEconomyRuntime: { getStatus: () => ({}) },
    miningRuntimeState: { getMineableState: () => ({ remainingQuantity: 1000, yieldKind: "ore" }) } });
  const actor = world.actor("miner", { role: "miner", liveEntityID: ship.itemID });
  const flight = world.flight("arrival", [actor], { currentSystemID: systemID,
    materialized: true, entityIDs: [ship.itemID], leadEntityID: ship.itemID,
    phase: "station_departure", nextTransitionAtMs: 1,
    poweredUndock: { startedAtMs: 1, origin: { x: -10000, y: 0, z: 0 }, clearanceMeters: 1000 },
    miningManifest: { beltID: belt.itemID } });
  world.installUniverse({ runtime, actors: [actor], flights: [flight] });
  runtime.machines.tickPhysical(space, { kind: "duty", systemID, dutyAnchorID: belt.itemID }, flight, 10000);
  assert.equal(flight.phase, "aligning");
  const landing = flight.warpPlan.orders[0].destinationPoint;
  const distance = Math.hypot(landing.x - rock.position.x, landing.y - rock.position.y, landing.z - rock.position.z);
  assert.ok(distance <= 10000, `miner lands ${distance} m from the rock`);
});

for (const family of ["miner", "escort", "pirate"]) {
  test(`${family} mission warp reaches the belt instead of its bounding sphere`, () => {
    const systemID = 30000140, now = 10000;
    const belt = { itemID: 40000001, kind: "asteroidBelt", radius: 50000,
      position: { x: 1000000, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 } };
    const rock = { itemID: 40000002, beltID: belt.itemID, radius: 100,
      position: { x: 1020000, y: 0, z: 0 } };
    const ship = { itemID: 90000001, kind: "ship", nativeNpc: true, radius: 100,
      position: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map(), lockedTargets: new Map() };
    const scene = { systemID, sessions: new Map([[1, {}]]), staticEntities: [belt, rock],
      dynamicEntities: new Map([[ship.itemID, ship]]), getCurrentSimTimeMs: () => now,
      getEntityByID: id => [belt, rock, ship].find(e => e.itemID === id), getSortedPendingTargetLocks: () => [] };
    const space = { scenes: new Map([[systemID, scene]]) };
    const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
      worldData: { ...require("../src/space/worldData"), getStaticSceneForSystem: () => [belt] },
      log: { warn() {}, info() {}, debug() {} }, livingEconomyRuntime: { getStatus: () => ({}) },
      miningRuntimeState: { getMineableState: () => ({ remainingQuantity: 1000, yieldKind: "ore", yieldTypeID: 1 }) } });
    const actor = world.actor("traveller", { role: family, liveEntityID: ship.itemID });
    const flight = world.flight("mission-arrival", [actor], { family, currentSystemID: systemID,
      materialized: true, entityIDs: [ship.itemID], leadEntityID: ship.itemID,
      phase: "mission_travel", nextTransitionAtMs: now,
      lowsecExpedition: family === "pirate" ? null : { typeID: 1, site: { anchorID: belt.itemID, resourceFamily: "ore" } },
      missionJourney: { status: "outbound", stage: "travel", cursor: 0, systemIDs: [systemID],
        destination: { systemID, anchorID: belt.itemID }, casualties: [], hulls: {}, dueAtMs: now + 60000 } });
    world.installUniverse({ runtime, actors: [actor], flights: [flight] });
    runtime.journeys.tick(space, flight, now);
    assert.ok(!flight.lastError, flight.lastError);
    assert.ok(flight.warpPlan, "mission must issue a physical warp");
    const point = flight.warpPlan.orders[0].destinationPoint;
    const target = family === "pirate" ? belt : rock;
    const distance = Math.hypot(point.x - target.position.x, point.y - target.position.y, point.z - target.position.z);
    assert.ok(distance < 10000, `${family} lands ${distance} m from its working target`);
  });
}
