"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { allocationForState, preservedTravelPacks } = require("../src/_secondary/shuttleHaulerPopulation");
const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");

test("each supported fresh world trades exactly its shuttle and courier places for haulers", () => {
  for (const target of policy.SUPPORTED_POPULATION_TIERS) {
    const old = policy.populationFactionRoleTargets(target);
    const original = structuredClone(old);
    const next = allocationForState(old, { shuttleHaulersVersion: 1 });
    assert.equal(next.roles.shuttle, 0);
    assert.equal(next.roles.courier, 0);
    assert.equal(next.roles.hauler, old.roles.hauler + old.roles.shuttle + old.roles.courier);
    assert.equal(next.blocks.travel, 0, "all nine courier places also become haulers");
    assert.equal(next.blocks.hauling_market, old.blocks.hauling_market + old.roles.shuttle + old.roles.courier);
    assert.equal(Object.values(next.roles).reduce((sum, count) => sum + count, 0), target);
    assert.equal(Object.values(next.blocks).reduce((sum, count) => sum + count, 0), target);
    assert.deepEqual(next.combatQuotas, old.combatQuotas);
    for (const id of policy.ACTIVE_FACTION_IDS) {
      const before = old.factions[id], after = next.factions[id];
      assert.equal(after.shuttle, 0);
      assert.equal(after.courier, 0);
      assert.equal(after.hauler, before.hauler + before.shuttle + before.courier);
      assert.equal(Object.values(after).reduce((sum, count) => sum + count, 0), old.factionBlocks[id].total);
      assert.equal(next.factionBlocks[id].travel, 0);
      assert.equal(next.factionBlocks[id].hauling_market, after.hauler + after.market_operator);
      for (const role of Object.keys(before).filter(role => !["shuttle", "courier", "hauler"].includes(role))) {
        assert.equal(after[role], before[role], `${id}/${role}`);
      }
    }
    assert.deepEqual(old, original, "the old allocation remains intact for saved worlds");
  }
});

test("saved populations without the fresh-world marker keep their exact allocation", () => {
  const allocation = policy.populationFactionRoleTargets(5000);
  for (const state of [{}, { shuttleHaulersVersion: 0 }]) {
    assert.equal(allocationForState(allocation, state), allocation);
    assert.equal(allocationForState(allocation, state).roles.shuttle, 191);
    assert.equal(allocationForState(allocation, state).roles.courier, 9);
    assert.equal(allocationForState(allocation, state).roles.hauler, 769);
  }
});

test("converted travel places retain the existing two-to-three PI operator limit", () => {
  const small = policy.populationFactionRoleTargets(1000);
  assert.deepEqual(policy.ACTIVE_FACTION_IDS.map(id => preservedTravelPacks(small.factions[id])),
    [2, 2, 2, 2, 2, 3, 3, 3, 3]);
  const large = policy.populationFactionRoleTargets(5000);
  assert.deepEqual(policy.ACTIVE_FACTION_IDS.map(id => preservedTravelPacks(large.factions[id])),
    [3, 3, 3, 3, 3, 3, 3, 3, 3]);
});
