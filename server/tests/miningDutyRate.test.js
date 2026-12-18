require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const { listRegistryDoctrines } = require("../src/services/mining/miningHullCapacityAudit");
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const { miningHoldCapacityM3 } = require("../src/space/npc/ambientTraffic/livingMiningDuty");
const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");
const { buildMiningModuleSnapshot } = require("../src/services/mining/miningDogma");
const { resolveItemByName, resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");

for (const doctrineID of ["jita_miner_standard_venture_v1", "jita_miner_corporate_retriever_v2"]) {
  test(`${doctrineID} takes minutes to mine, using its mining hold`, { skip: reference.available ? false : reference.reason }, t => {
    const doctrine = listRegistryDoctrines().map(row => row.doctrine || row).find(row => row.doctrineID === doctrineID);
    assert.ok(doctrine, doctrineID);
    const profile = fitted.resolveFittedProfile(doctrine);
    const capacityM3 = miningHoldCapacityM3(profile, profile.cargoCapacityM3 + profile.holdCapacities.generalMining);
    assert.equal(capacityM3, profile.holdCapacities.generalMining, "ordinary cargo must not enlarge the mining hold");
    assert.ok(capacityM3 >= 5000);
    const service = createMiningOffGridCycleService({ buildMiningModuleSnapshot, resolveItemByTypeID });
    const snapshots = service.buildOffGridYieldSnapshots({ ...doctrine,
      resourceFamily: "ore", skillMap: fitted.buildSkillMap(doctrine.pilotSkills) });
    assert.ok(snapshots.length >= 2);
    const ore = resolveItemByName("Veldspar");
    const run = elapsedMs => service.runOffGridMiningCycles({ snapshots, capacityM3, elapsedMs,
      mineables: [{ entityID: 1, yieldTypeID: ore.typeID, yieldKind: "ore", unitVolume: ore.volume,
        remainingQuantity: 10000000 }], random: () => 0.99, randomInt: () => 100 });
    assert.equal(run(10000).transferredVolumeM3, 0);
    const fiveMinutes = run(300000);
    assert.ok(fiveMinutes.transferredVolumeM3 > 0);
    assert.ok(fiveMinutes.transferredVolumeM3 < capacityM3);
    t.diagnostic(JSON.stringify({ doctrineID, capacityM3, cycles: snapshots.map(s => s.durationMs),
      fiveMinuteYieldM3: fiveMinutes.transferredVolumeM3 }));
  });
}
