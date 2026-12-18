"use strict";
// b25 draft option B (#443 product proposal 2, as offered to the owner): an empire police response
// may travel through ANY lowsec system to reach its own faction's ship, still at most
// livingConflictEmpireLowsecResponseMaxJumps lowsec jumps.
// livingConflictEmpireLowsecResponseAnyLowsec: shipped default true (owner 15 Nov, B6); false = every lowsec hop
// on an own corridor (pre-b25, also what a hand-built config without the key gets).
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const territory = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
const empire = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
// Synthetic road 1-2-3 (own highsec) then lowsec 4-5-6; only `corridor` systems carry a Caldari entry.
function fixture(t, { corridor = [6], lowsec = 3, anyLowsec } = {}) {
  const ids = Array.from({ length: 3 + lowsec }, (_, i) => i + 1);
  const graph = new Map(ids.map(id => [id, ids.filter(n => Math.abs(n - id) === 1)]));
  const authority = { graph, classify: id => id <= 3 ? "highsec" : "lowsec",
    corridorsFor: id => corridor.includes(id) ? [{ entries: [{ factionID: 500003 }] }] :
      id > 3 ? [{ entries: [{ factionID: 500010 }] }] : [] };
  const rights = { permits: (faction, id) => faction === 500003 && id <= 3, area: () => new Map() };
  t.mock.method(corridors, "forWorld", () => authority);
  t.mock.method(empire, "forWorld", () => rights);
  const world = { getStationByID: () => null, getSolarSystemByID: id => ({ solarSystemID: id, security: id <= 3 ? .7 : .3 }) };
  const flight = { flightID: "navy", family: "police", homeFactionID: 500003, homeCorporationID: 10,
    operationalBaseStationID: 100, currentSystemID: 1, actorIDs: ["navy"],
    missionJourney: { ownerID: "raid", kind: "security_response", status: "outbound", systemIDs: ids,
      home: { systemID: 1 }, destination: { systemID: ids.at(-1) } } };
  const client = { flightID: "hauler", family: "hauler", homeFactionID: 500003,
    homeCorporationID: 20, missionJourney: { kind: "freight", ownerID: "delivery", status: "outbound" } };
  const state = { flights: { navy: flight, hauler: client }, actors: {},
    encounters: { raid: { encounterID: "raid", phase: "active", defenderFlightID: "hauler", targetSystemID: ids.at(-1) } },
    corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [
      { corporationID: 10, factionID: 500003, specialty: "security", bases: [
        { stationID: 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }] },
      { corporationID: 20, factionID: 500003, specialty: "hauling", bases: [] } ] } };
  if (anyLowsec !== undefined) permission.configure(state, () => 5, () => anyLowsec);
  const route = (source = flight.currentSystemID, target = ids.at(-1)) => territory.pathFor(state, flight,
    source, target, world, () => ids, "security_response");
  return { ids, state, flight, world, route };
}

test("B0 unset or off: a lowsec hop outside the own corridor refuses the road (today)", t => {
  assert.equal(fixture(t).route(), null);
  assert.equal(fixture(t, { anyLowsec: false }).route(), null);
  assert.deepEqual(fixture(t, { corridor: [4, 5, 6] }).route(), [1, 2, 3, 4, 5, 6], "an all-corridor road still passes");
});
test("B1 on: the road may cross other lowsec on the way to a raid in the own corridor", t => {
  const f = fixture(t, { anyLowsec: true });
  assert.deepEqual(f.route(), f.ids);
  assert.equal(territory.allowsMissionRoute(f.state, f.flight, f.ids, f.world), true);
});
// Changed with the 15 Nov review: B2 required the raid system on the own corridor; the owner was
// offered "any lowsec". Off stays as today (B0, which also covers a raid off the corridor below).
test("B2 on: a raid outside the own corridor is reachable; off it is not (today)", t => {
  assert.deepEqual(fixture(t, { anyLowsec: true, corridor: [] }).route(), [1, 2, 3, 4, 5, 6]);
  assert.equal(fixture(t, { anyLowsec: false, corridor: [4, 5] }).route(), null);
});
test("B5 on: another faction's ship still grants no road", t => {
  const f = fixture(t, { anyLowsec: true });
  f.state.flights.hauler.homeFactionID = 500001;
  f.state.corporateTerritories.corporations[1].factionID = 500001;
  assert.equal(f.route(), null);
});
test("B3 on: the lowsec jump cap still holds", t => {
  assert.equal(fixture(t, { anyLowsec: true, lowsec: 6, corridor: [9] }).route(), null);
});
test("B4 a wing sent under the setting may still fly home after it is switched off", t => {
  const f = fixture(t, { anyLowsec: true });
  assert.deepEqual(f.route(), f.ids);
  permission.configure(f.state, () => 5, () => false);
  f.flight.currentSystemID = 6;
  f.state.encounters.raid.phase = "resolved";
  assert.deepEqual(f.route(6, 1), [6, 5, 4, 3, 2, 1]);
});

// b25 owner ruling 15 Nov: option B ships ON, and the 5-lowsec-jump limit stays.
test("B6 shipped defaults: any lowsec is on and the limit stays 5 (5 lowsec jumps pass, 6 do not)", t => {
  const schema = require("../src/config/schema");
  const value = key => schema.find(entry => entry.key === key)?.defaultValue;
  assert.equal(value("livingConflictEmpireLowsecResponseAnyLowsec"), true);
  assert.equal(value("livingConflictEmpireLowsecResponseMaxJumps"), 5);
  const shipped = (lowsec, corridor) => {
    const f = fixture(t, { lowsec, corridor });
    permission.configure(f.state, () => value("livingConflictEmpireLowsecResponseMaxJumps"),
      () => value("livingConflictEmpireLowsecResponseAnyLowsec"));
    return f;
  };
  const five = shipped(5, []);
  assert.deepEqual(five.route(), five.ids, "five lowsec jumps, none on an own corridor: allowed");
  assert.equal(shipped(6, []).route(), null, "a sixth lowsec jump is still refused");
});
