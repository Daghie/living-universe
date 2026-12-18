"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("expedition paths use the target map while ordinary industry remains in its own highsec", { skip }, () => {
  const world = require("../src/space/worldData");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const empire = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(world);
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
  const authority = corridors.forWorld(world, { getStationFactionID: () => 0 });
  for (const corridor of authority.corridors) for (const row of corridor.admitted) for (const entry of row.entries) {
    const route = permission.plan(world, entry.factionID, entry.entrySystemID, row.systemID);
    assert.ok(route, `${row.systemName} has an expedition path`);
    assert.equal(route[0], entry.entrySystemID); assert.equal(route.at(-1), row.systemID);
    assert.equal(empire.allows(entry.factionID, { systemIDs: route }), false);
    for (let i = 1; i < route.length; i++) assert.ok(authority.graph.get(route[i - 1]).includes(route[i]));
    const flight = { lowsecExpedition: { ownerID: "trip", status: "outbound", systemIDs: route },
      missionJourney: { ownerID: "trip" } };
    assert.equal(permission.permits(flight, route, world), true);
    assert.equal(permission.permits(flight, [...route].reverse(), world), true);
    flight.missionJourney.ownerID = "other";
    assert.equal(permission.permits(flight, route, world), false);
  }
  assert.equal(permission.plan(world, 500003, 30000142, 30001721), null, "foreign highsec is no home base");
  assert.equal(permission.plan(world, 500003, 30000142, 30001447), null);
});

test("every supported ore variant retains every refining output from the target data", { skip }, () => {
  const goods = require("../src/space/npc/ambientTraffic/lowsecMiningGoods.json");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const reprocessing = require("../src/services/reprocessing/reprocessingStaticData");
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyReprocessing");
  let count = 0;
  for (const good of goods.filter(g => g.category === "ore")) {
    assert.equal(catalog.getGood(good.typeID).name, good.name);
    if (good.oreReserveYield) {
      assert.equal(good.oreReserveYield.portionSize, reprocessing.getReprocessingProfile(good.typeID).portionSize);
      assert.deepEqual(good.oreReserveYield.materials, reprocessing.getTypeMaterials(good.typeID)
        .filter(m => ["Isogen", "Nocxium", "Zydrine", "Megacyte", "Morphite"].includes(catalog.getGood(m.materialTypeID)?.name)),
        `${good.name}: target uses real rare-mineral yields`);
    }
    const portion = stage.describeOrePortion(reprocessing, good.typeID, 0.5);
    assert.ok(portion, good.name);
    for (const material of reprocessing.getTypeMaterials(good.typeID)) {
      assert.ok(catalog.getGood(material.materialTypeID), `${good.name}: ${material.materialTypeID}`);
      assert.equal(portion.perPortion.get(material.materialTypeID), material.quantity * 0.5);
    }
    count++;
  }
  // Owner request, 2026-10-02: retain all three Mercoxit grades and Morphite.
  assert.equal(count, 123);
  assert.deepEqual(goods.filter(g => g.name.startsWith("Mercoxit")).map(g => g.name),
    ["Mercoxit", "Mercoxit II-Grade", "Mercoxit III-Grade"]);
});

test("all four empires can reach finite lowsec and nullsec moon belts with one bounded search per origin", { skip }, t => {
  const world = require("../src/space/worldData");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world);
  const rights = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(world);
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
  const reach = require("../src/space/npc/ambientTraffic/territoryReach");
  const moon = require("../src/_secondary/moonBeltPolicy");
  const originalReach = reach.reach; let searches = 0;
  t.mock.method(reach, "reach", (...args) => { searches++; return originalReach(...args); });
  const receipts = [];
  for (const factionID of [500001, 500002, 500003, 500004]) {
    // Jita is not an audited empire entry in this map. Use the reviewed
    // corridor origins rather than granting a familiar market hub permission.
    const home = corridors.corridors.flatMap(c => c.admitted).flatMap(row => row.entries)
      .find(entry => entry.factionID === factionID)?.entrySystemID;
    assert.equal(rights.permits(factionID, home), true);
    const counts = { lowsec: 0, nullsec: 0 }, samples = {};
    for (const system of world.getSolarSystems()) {
      const target = system.solarSystemID, band = corridors.classify(target);
      const path = permission.plan(world, factionID, home, target, 32, 45510);
      if (!path) continue;
      assert.ok(path.length <= 33);
      for (let i = 0; i < path.length; i++) {
        assert.equal(corridors.excludes(path[i]), false);
        if (corridors.classify(path[i]) === "highsec") assert.equal(rights.permits(factionID, path[i]), true);
        if (i) assert.ok(corridors.graph.get(path[i - 1]).includes(path[i]));
      }
      if (!Object.hasOwn(counts, band) || !world.getAsteroidBeltsForSystem(target).some(belt => moon.occupied(Number(belt.itemID), band))) continue;
      counts[band]++;
      samples[band] ||= [...path];
    }
    assert.ok(counts.lowsec > 0 && counts.nullsec > 0, JSON.stringify({ factionID, counts }));
    const target = samples.nullsec.at(-1);
    assert.equal(permission.plan(world, factionID, home, target, 32, 1229), null, "ordinary deep-ore travel remains refused");
    const immutable = permission.plan(world, factionID, home, target, 32, 45510); immutable.pop();
    assert.deepEqual(permission.plan(world, factionID, home, target, 32, 46312), samples.nullsec, "grades share route rights without mutable cache answers");
    receipts.push({ factionID, home, occupiedReachableSystems: counts, samples });
  }
  assert.equal(searches, 4, "thousands of targets share four bounded origin searches");
  assert.equal(permission.MAX_CACHED_REACHES, 64);
  t.diagnostic(JSON.stringify({ searches, receipts }));
});

