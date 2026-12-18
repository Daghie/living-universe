"use strict";
// b25 draft option B on the real map (VERDICT 15 Nov fix 2): the three refused raid systems of
// #443/#285, from each empire's nearest own highsec, with livingConflictEmpireLowsecResponseAnyLowsec
// OFF (today) and ON. What the map says (all three are on their empire's own corridor):
// - Liparer (Amarr): 1 lowsec jump, road today already; LUC-20 was refused for strength, not road.
// - Hasama (Caldari): 2 lowsec jumps, the middle one off the Caldari corridor: refused today, road ON.
// - Khabi (Minmatar): 7 lowsec jumps from the nearest Minmatar highsec: over the 5-jump limit, refused
//   either way (B keeps the limit; only raising it past 5 would reach Khabi).
const CASES = [["Amarr", 500003, "Liparer", true, true, 1], ["Caldari", 500001, "Hasama", false, true, 2],
  ["Minmatar", 500002, "Khabi", false, false, 7]];
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;


function setup(world, factionID, targetID, anyLowsec) {
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world);
  const rights = require("../src/space/npc/ambientTraffic/livingEmpireTerritory").forWorld(world);
  // The nearest own highsec system, by gates through lowsec only.
  const seen = new Map([[targetID, null]]), queue = [targetID];
  let home = null;
  while (queue.length && !home) {
    const id = queue.shift();
    for (const next of corridors.graph.get(id) || []) {
      if (seen.has(next)) continue;
      seen.set(next, id);
      if (corridors.classify(next) === "highsec") { if (rights.permits(factionID, next)) { home = next; break; } continue; }
      if (corridors.classify(next) === "lowsec") queue.push(next);
    }
  }
  assert.ok(home, "an own highsec system reaches the target through lowsec");
  const navy = { flightID: "navy", family: "police", homeFactionID: factionID, homeCorporationID: 10,
    currentSystemID: home, actorIDs: ["navy"],
    missionJourney: { ownerID: "raid", kind: "security_response", status: "outbound", home: { systemID: home } } };
  const client = { flightID: "miner", family: "miner", homeFactionID: factionID, homeCorporationID: 20,
    missionJourney: { kind: "known_space_ice", ownerID: "trip", status: "outbound" } };
  const state = { flights: { navy, miner: client }, actors: {},
    encounters: { raid: { encounterID: "raid", phase: "active", defenderFlightID: "miner", targetSystemID: targetID } },
    corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [
      { corporationID: 10, factionID, specialty: "security", bases: [{ stationID: 1, systemID: home, operatingSystemIDs: [home] }] },
      { corporationID: 20, factionID, specialty: "mining", bases: [] }] } };
  permission.configure(state, () => 5, () => anyLowsec);
  const ids = permission.route(state, navy, home, targetID, world, "security_response");
  return { ids, home, corridors, lowsecToHome: [...seen.keys()].length && (() => {
    let n = 0; for (let x = seen.get(home); x != null; x = seen.get(x)) n++; return n; })() };
}

for (const [empire, factionID, name, today, withB, jumps] of CASES) {
  test(`real map: ${empire} police road to ${name} (off: ${today ? "road" : "refused"}; on: ${withB ? "road" : "refused"})`, { skip }, () => {
    const world = require("../src/space/worldData");
    const target = world.getSolarSystems().find(s => String(s.solarSystemName) === name);
    assert.ok(target, name);
    const targetID = Number(target.solarSystemID);
    const off = setup(world, factionID, targetID, false), on = setup(world, factionID, targetID, true);
    assert.equal(on.lowsecToHome, jumps, `${name} is ${jumps} lowsec jumps from the nearest ${empire} highsec`);
    assert.equal(Boolean(off.ids), today, `setting off: as today`);
    assert.equal(Boolean(on.ids), withB, `setting on`);
    if (on.ids) {
      assert.equal(on.ids[0], on.home);
      assert.equal(on.ids.at(-1), targetID);
      assert.ok(on.ids.filter(id => on.corridors.classify(id) === "lowsec").length <= 5);
    }
  });
}
