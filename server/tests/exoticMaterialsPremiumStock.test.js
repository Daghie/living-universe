"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const { getProductionCandidateRuns } = require("../src/space/npc/ambientTraffic/livingEconomyIndustry")._testing;

test("a speculative premium hull batch cannot create more than the one spare allowance", () => {
  const runs = getProductionCandidateRuns({ demandDriven: false,
    good: { name: "Cerberus", category: catalog.CATEGORY.SHIP },
    recipe: { finiteRuns: true, productQuantityPerRun: 1 },
    shortage: 20, preferredOutput: 8, maximumRunsByDuration: 100 });
  assert.equal(runs, 1, "an empty warehouse permits one spare, not eight hulls");
});

test("existing hull replacements still run one at a time", () => {
  const runs = getProductionCandidateRuns({ demandDriven: true,
    good: { name: "Cerberus", category: catalog.CATEGORY.SHIP },
    recipe: { finiteRuns: true, productQuantityPerRun: 1 },
    shortage: 20, preferredOutput: 8, maximumRunsByDuration: 100 });
  assert.equal(runs, 1);
});

test("ordinary hulls and finite module copies retain their warehouse batches", () => {
  for (const [category, finiteRuns] of [[catalog.CATEGORY.SHIP, false], [catalog.CATEGORY.COMBAT_MODULE, true]]) {
    const runs = getProductionCandidateRuns({ demandDriven: false, good: { category },
      recipe: { finiteRuns, productQuantityPerRun: 1 },
      shortage: 20, preferredOutput: 8, maximumRunsByDuration: 100 });
    assert.equal(runs, 8);
  }
});