test("moon rocks share a persisted depletion record with virtual mining and never refill when seeded again", { skip }, () => {
  const policy = require("../src/services/mining/lowsecResourcePolicy");
  const service = require("../src/services/dungeon/dungeonUniverseSiteService");
  const mining = require("../src/services/mining/miningRuntimeState");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const family = policy.MOON_FAMILIES[0];
  const template = policy.buildMoonOreTemplate(family);
  const instance = { instanceID: 81234, templateID: template.templateID, solarSystemID: 30001721,
    metadata: { siteID: 91234 }, spawnState: {} };
  const anchor = { itemID: 91234, position: { x: 1000000, y: 0, z: 0 } };
  const rocks = service._testing.buildMiningRockEntities(instance, anchor, template.populationHints);
  assert.equal(rocks.length, 16);
  assert.ok(rocks.every(r => r.lowsecPersistentMiningRock && mining.shouldPersistMineableState(r)));
  resources.seed(instance.solarSystemID, { rocks });
  const rock = rocks[0], before = mining.readPersistedSystemEntities(instance.solarSystemID)[rock.itemID];
  const request = { transactionID: "lowsec-world-test", eventID: "expedition", systemID: instance.solarSystemID,
    beltID: rock.beltID, allocations: [{ entityID: rock.itemID, requestedQuantity: 10 }] };
  const options = { nowMs: 1000, isSystemSceneLoaded: () => false };
  assert.equal(mining.applyPersistedMiningBatch(request, options).success, true);
  assert.equal(mining.applyPersistedMiningBatch(request, options).idempotent, true);
  resources.seed(instance.solarSystemID, { rocks });
  assert.equal(mining.readPersistedSystemEntities(instance.solarSystemID)[rock.itemID].remainingQuantity, before.remainingQuantity - 10);
  assert.equal(mining.readPersistedSystemEntities(instance.solarSystemID)[rock.itemID].siteInstanceID, instance.instanceID);
  // A slot gets fresh deposits only when a new lifecycle instance owns it.
  const replacement = { ...instance, instanceID: instance.instanceID + 1 };
  const replacementRocks = service._testing.buildMiningRockEntities(replacement, anchor, template.populationHints);
  assert.equal(replacementRocks[0].itemID, rock.itemID);
  resources.seed(instance.solarSystemID, { instanceID: replacement.instanceID, rocks: replacementRocks });
  const renewed = mining.readPersistedSystemEntities(instance.solarSystemID)[rock.itemID];
  assert.equal(renewed.siteInstanceID, replacement.instanceID);
  assert.equal(renewed.remainingQuantity, replacementRocks[0].miningRemainingQuantity);
  assert.equal(mining.applyPersistedMiningBatch({ ...request, transactionID: "replacement-trip" }, options).success, true);
  resources.seed(instance.solarSystemID, { instanceID: replacement.instanceID, rocks: replacementRocks });
  assert.equal(mining.readPersistedSystemEntities(instance.solarSystemID)[rock.itemID].remainingQuantity, renewed.remainingQuantity - 10);
});

test("ordinary ore-site rocks also retain depletion when revisited by pirate miners", { skip }, () => {
  const policy = require("../src/services/mining/lowsecResourcePolicy");
  const service = require("../src/services/dungeon/dungeonUniverseSiteService");
  const mining = require("../src/services/mining/miningRuntimeState");
  const resources = require("../src/services/mining/lowsecAnomalyResources");
  const hints = policy.buildMoonOreTemplate(policy.MOON_FAMILIES[0]).populationHints;
  const instance = { instanceID: 81236, templateID: "ore-test", siteFamily: "ore", solarSystemID: 30001001,
    runtimeFlags: { universeSeeded: true }, metadata: { siteID: 91236 }, spawnState: {} };
  const rocks = service._testing.buildMiningRockEntities(instance,
    { itemID: 91236, position: { x: 1000000, y: 0, z: 0 } }, hints);
  assert.ok(rocks.every(r => r.lowsecPersistentMiningRock && mining.shouldPersistMineableState(r)));
  resources.seed(instance.solarSystemID, { instanceID: instance.instanceID, rocks });
  const rock = rocks[0];
  assert.equal(mining.applyPersistedMiningBatch({ transactionID: "pirate-ore-site", eventID: "pirate-trip", systemID: instance.solarSystemID,
    beltID: rock.beltID, allocations: [{ entityID: rock.itemID, requestedQuantity: 10 }] },
  { nowMs: 1000, isSystemSceneLoaded: () => false }).success, true);
  resources.seed(instance.solarSystemID, { instanceID: instance.instanceID, rocks });
  assert.equal(mining.readPersistedSystemEntities(instance.solarSystemID)[rock.itemID].remainingQuantity,
    rock.miningRemainingQuantity - 10);
});
