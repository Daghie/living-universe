"use strict";

require("./helpers/testEnv")();

// What a fit mines, from eve.js's own module family check (playerCorporations/careers/miningCapability).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMiningCapability, eveFamilyOfModule } = require("../src/_secondary/playerCorporations/careers/miningCapability");

const MINER_I = 483;
const ICE_HARVESTER = 16278;
const GAS_SCOOP = 25266;
const SURVEY = 444;
const PROBE_LAUNCHER = 17938;

// A stand-in for eve.js's miningDogma: the mining effect names the family.
const EFFECTS = {
  [MINER_I]: [{ name: "online" }, { name: "miningLaser", family: "ore" }],
  [ICE_HARVESTER]: [{ name: "iceHarvestingLaser", family: "ice" }],
  [GAS_SCOOP]: [{ name: "miningClouds", family: "gas" }],
  [SURVEY]: [{ name: "surveyScan" }],
};
const miningDogma = {
  isMiningEffectRecord: (record) => Boolean(record && record.family),
  resolveMiningFamily: (moduleItem, effectRecord) => effectRecord.family,
};

function capability(calls = []) {
  return createMiningCapability({
    familyOfModule: eveFamilyOfModule({
      miningDogma,
      getTypeEffectRecords: (typeID) => {
        calls.push(typeID);
        return EFFECTS[typeID] || [];
      },
      resolveItemByTypeID: (typeID) => ({ typeID, groupID: 54 }),
    }),
  });
}

test("a fit's families come from its modules' mining effects; other modules mine nothing", () => {
  const cap = capability();
  assert.deepEqual([...cap.familiesOfFit({ modules: [{ typeID: MINER_I, quantity: 2 }, { typeID: SURVEY, quantity: 1 }] })], ["ore"]);
  assert.deepEqual([...cap.familiesOfFit({ modules: [{ typeID: ICE_HARVESTER, quantity: 2 }] })], ["ice"]);
  assert.deepEqual([...cap.familiesOfFit({ modules: [{ typeID: GAS_SCOOP, quantity: 2 }, { typeID: PROBE_LAUNCHER, quantity: 1 }] })], ["gas"]);
  assert.deepEqual([...cap.familiesOfFit({ modules: [{ typeID: MINER_I }, { typeID: GAS_SCOOP }] })].sort(), ["gas", "ore"]);
  assert.equal(cap.familiesOfFit({ modules: [{ typeID: SURVEY }] }).size, 0);
  assert.equal(cap.familiesOfFit({ modules: [] }).size, 0);
  assert.equal(cap.familiesOfFit({}).size, 0);
});

test("each module type is looked up once", () => {
  const calls = [];
  const cap = capability(calls);
  cap.familiesOfFit({ modules: [{ typeID: MINER_I }, { typeID: MINER_I }] });
  cap.familiesOfFit({ modules: [MINER_I, ICE_HARVESTER] });
  assert.deepEqual(calls, [MINER_I, ICE_HARVESTER]);
});

test("a lookup that throws counts as nothing mined, logged once", () => {
  const warnings = [];
  const cap = createMiningCapability({
    familyOfModule: (typeID) => {
      if (typeID === 1) throw new Error("drift");
      return typeID === 2 ? "ICE" : "rock";
    },
    log: { warn: (text) => warnings.push(text) },
  });
  assert.equal(cap.familiesOfFit({ modules: [1, 1, 3] }).size, 0);
  assert.deepEqual([...cap.familiesOfFit({ modules: [2] })], ["ice"]);
  assert.equal(warnings.length, 1);
});

test("without eve.js's family check the eve.js resolver refuses to build", () => {
  assert.throws(() => eveFamilyOfModule({ miningDogma: {}, getTypeEffectRecords: () => [] }));
  assert.throws(() => createMiningCapability({}));
});
