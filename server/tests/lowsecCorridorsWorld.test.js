"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkWorldData();
const skip = reference.available ? false : reference.reason;

test("the shipped corridor policy admits the researched lowsec routes on the generated map", { skip }, t => {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const { ensureEmpireEmployers } = require("../src/space/npc/ambientTraffic/livingUniverseAffiliations");
  const world = require("../src/space/worldData");
  assert.ok(reference.linked.includes("npcOwnerDirectory"), "regenerate the world data to provide npcOwnerDirectory");
  // Seed the scratch store from DatabaseCreator's static ownership data as the server does at boot.
  ensureEmpireEmployers();

  const started = performance.now();
  const authority = corridors.forWorld(world);
  t.diagnostic(`corridor derivation: ${(performance.now() - started).toFixed(1)} ms`);
  // The short corridor into each pirate's nearest region, unchanged by the widening:
  // Taisy, Sendaya, Sakht, Saminer, Alsavoinon, none of them bought with a highsec hop.
  const expect = { "guristas-caldari": [30001447, 9], "angels-minmatar": [30000015, 1], "blood-khanid": [30004299, 1],
    "sanshas-amarr": [30001721, 1], "serpentis-gallente": [30003841, 6] };
  for (const [corridorID, [systemID, cost]] of Object.entries(expect)) {
    const corridor = authority.corridor(corridorID);
    const row = corridor.admitted.find(a => a.systemID === systemID);
    assert.ok(row, `${corridorID} admits ${systemID}`);
    assert.equal(row.pirateCost, cost, `${corridorID} ${row.systemName}`);
    assert.equal(row.highsecJumps, 0, `${corridorID} ${row.systemName} stays below highsec`);
    assert.ok(corridor.staging.length, `${corridorID} has a legal staging station`);
    assert.deepEqual(corridor.warnings, []);
  }
  for (const corridor of authority.corridors) {
    // Every named region is worked, none of them beyond its quota. This is the whole
    // point of the widening: a faction spread across its theatre rather than stacked on
    // whichever lowsec pocket its home happens to border.
    const byRegion = authority.audit().corridors.find(c => c.corridorID === corridor.corridorID).admittedByRegion;
    for (const regionID of corridor.lowsecRegionIDs) {
      const count = byRegion[regionID] || 0;
      assert.ok(count > 0, `${corridor.corridorID} works region ${regionID}`);
      assert.ok(count <= corridor.limits.maxSystemsPerRegion, `${corridor.corridorID} region ${regionID}: ${count}`);
    }
    for (const row of corridor.admitted) {
      const system = world.getSolarSystemByID(row.systemID);
      assert.equal(corridors.classifySecurity(system.security), "lowsec");
      assert.ok(corridor.lowsecRegionIDs.includes(Number(system.regionID)));
      assert.equal(row.deploymentPath.at(-1), row.systemID);
      assert.ok(corridor.homeSystemIDs.includes(row.deploymentPath[0]));
      const crossings = row.deploymentPath.filter(id => authority.classify(id) === "highsec").length;
      assert.equal(crossings, row.highsecJumps, "highsec crossings are counted on the row");
      // Every hop costs one except the highsec ones, which cost highsecJumpCost. Holding
      // that arithmetic is what makes a below-highsec route win wherever one exists.
      assert.equal(row.pirateCost, row.pirateJumps + crossings * (corridor.limits.highsecJumpCost - 1));
      for (let i = 1; i < row.deploymentPath.length; i++) {
        assert.ok(authority.graph.get(row.deploymentPath[i - 1]).includes(row.deploymentPath[i]), "deployment path uses reciprocal gates");
      }
      for (const entry of row.entries) {
        assert.ok(corridor.empireFactionIDs.includes(entry.factionID));
        assert.equal(authority.classify(entry.entrySystemID), "highsec");
      }
    }
    for (const station of corridor.staging) {
      const system = world.getSolarSystemByID(station.systemID);
      assert.equal(corridors.classifySecurity(system.security), "nullsec");
      assert.ok(corridor.homeRegionIDs.includes(Number(system.regionID)));
      assert.equal(station.permission, "owned");
      assert.ok(station.jumps <= corridor.limits.maxStagingJumps);
    }
    for (const camp of corridor.camps) assert.ok(authority.admits(camp.systemID));
    assert.ok(corridor.rejected.filter(r => r.reason === "not-lowsec:highsec").length, "mixed regions reject their highsec systems");
    assert.ok(corridor.rejected.every(r => !authority.corridorsFor(r.systemID).some(c => c.corridorID === corridor.corridorID)));
  }
  assert.ok(authority.admittedSystemIDs().every(id => corridors.classifySecurity(world.getSolarSystemByID(id).security) === "lowsec"));
});
