"use strict";

// The coverage floor's data, without a world: who is covered, what each one is
// owed, and that the whole floor fits under the config minimum -- which is the
// fact the guarantee rests on. The world-backed half (that a plan honours it
// and a reconcile preserves it) is in livingUniverseGenesis.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const livingCoverage = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseCoverage",
));
const xeveSchema = require(path.join(repoRoot, "server/src/config/schema/xeve"));

function populationEntry() {
  const entries = Array.isArray(xeveSchema) ? xeveSchema : Object.values(xeveSchema).flat();
  return entries.find((entry) => entry && entry.key === "livingUniversePopulationSize");
}

test("the floor fits under the config minimum, so the local-role candidate budget fits", () => {
  const entry = populationEntry();
  assert.ok(entry, "the population key is not in the xeve schema");
  const floor = livingCoverage.coverageFloorShips();
  assert.ok(
    floor <= entry.minValue,
    `the floor is ${floor} ships and the config minimum is ${entry.minValue}; ` +
    "a corporation was added to the employer table without raising the minimum",
  );
  assert.equal(livingCoverage.coverageApplies(entry.minValue), true);
  assert.equal(livingCoverage.coverageApplies(floor), true);
  assert.equal(livingCoverage.coverageApplies(floor - 1), false);
  assert.equal(livingCoverage.coverageApplies(400), true);
  assert.equal(livingCoverage.coverageApplies(400, true), false, "saved plans retain the original floor");
});

test("nine factions are covered by canonical same-faction role policy rows", () => {
  const corporations = livingCoverage.listCoveredCorporations();
  const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  const roles = require("../src/space/npc/governance/roleTaxonomy").listAuthorableRoles();
  assert.equal(policy.validatePolicy(), true);
  assert.equal(new Set(corporations.map((row) => row.factionID)).size, 9);
  assert.deepEqual(
    [...new Set(corporations.map((row) => row.factionID))],
    [...livingCoverage.COVERED_FACTION_IDS],
    "faction order is the emit order and is fixed",
  );
  for (const corporation of corporations) {
    const ownedRoles = roles.filter(role => policy.rolePolicy(corporation.factionID, role)
      ?.corporationID === corporation.corporationID);
    assert.ok(ownedRoles.length > 0, `${corporation.corporationName} owns no authorable role`);
    assert.ok(corporation.families.length > 0, `${corporation.corporationName} has no operating family`);
    for (const role of ownedRoles) {
      assert.equal(policy.rolePolicy(corporation.factionID, role).corporationID, corporation.corporationID);
      assert.equal(policy.rolePolicy(corporation.factionID, role).factionID, corporation.factionID);
      const first = policy.chooseCorporation(corporation.factionID, role, "deterministic-policy-test");
      assert.equal(policy.chooseCorporation(corporation.factionID, role, "deterministic-policy-test"), first);
      assert.ok(policy.rolePolicy(corporation.factionID, role).weights
        .some(entry => entry.corporationID === first && entry.weight > 0));
    }
  }
  // Every legally based native employer retains its faction's doctrine key.
  const pirates = corporations.filter((row) => row.pirateFactionKey);
  assert.deepEqual(
    pirates.map((row) => row.pirateFactionKey),
    ["guristas", "guristas", "angels", "angels", "angels", "angels",
      "blood", "sanshas", "sanshas", "serpentis", "serpentis"],
  );
  // ORE is an employer with no faction to defend, and stays out of the floor.
  assert.equal(corporations.some((row) => row.corporationID === 1000129), false);
  // The Amarr and Gallente navies are in, so those empires have a security
  // employer the way Caldari and Minmatar always did.
  for (const name of ["Amarr Defence Navy", "Gallente Defence Navy", "Caldari Defence Navy", "Minmatar Defence Navy"]) {
    assert.ok(corporations.some((row) => row.corporationName === name), `${name} is not covered`);
  }
  for (const factionID of livingCoverage.COVERED_FACTION_IDS) {
    assert.equal(livingCoverage.isCoveredFactionID(factionID), true);
  }
  assert.equal(policy.listCareerPolicies().length, 9);
  assert.ok(policy.listCareerPolicies().every(row => row.targetPilots === 10 && row.role === "manufacturer"));
  assert.equal(livingCoverage.isCoveredFactionID(500029), false, "Triglavian is not covered");
  assert.equal(livingCoverage.isCoveredFactionID(500014), false, "ORE is not covered");
});

