"use strict";
// CPL RULING port-261108 gas-cloud-shrink (10 Nov): stock 261108.1 sets a gas cloud's radius from its
// remaining quantity (remaining x type radius / 10), so the surface recedes as it is harvested. LU's
// mining fleet approached every target to its 5 km mining distance, beyond a gas harvester's 1,500 m
// reach, and stopped there: the gas miner stalled. Real Jita-side scene, a real LU gas miner hull and
// fit, the real fleet tick and movement, no teleport.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const skip = world.available ? false : world.reason;

const SYSTEM = 30000140;
let NOW = 1_800_000_000_000;
let NEXT_CLOUD_ID = 9_870_000_000_001;

function fixture(t, { doctrineID, surfaceGapMeters, cloud: cloudOptions = null }) {
  NOW += 3_600_000;
  let simNow = NOW;
  t.mock.method(Date, "now", () => simNow);
  const space = require("../src/space/runtime");
  const npc = require("../src/space/npc/npcService");
  const ops = require("../src/services/mining/miningNpcOperations");
  const mining = require("../src/services/mining/miningRuntime");
  const miningState = require("../src/services/mining/miningRuntimeState");
  const types = require("../src/services/inventory/itemTypeRegistry");
  const { getLivingProfileID } = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const scene = space.ensureScene(SYSTEM);
  t.mock.method(scene, "getCurrentSimTimeMs", () => simNow);
  // open space 2,000 km off a planet, a fresh spot per fixture
  const planet = scene.staticEntities.find(entity => entity.kind === "planet");
  const offset = 2_000_000 + (NOW / 3_600_000 % 50) * 300_000;
  const origin = { x: planet.position.x + offset, y: planet.position.y + 2_000_000, z: planet.position.z };
  let target;
  if (cloudOptions) {
    const gas = types.resolveItemByTypeID(cloudOptions.typeID);
    if (!cloudOptions.ore) assert.equal(Number(gas.groupID), 711, "a harvestable cloud type");
    const remaining = cloudOptions.remaining;
    target = { kind: cloudOptions.ore ? "asteroid" : "gasCloud", itemID: NEXT_CLOUD_ID++, typeID: gas.typeID, groupID: gas.groupID,
      categoryID: gas.categoryID, slimTypeID: gas.typeID, ownerID: 1, itemName: gas.name, slimName: gas.name,
      miningYieldTypeID: gas.typeID, miningYieldKind: cloudOptions.ore ? "ore" : "gas", miningOriginalQuantity: cloudOptions.original,
      miningRemainingQuantity: remaining, miningUnitVolume: Number(gas.volume),
      position: { ...origin }, velocity: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
      radius: Math.max(1, remaining * Number(gas.radius || 1) / 10), staticVisibilityScope: "bubble" };
    assert.equal(scene.addStaticEntity(target), true, "the cloud joins the scene");
    delete scene._miningRuntimeState; // rebuild the scene cache with the new cloud
    const estimated = miningState.getMineableState(scene, target.itemID);
    assert.ok(estimated, "the cloud is mineable");
    // a partly harvested cloud: stock sizes it from what is left
    const set = miningState.updateMineableState(scene, target, { ...estimated,
      originalQuantity: cloudOptions.original, remainingQuantity: remaining }, { broadcast: false });
    assert.equal(set.success, true, JSON.stringify(set));
  }
  const x = origin.x + Number(target?.radius || 0) + surfaceGapMeters;
  const spawned = npc.spawnNpcBatchInSystem(SYSTEM, { amount: 1, runtimeKind: "nativeAmbient",
    profileID: getLivingProfileID(doctrineID), position: { x, y: origin.y, z: origin.z }, radius: 0,
    spawnStateOverrides: [{ position: { x, y: origin.y, z: origin.z }, mode: "STOP", velocity: { x: 0, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 } }] });
  assert.equal(spawned.success, true, spawned.errorMsg);
  const miner = spawned.data.spawned[0].entity;
  const registered = ops.registerAmbientMiningFleet({ scene, systemID: SYSTEM, source: "livingUniverse",
    operatorKind: "living_universe", operatorID: `gas-shrink-${NOW}`, minerEntityIDs: [miner.itemID],
    originAnchor: { position: { x: origin.x + 50_000_000, y: origin.y, z: origin.z } } });
  assert.equal(registered.success, true, registered.errorMsg);
  t.after(() => {
    ops.cleanupMiningFleetSupport?.(scene, registered.data.fleetID, { unregister: true });
    npc.destroyNpcControllerByEntityID(miner.itemID, { removeContents: true });
    if (target) scene.removeStaticEntity?.(target.itemID, { broadcast: false });
  });
  const surface = () => ops._testing.getSurfaceDistance
    ? ops._testing.getSurfaceDistance(miner, scene.getEntityByID(target.itemID) || target)
    : Math.hypot(miner.position.x - target.position.x, miner.position.y - target.position.y,
      miner.position.z - target.position.z) - Number(miner.radius || 0) - Number(target.radius || 0);
  function run(ms) {
    const end = simNow + ms;
    while (simNow < end) {
      simNow += 250;
      scene.tick(simNow);
      npc.tickScene(scene, simNow);
    }
  }
  return { scene, miner, target, fleet: registered.data, run, surface, mining, miningState,
    remaining: () => miningState.getMineableState(scene, target.itemID)?.remainingQuantity ?? 0,
    now: () => simNow };
}

