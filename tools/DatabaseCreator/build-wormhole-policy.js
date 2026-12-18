"use strict";

const assert = require("node:assert/strict");
const DEFAULT_POLICY = require("./setupInputs/overrides/wormholes.json");

function buildWormholeSelections(policy = DEFAULT_POLICY) {
  assert.ok(Number.isSafeInteger(policy.version) && policy.version > 0, "Invalid wormhole policy version");
  assert.ok(Array.isArray(policy.codeTypeIDs) && policy.codeTypeIDs.length
    && policy.codeTypeIDs.every(id => Number.isSafeInteger(id) && id > 0)
    && new Set(policy.codeTypeIDs).size === policy.codeTypeIDs.length, "Invalid supported wormhole types");
  const validCode = code => typeof code === "string" && /^[A-Z]\d{3}$/.test(code);
  for (const [id, codes] of Object.entries(policy.staticCodesBySolarSystemID)) {
    assert.ok(Number.isSafeInteger(Number(id)) && Number(id) > 0 && String(Number(id)) === id,
      `Invalid static wormhole system ${id}`);
    // Repeated codes are intentional distinct slots, notably Thera's eight.
    assert.ok(Array.isArray(codes) && codes.length && codes.every(validCode), `Invalid static codes for system ${id}`);
  }
  const wanderingProfiles = [], keys = new Set();
  for (const recipe of policy.wanderingRecipes) {
    assert.ok(typeof recipe.recipeKey === "string" && /^[a-zA-Z][a-zA-Z0-9]*$/.test(recipe.recipeKey), "Invalid wormhole recipe key");
    assert.ok(Array.isArray(recipe.sourceClassIDs) && recipe.sourceClassIDs.length
      && recipe.sourceClassIDs.every(id => Number.isInteger(id) && id >= 1 && id <= 6), "Invalid wandering source classes");
    assert.ok(Array.isArray(recipe.codeCounts) && recipe.codeCounts.length, "Empty wandering wormhole recipe");
    for (const sourceClassID of recipe.sourceClassIDs) for (const { code, estimatedUniverseCount } of recipe.codeCounts) {
      assert.ok(validCode(code) && Number.isSafeInteger(estimatedUniverseCount) && estimatedUniverseCount >= 0,
        "Invalid wandering wormhole count or code");
      const profileKey = `${recipe.recipeKey}:c${sourceClassID}:${code.toLowerCase()}`;
      assert.ok(!keys.has(profileKey), `Repeated wandering wormhole profile ${profileKey}`);
      keys.add(profileKey);
      wanderingProfiles.push({ profileKey, recipeKey: recipe.recipeKey, sourceClassID, sourceLabel: `C${sourceClassID}`,
        code, estimatedUniverseCount, totalCountText: `${estimatedUniverseCount} active pair(s)` });
    }
  }
  return { codeTypeIDs: [...policy.codeTypeIDs], version: 1,
    source: { selectionAuthority: "EveJS owner-approved server wormhole policy",
      selectionPolicy: "wormholes.json", selectionPolicyVersion: policy.version },
    staticCodesBySolarSystemID: structuredClone(policy.staticCodesBySolarSystemID), wanderingProfiles };
}

module.exports = { buildWormholeSelections };