test("the #189 block, role and named-faction tables are exact at every supported tier", () => {
  const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  const roles = require("../src/space/npc/governance/roleTaxonomy").listAuthorableRoles();
  const expected = {
    1000: {
      blocks: { travel: 40, hauling_market: 138, manufacturer: 90,
        mining_support_salvage: 324, combat: 408 },
      roles: { shuttle: 31, courier: 9, hauler: 129, market_operator: 9,
        manufacturer: 90, miner: 290, mining_support: 25, salvager: 9,
        escort: 123, police: 134, highsec_pirate: 52, combat: 99 },
      factionBlocks: [
        [4, 15, 10, 36, 46], [4, 15, 10, 36, 46], [4, 15, 10, 36, 46],
        [4, 15, 10, 36, 46], [4, 15, 10, 36, 46], [5, 16, 10, 36, 44],
        [5, 15, 10, 36, 46], [5, 15, 10, 36, 45], [5, 17, 10, 36, 43],
      ],
      combat: [
        [46, 14, 20, 0, 12], [46, 14, 20, 0, 12], [46, 14, 20, 0, 12],
        [46, 14, 20, 0, 12], [46, 14, 12, 8, 12], [44, 14, 9, 12, 9],
        [46, 14, 12, 8, 12], [45, 11, 9, 16, 9], [43, 14, 12, 8, 9],
      ],
    },
    2000: {
      blocks: { travel: 80, hauling_market: 298, manufacturer: 90,
        mining_support_salvage: 564, combat: 968 },
      roles: { shuttle: 71, courier: 9, hauler: 289, market_operator: 9,
        manufacturer: 90, miner: 510, mining_support: 45, salvager: 9,
        escort: 303, police: 354, highsec_pirate: 80, combat: 231 },
      factionBlocks: [
        [10, 33, 10, 63, 107], [10, 33, 10, 63, 107], [9, 33, 10, 63, 107],
        [9, 33, 10, 63, 107], [9, 33, 10, 62, 108], [9, 33, 10, 62, 108],
        [8, 34, 10, 62, 108], [8, 33, 10, 63, 108], [8, 33, 10, 63, 108],
      ],
    },
    3000: {
      blocks: { travel: 120, hauling_market: 458, manufacturer: 90,
        mining_support_salvage: 804, combat: 1528 },
      roles: { shuttle: 111, courier: 9, hauler: 449, market_operator: 9,
        manufacturer: 90, miner: 730, mining_support: 65, salvager: 9,
        escort: 498, police: 511, highsec_pirate: 120, combat: 399 },
      factionBlocks: [
        [14, 51, 10, 90, 169], [14, 51, 10, 90, 169], [14, 51, 10, 89, 170],
        [13, 51, 10, 89, 170], [13, 51, 10, 89, 170], [13, 51, 10, 89, 170],
        [13, 51, 10, 89, 170], [13, 51, 10, 89, 170], [13, 50, 10, 90, 170],
      ],
    },
    4000: {
      blocks: { travel: 160, hauling_market: 618, manufacturer: 90,
        mining_support_salvage: 1044, combat: 2088 },
      roles: { shuttle: 151, courier: 9, hauler: 609, market_operator: 9,
        manufacturer: 90, miner: 951, mining_support: 84, salvager: 9,
        escort: 639, police: 716, highsec_pirate: 220, combat: 513 },
      factionBlocks: [
        [19, 68, 10, 116, 232], [19, 68, 10, 116, 232], [19, 68, 10, 116, 232],
        [18, 69, 10, 116, 232], [17, 69, 10, 116, 232], [17, 69, 10, 116, 232],
        [17, 69, 10, 116, 232], [17, 69, 10, 116, 232], [17, 69, 10, 116, 232],
      ],
    },
    5000: {
      blocks: { travel: 200, hauling_market: 778, manufacturer: 90,
        mining_support_salvage: 1284, combat: 2648 },
      roles: { shuttle: 191, courier: 9, hauler: 769, market_operator: 9,
        manufacturer: 90, miner: 1171, mining_support: 104, salvager: 9,
        escort: 822, police: 883, highsec_pirate: 268, combat: 675 },
      factionBlocks: [
        [23, 87, 10, 142, 294], [23, 86, 10, 143, 294], [22, 87, 10, 143, 294],
        [22, 87, 10, 143, 294], [22, 87, 10, 143, 294], [22, 86, 10, 143, 294],
        [22, 86, 10, 143, 294], [22, 86, 10, 142, 295], [22, 86, 10, 142, 295],
      ],
    },
  };
  for (const target of policy.SUPPORTED_POPULATION_TIERS) {
    const actual = policy.populationFactionRoleTargets(target);
    assert.deepEqual(actual.blocks, expected[target].blocks);
    assert.deepEqual(actual.roles, expected[target].roles);
    const factionRows = Object.values(actual.factions);
    assert.equal(factionRows.length, 9);
    assert.deepEqual(
      Object.values(actual.factionBlocks).map(row => row.factionName),
      policy.ACTIVE_FACTION_NAMES,
    );
    assert.ok(factionRows.every(row => row.manufacturer === 10),
      `${target}: every faction must have exactly ten Manufacturers`);
    for (const [factionID, row] of Object.entries(actual.factions)) {
      assert.deepEqual(Object.keys(row).sort(), [...roles].sort());
      for (const role of roles) {
        if (policy.factionFieldsRole(factionID, role)) assert.ok(row[role] > 0, `${target}: missing ${role}`);
        else assert.equal(row[role], 0, `${target}: ${factionID} fields ${role}`);
      }
    }
    assert.deepEqual(Object.values(actual.factionBlocks).map(row => [
      row.travel, row.hauling_market, row.manufacturer,
      row.mining_support_salvage, row.combat,
    ]), expected[target].factionBlocks);
    const factionTotals = factionRows.map(row => Object.values(row).reduce((sum, count) => sum + count, 0));
    assert.equal(factionTotals.reduce((sum, count) => sum + count, 0), target);
    if (target === 1000) assert.deepEqual(Object.values(actual.combatQuotas).map(row => [
      row.combatBlock, row.escort, row.police, row.highsec_pirate, row.combat,
    ]), expected[target].combat);
    if (target === 5000) assert.deepEqual(factionTotals, [556, 556, 556, 556, 556, 555, 555, 555, 555]);
  }
});

