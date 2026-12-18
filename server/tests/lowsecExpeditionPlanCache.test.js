"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");

test("the expedition plan cache is bounded, keeps recent answers and caches a refusal", () => {
  let derivations = 0;
  const index = permission._testing.createPlanIndex(key => { derivations += 1; return key % 10 === 0 ? null : [key]; }, 50);
  for (let key = 1; key <= 500; key += 1) index.get(key, key);
  assert.equal(index.size(), 50);
  assert.equal(derivations, 500);

  // Recent answers are hits, including a cached "not permitted".
  assert.deepEqual(index.get(499, 499), [499]);
  assert.equal(index.get(500, 500), null);
  assert.equal(derivations, 500);

  // The oldest was evicted and is derived again; the bound still holds.
  assert.deepEqual(index.get(1, 1), [1]);
  assert.equal(derivations, 501);
  assert.equal(index.size(), 50);
  assert.ok(permission.MAX_CACHED_PLANS >= 1024);
});