function harvestRow(t, label, surfaceGapMeters) {
  const f = fixture(t, { doctrineID: "lu_miner_competent_gas_v1", surfaceGapMeters,
    cloud: { typeID: 25268, original: 1000, remaining: 400 } });
  const start = f.remaining(), radius0 = f.target.radius;
  f.run(20_000);
  const at20 = { surface: f.surface(), remaining: f.remaining() };
  t.diagnostic(`${label} start gap=${surfaceGapMeters} m radius=${radius0} m; after 20 s: surface=${at20.surface.toFixed(0)} m ` +
    `mode=${f.miner.mode} remaining=${at20.remaining}/${start}`);
  // ten minutes of harvesting: the surface recedes ~10 m per unit taken
  const samples = [];
  for (let minute = 1; minute <= 10; minute++) {
    f.run(60_000);
    samples.push({ minute, surface: Math.round(f.surface()), remaining: f.remaining(), radius: Math.round(f.target.radius) });
  }
  t.diagnostic(`${label} per minute: ${JSON.stringify(samples)}`);
  return { f, start, radius0, at20, samples };
}

test("G1: a gas harvester 1.2 km from a shrinking cloud reaches its 1,500 m reach and keeps harvesting for 10 minutes", { skip }, t => {
  const { start, at20, samples, radius0 } = harvestRow(t, "G1", 1_200);
  assert.ok(at20.surface <= 1_000, `within reach after 20 s: ${at20.surface.toFixed(0)} m`);
  const last = samples.at(-1);
  assert.ok(last.radius < radius0 - 300, "the cloud shrank (stock radius from remaining)");
  assert.ok(samples.at(-1).remaining < samples.at(-3).remaining, "still harvesting in the last two minutes");
  assert.ok(samples.every(row => row.surface <= 1_500), "never left harvester reach");
  assert.ok(last.remaining < start);
});

test("G2: a gas harvester 8 km out closes to its reach (not the 5 km ore distance) and harvests", { skip }, t => {
  const { samples } = harvestRow(t, "G2", 8_000);
  assert.ok(samples[1].surface <= 1_000, `within reach after 140 s: ${samples[1].surface} m`);
  assert.ok(samples.at(-1).remaining < samples.at(-3).remaining, "still harvesting in the last two minutes");
  assert.ok(samples.every(row => row.surface <= 1_500), "never left harvester reach");
});

test("G3 control: an ore-laser miner 20 km out still follows to the 5 km mining distance and mines", { skip }, t => {
  const f = fixture(t, { doctrineID: "lu_miner_competent_ore_v1", surfaceGapMeters: 20_000,
    cloud: { typeID: 1230, original: 40_000, remaining: 40_000, ore: true } });
  const start = f.remaining();
  f.run(180_000);
  const surface = f.surface();
  t.diagnostic(`G3 after 180 s: surface=${surface.toFixed(0)} m mode=${f.miner.mode} remaining=${f.remaining()}/${start}`);
  assert.ok(surface >= 3_500 && surface <= 6_500, `parked near 5 km: ${surface.toFixed(0)} m`);
  assert.ok(f.remaining() < start, "the laser mined from 5 km");
});
