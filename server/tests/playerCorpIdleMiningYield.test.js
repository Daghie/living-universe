"use strict";

// Idle mining with the real fits and the real yield maths: a member's career
// rung carries its authored fit, the off-grid cycle service builds the mining
// module snapshots from that fit and the member's trained skills through the
// stock mining dogma, and the hull's ore hold caps the trip. Needs the item
// reference data.
//
// Ported from the LU Corp test of the same name that #485 (Dynamic Corp)
// deleted: #485 keeps idle mining and its yield maths. LU Corp's static career
// ladders (playerCorpCareers) are gone (ladders are per corp, from each
// corp's "[Auto Corp]" fittings), so the two miner rungs the old ladder
// authored (Venture with two Miner I, Retriever with two Strip Miner I) are
// built here by item name, skills derived from hull and modules as before.
// Every old test is ported.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();

const skip = reference.available ? false : reference.reason;
const src = path.join(__dirname, "..", "src");

const VELDSPAR = 1230;
const SYSTEM_ID = 30_000_142;
const BELT_ID = 40_009_001;
const MINUTE = 60 * 1000;

function build() {
  const doctrineAuthoring = require(path.join(src, "space/npc/governance/doctrineAuthoring"));
  const fittedShipProfile = require(path.join(src, "space/npc/governance/fittedShipProfile"));
  const itemTypeRegistry = require(path.join(src, "services/inventory/itemTypeRegistry"));
  const miningDogma = require(path.join(src, "services/mining/miningDogma"));
  const { createMiningOffGridCycleService } = require(path.join(src, "services/mining/miningOffGridCycle"));
  const { createSkillTraining } = require(path.join(src, "_secondary/playerCorporations/playerCorpTraining"));
  const { createIdleMining } = require(path.join(src, "_secondary/playerCorporations/playerCorpIdleMining"));
  // #485: the old ladder's miner rungs, by item name.
  const minerRungs = [["Venture", "Miner I"], ["Retriever", "Strip Miner I"]].map(([hullName, moduleName], index) => {
    const hullTypeID = doctrineAuthoring.itemTypeIDByName(hullName);
    const moduleTypeID = doctrineAuthoring.itemTypeIDByName(moduleName);
    return {
      index,
      step: index + 1,
      rungID: `miner_${index + 1}`,
      label: hullName,
      hullTypeID,
      hullName,
      modules: [{ typeID: moduleTypeID, quantity: 2 }],
      charges: [],
      requirements: doctrineAuthoring.derivePilotSkills([hullTypeID, moduleTypeID])
        .map(({ typeID, level }) => ({ typeID, level, name: doctrineAuthoring.itemNameByTypeID(typeID) })),
    };
  });
  const ladders = { getLadder: (role) => (role === "miner" ? minerRungs : []) };
  const training = createSkillTraining({
    skillTrainingMath: require(path.join(src, "services/skills/training/skillTrainingMath")),
    liveFittingState: require(path.join(src, "services/fitting/liveFittingState")),
  });
  const rocks = {};
  for (let index = 0; index < 10; index += 1) {
    const entityID = 700_000_000 + index;
    rocks[entityID] = { entityID, beltID: BELT_ID, yieldTypeID: VELDSPAR, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 5_000_000 };
  }
  const offGrid = createMiningOffGridCycleService({
    buildMiningModuleSnapshot: (...args) => miningDogma.buildMiningModuleSnapshot(...args),
    resolveItemByTypeID: (typeID) => itemTypeRegistry.resolveItemByTypeID(typeID),
    readPersistedSystemEntities: () => rocks,
  });
  const idleMining = createIdleMining({
    offGrid,
    miningState: { applyPersistedMiningBatch: () => ({ success: false, errorMsg: "UNUSED" }) },
    belts: () => [{ itemID: BELT_ID }],
    neighbours: () => [],
    skillMap: (pilotSkills) => fittedShipProfile.buildSkillMap(pilotSkills),
    holdCapacityM3: ({ shipTypeID, modules, pilotSkills }) => {
      const profile = fittedShipProfile.resolveFittedProfile({ shipTypeID, modules, pilotSkills });
      return Number(profile.holdCapacities && profile.holdCapacities.generalMining) || Number(profile.cargoCapacityM3) || 0;
    },
  });
  return { ladders, training, idleMining, offGrid, fittedShipProfile };
}

function tripFor({ ladders, training, idleMining, offGrid, fittedShipProfile }, rungIndex, windowMs) {
  const rungs = ladders.getLadder("miner");
  const rung = rungs[rungIndex];
  const skills = training.seedSkills(rungs.slice(0, rungIndex + 1).map((entry) => entry.requirements));
  const planned = idleMining.plan({
    homeSystemID: SYSTEM_ID,
    shipTypeID: rung.hullTypeID,
    modules: rung.modules,
    charges: rung.charges,
    pilotSkills: training.toPilotSkills(skills),
    windowMs,
    random: () => 0.5,
  });
  assert.equal(planned.success, true, planned.errorMsg);
  const units = planned.data.allocations.reduce((sum, entry) => sum + entry.transferredQuantity, 0);
  const snapshots = offGrid.buildOffGridYieldSnapshots({
    shipTypeID: rung.hullTypeID,
    modules: rung.modules,
    skillMap: fittedShipProfile.buildSkillMap(training.toPilotSkills(skills)),
    resourceFamily: "ore",
  });
  const ratePerMinute = snapshots.reduce((sum, snapshot) => sum + snapshot.miningAmountM3 / snapshot.durationMs, 0) * MINUTE;
  return { rung, planned: planned.data, m3: units * 0.1, ratePerMinute };
}

test("a seeded rookie's Venture mines veldspar through the real mining dogma", { skip }, () => {
  const world = build();
  const { rung, planned, m3, ratePerMinute } = tripFor(world, 0, 20 * MINUTE);
  assert.equal(rung.hullName, "Venture");
  assert.deepEqual(rung.modules.map((entry) => entry.quantity), [2], "the authored fit: Miner I x2");
  assert.ok(planned.capacityM3 >= 5000, `Venture ore hold ${planned.capacityM3} m3`);
  // The trip mines at the stock snapshots' rate (whole cycles, crits on top)
  // for the window less the trip out and back, and the hold does not cap it.
  assert.equal(planned.minedMs, 17 * MINUTE);
  assert.ok(planned.capacityM3 > ratePerMinute * 17);
  const perMinute = m3 / (planned.minedMs / MINUTE);
  assert.ok(perMinute > ratePerMinute * 0.9 && perMinute < ratePerMinute * 1.1,
    `${perMinute.toFixed(1)} m3/min against the snapshots' ${ratePerMinute.toFixed(1)}`);
});

test("a Retriever out-mines a Venture over the same window", { skip }, () => {
  const world = build();
  const venture = tripFor(world, 0, 30 * MINUTE);
  const retriever = tripFor(world, 1, 30 * MINUTE);
  assert.equal(retriever.rung.hullName, "Retriever");
  assert.ok(retriever.m3 > venture.m3 * 1.5, `Retriever ${retriever.m3} m3 vs Venture ${venture.m3} m3`);
});
