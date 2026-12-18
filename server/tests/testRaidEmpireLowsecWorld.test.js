"use strict";
// b25 TEST ONLY lever on the real map: every system the lever accepts for an empire victim has a legal police road
// by the CURRENT rules (own highsec next door, the one lowsec hop in an own corridor), and every empire has some.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("real map: lever victims stand one legal lowsec hop from their own highsec, for all four empires", { skip }, () => {
  const world = require("../src/space/worldData");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world);
  const rights = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(world);
  const lever = require("../src/_secondary/testRaidEmpireLowsec");
  const found = new Map();
  for (const systemID of corridors.admittedSystemIDs()) for (const factionID of [500001, 500002, 500003, 500004]) {
    const flight = { family: "miner", currentSystemID: systemID };
    if (!lever.isVictim(flight, { factionOf: () => factionID, corridors, rights })) continue;
    found.set(factionID, (found.get(factionID) || 0) + 1);
    const entry = corridors.corridorsFor(systemID).flatMap(c => c.entries)
      .find(e => Number(e.factionID) === factionID && Number(e.jumps) === 1);
    assert.equal(corridors.classify(systemID), "lowsec");
    assert.ok(rights.permits(factionID, entry.entrySystemID), "the entry is that empire's highsec");
    assert.ok(corridors.graph.get(Number(entry.entrySystemID)).includes(systemID), "one gate away");
  }
  for (const factionID of [500001, 500002, 500003, 500004]) {
    assert.ok((found.get(factionID) || 0) > 0, `empire ${factionID} has lever victim systems`);
  }
});

// b25 option B proof run: mode "any" adds victims a corridor road cannot reach but an any-lowsec road of at most
// 5 lowsec jumps can (Hasama, Caldari), and still leaves out systems over the limit (Khabi, Minmatar: 7).
test("real map, mode any: Hasama becomes a victim system, Khabi does not, every corridor victim stays one", { skip }, () => {
  const world = require("../src/space/worldData");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world);
  const rights = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(world);
  const lever = require("../src/_secondary/testRaidEmpireLowsec");
  const id = name => Number(world.getSolarSystems().find(s => String(s.solarSystemName) === name).solarSystemID);
  const victim = (systemID, factionID, mode) => lever.isVictim({ family: "hauler", currentSystemID: systemID },
    { factionOf: () => factionID, corridors, rights, mode, maxJumps: 5 });
  assert.equal(victim(id("Hasama"), 500001, "corridor"), false);
  assert.equal(victim(id("Hasama"), 500001, "any"), true);
  assert.equal(victim(id("Khabi"), 500002, "any"), false);
  assert.equal(victim(id("Liparer"), 500003, "any"), true);
  for (const systemID of corridors.admittedSystemIDs()) for (const factionID of [500001, 500002, 500003, 500004]) {
    if (victim(systemID, factionID, "corridor")) assert.equal(victim(systemID, factionID, "any"), true, `${systemID}/${factionID}`);
  }
});
