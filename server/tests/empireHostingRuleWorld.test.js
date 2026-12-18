"use strict";
// The saved territory plan stores the empire hosting rule, not its 10,970-grant
// expansion, and every hosting answer on the real map stays the same.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const key = g => `${Number(g.corporationID)}:${Number(g.stationID)}:${Number(g.ownerCorporationID)}`;

test("a planned population saves the rule, and answers every hosting question the list did", { skip }, () => {
  const worldData = require("../src/space/worldData");
  const hosting = require("../src/space/npc/ambientTraffic/livingEmpireHosting");
  const territories = require("../src/space/npc/ambientTraffic/livingTerritories");
  const { plan } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const state = plan.buildPopulationPlan(1000, 1700000000000);
  const saved = state.corporateTerritories.rules;
  assert.equal(saved.empireHostingRule, hosting.RULE_REVISION);

  const grants = hosting.ruleGrants(worldData);
  assert.ok(grants.length > 1000, "the rule still covers the whole map");
  assert.ok(saved.hosting.length < grants.length / 10, `${saved.hosting.length} grants kept beside the rule`);

  // The plan as it used to be saved: every rule grant spelled out.
  const listed = { ...saved, hosting: [...grants, ...saved.hosting] };
  delete listed.empireHostingRule;
  const before = territories.forAudit({ ...state.corporateTerritories, rules: listed });
  const after = territories.forAudit(state.corporateTerritories);
  const stations = worldData.getStations();
  const questions = [...grants];
  // Refusals too: each employer asked about a station outside its faction, and
  // about the right station under the wrong owner.
  for (const [index, grant] of grants.entries()) {
    if (index % 25) continue;
    const other = stations[(index * 7) % stations.length];
    questions.push({ ...grant, stationID: other.stationID, ownerCorporationID: other.corporationID || other.ownerID });
    questions.push({ ...grant, ownerCorporationID: grant.ownerCorporationID + 1 });
  }
  for (const q of questions) {
    assert.equal(after.hosts(q.corporationID, q.stationID, q.ownerCorporationID, worldData),
      before.hosts(q.corporationID, q.stationID, q.ownerCorporationID, worldData), key(q));
  }

  const compacted = hosting.compact(listed, worldData);
  assert.equal(compacted.empireHostingRule, hosting.RULE_REVISION, "a saved expansion migrates to the rule");
  assert.deepEqual(compacted.hosting.map(key).sort(), saved.hosting.map(key).sort());
  const bytes = rules => JSON.stringify(rules).length;
  assert.ok(bytes(compacted) * 10 < bytes(listed), `${bytes(listed)} -> ${bytes(compacted)} bytes`);

  const expanded = new Map(hosting.expand(saved, worldData).hosting.map(g => [key(g), g.reason]));
  assert.deepEqual(expanded, new Map(listed.hosting.map(g => [key(g), g.reason])), "planners see the same grants");

  const narrower = { ...listed, hosting: listed.hosting.slice(1) };
  assert.equal(hosting.compact(narrower, worldData), narrower,
    "a list missing a grant the rule gives is kept, so no hosting is granted by migration");
});

test("replanning a saved population keeps planning against the full grant list", { skip }, () => {
  const { plan } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const state = plan.buildPopulationPlan(1000, 1700000000000);
  const grown = plan.reconcilePopulationPlan(state, 2000, 1700000001000).state;
  const bases = audit => audit.corporations.map(c => [c.corporationID, c.bases.map(b => b.stationID).sort()]);
  assert.deepEqual(bases(grown.corporateTerritories), bases(state.corporateTerritories));
  assert.equal(grown.corporateTerritories.rules.empireHostingRule, 1);
});