test("fixed policy data never rotates with seeds, revisions or call order", () => {
  const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  assert.equal(policy.ceilingHalf(275), 138);
  assert.equal(policy.ceilingHalf(1555), 778);
  for (const target of policy.SUPPORTED_POPULATION_TIERS) {
    const first = JSON.stringify(policy.populationFactionRoleTargets(target));
    assert.equal(JSON.stringify(policy.populationFactionRoleTargets(target)), first);
    assert.equal(JSON.stringify(policy.factionCombatQuotas(target)),
      JSON.stringify(policy.getFactionCombatQuotas(target)));
  }
  for (const factionID of policy.ACTIVE_FACTION_IDS) {
    assert.equal(policy.chooseCorporation(factionID, "combat", "seed-a"),
      policy.chooseCorporation(factionID, "combat", "seed-b"));
    assert.equal(policy.chooseCorporation(factionID, "manufacturer", "world-a"),
      policy.chooseCorporation(factionID, "manufacturer", "world-b"));
  }
  assert.equal(policy.chooseShareFaction("hauler", 0, 1000),
    policy.chooseShareFaction("hauler", 0, 5000));
});

test("non-anchor populations keep fixed arithmetic inside every faction quota", () => {
  const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  const target = 400;
  const allocation = policy.populationFactionRoleTargets(target);
  const totals = Object.fromEntries(Object.keys(allocation.roles).map(role => [role, 0]));
  for (const [factionID, faction] of Object.entries(allocation.factions)) {
    for (const [role, count] of Object.entries(faction)) totals[role] += count;
    assert.ok(Object.entries(faction).every(([role, count]) => Number.isInteger(count) &&
      (policy.factionFieldsRole(factionID, role) ? count > 0 : count === 0)));
  }
  assert.deepEqual(totals, allocation.roles);
  assert.equal(Object.values(totals).reduce((sum, count) => sum + count, 0), target);
});

test("the floor is one whole coverage pack per faction and coverage role group", () => {
  const flights = livingCoverage.buildCoverageFlights();
  const policy = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  assert.equal(flights.length, 72, "nine factions need eight whole coverage packs each");
  assert.equal(new Set(flights.map((flight) => flight.coverageKey)).size, flights.length);
  assert.deepEqual(
    [...new Set(flights.map((flight) => flight.family))].sort(),
    ["convoy", "hauler", "miner", "pirate", "police", "salvage"],
    "coverage uses the existing movement families",
  );
  for (const flight of flights) {
    assert.equal(flight.coverageTotal, flights.length);
    assert.equal(flight.coverageIndex >= 0, true);
    assert.equal(flight.size, flight.roleSequence.length);
    assert.equal(policy.rolePolicy(flight.factionID, flight.coverageRole).corporationID,
      flight.corporationID);
    if (flight.family === "pirate") {
      assert.ok(policy.PIRATE_FACTION_IDS.includes(flight.factionID), "an empire covers no raider wing");
      assert.ok(flight.pirateFactionKey, `${flight.corporationID}`);
    }
  }
  assert.equal(
    livingCoverage.coverageFloorShips(),
    flights.reduce((total, flight) => total + flight.size, 0),
  );
});

test("a population without territories is not reusable", () => {
  assert.equal(livingCoverage.auditCoverage({ flights: {} }).complete, false);
  assert.equal(livingCoverage.isCoverageSatisfied({ flights: {} }, 400), false);
});
