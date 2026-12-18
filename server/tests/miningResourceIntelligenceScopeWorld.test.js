"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

test("the bounded native candidate view equals the complete authority for all pirate homes and corridors", {
  skip: reference.available ? false : reference.reason,
}, t => {
  const world = require("../src/space/worldData");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world).corridors;
  const systems = [...new Set(corridors.flatMap(c => [...c.homeSystemIDs, ...c.admitted.map(r => r.systemID)]))];
  const intelligence = require("../src/services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
  const listSystems = world.getSolarSystems, listBelts = world.getAsteroidBeltsForSystem;
  let solarReads = 0, view;
  const beltSystems = [];
  world.getSolarSystems = (...args) => { solarReads++; return listSystems(...args); };
  world.getAsteroidBeltsForSystem = id => { beltSystems.push(id); return listBelts(id); };
  try {
    view = intelligence.createCandidateView(systems);
    const firstReads = beltSystems.length;
    const reused = intelligence.createCandidateView([...systems].reverse());
    assert.deepEqual(reused(1230), view(1230));
    assert.equal(beltSystems.length, firstReads, "later planning passes share the static catalogue");
  }
  finally { world.getSolarSystems = listSystems; world.getAsteroidBeltsForSystem = listBelts; }
  assert.equal(solarReads, 0, "a pirate candidate view never reads the whole solar-system catalogue");
  assert.ok(beltSystems.length >= systems.length && beltSystems.length <= 2 * systems.length);
  assert.ok(beltSystems.every(id => systems.includes(id)), "only lawful destinations have their belts read");
  const types = [...new Set([...require("../src/space/npc/ambientTraffic/livingEconomyReprocessing").listOreGoods()
    .map(row => row.typeID), 999999])];
  const actual = types.map(typeID => view(typeID));
  for (let i = 0; i < types.length; i++) assert.deepEqual(actual[i],
    intelligence.effectiveSystemsForAsteroidType(types[i]).filter(id => systems.includes(id)), `type ${types[i]}`);
  assert.equal(corridors.length, 5); assert.ok(systems.length > 40);
  t.diagnostic(JSON.stringify({ systems: systems.length, types: types.length, solarReads, beltReads: beltSystems.length,
    factions: corridors.map(c => c.pirateFactionID) }));
});
