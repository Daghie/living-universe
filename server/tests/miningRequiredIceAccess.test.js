"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createRequiredIceRoutes, ownsRequiredIceTrip } = require("../src/_secondary/requiredIceRoutes");
const reach = require("../src/space/npc/ambientTraffic/territoryReach");

function fixture() {
  const graph = new Map([[1, [2]], [2, [1, 3]], [3, [2, 4]], [4, [3, 5]], [5, [4, 6]], [6, [5, 7]], [7, [6]]]);
  const bands = { 1: "highsec", 2: "highsec", 3: "highsec", 4: "highsec", 5: "lowsec", 6: "nullsec", 7: "lowsec" };
  let walks = 0;
  const access = createRequiredIceRoutes({
    empire: { permits: (faction, id) => Number(id) === Number(faction) - 500000 },
    corridors: { graph, excludes: id => id === 7, classify: id => bands[id],
      corridorsFor: id => id === 5 ? [{ entries: [{ factionID: 500001 }] }] : [] },
    reach: { ...reach, reach(...args) { walks++; return reach.reach(...args); } }, revision: () => 1,
  });
  return { access, walks: () => walks };
}

test("all four empires may source required isotopes across audited empire highsec", () => {
  const { access } = fixture();
  for (const faction of [500001, 500002, 500003, 500004]) {
    for (const system of [1, 2, 3, 4]) assert.equal(access.canMine(faction, system), true);
    assert.deepEqual(access.path(faction, 1, 4), [1, 2, 3, 4]);
  }
});
test("empire lowsec sources still require an existing faction corridor, with no nullsec expansion", () => {
  const { access } = fixture();
  assert.equal(access.canMine(500001, 5), true);
  assert.equal(access.canMine(500002, 5), false);
  assert.equal(access.canMine(500001, 6), false);
  assert.equal(access.path(500001, 1, 6), null);
});
test("all five pirates can use foreign lowsec/nullsec ice and cannot mine empire highsec", () => {
  const { access } = fixture();
  for (const faction of [500010, 500011, 500012, 500019, 500020]) {
    assert.equal(access.canMine(faction, 5), true);
    assert.equal(access.canMine(faction, 6), true);
    for (const system of [1, 2, 3, 4]) assert.equal(access.canMine(faction, system), false);
    assert.deepEqual(access.path(faction, 6, 5), [6, 5]);
  }
});
test("pirate required-ice routes never enter empire highsec, including transit", () => {
  const { access } = fixture();
  for (const faction of [500010, 500011, 500012, 500019, 500020]) {
    assert.equal(access.path(faction, 1, 6), null, "a highsec origin cannot authorize a pirate ice journey");
    assert.equal(access.path(faction, 6, 1), null, "a pirate ice journey cannot return through highsec");
    assert.equal(access.permits(faction, [6, 5, 4]), false, "saved journeys retain the same transit restriction");
  }
});
test("pirate required ice uses a longer low/null route instead of a highsec shortcut", () => {
  const graph = new Map([[10, [11, 13]], [11, [10, 12]], [12, [11, 14]], [13, [10, 14]], [14, [13, 12]]]);
  const access = createRequiredIceRoutes({ empire: { permits: () => true },
    corridors: { graph, excludes: () => false, classify: id => id === 11 ? "highsec" : "lowsec" },
    reach, revision: () => 1 });
  assert.deepEqual(access.path(500020, 10, 12), [10, 13, 14, 12]);
  assert.equal(access.permits(500020, [10, 11, 12]), false);
});
test("required ice retains excluded-space and reciprocal gate checks", () => {
  const { access } = fixture();
  assert.equal(access.canMine(500020, 7), false);
  assert.equal(access.canMine(500001, 99), false);
  assert.equal(access.permits(500001, [1, 3]), false);
  assert.equal(access.permits(500020, [6, 7]), false);
  assert.equal(access.permits(500001, [1, 2, 3, 4, 5]), true);
});
test("ice route trees are shared by source and transit policy, without sharing live claims", () => {
  const { access, walks } = fixture();
  access.path(500001, 1, 4);
  access.path(500004, 1, 3);
  assert.equal(walks(), 1);
  const first = access.path(500001, 1, 4); first.pop();
  assert.deepEqual(access.path(500001, 1, 4), [1, 2, 3, 4]);
  access.path(500020, 6, 5);
  assert.equal(walks(), 2);
});
test("cross-space permission belongs only to an active required ice journey of the same owner", () => {
  const flight = { family: "miner", homeFactionID: 500001, missionJourney: { kind: "known_space_ice", ownerID: "ice-1" },
    knownSpaceIceExpedition: { requiredIceSupply: true, resourceFamily: "ice", ownerID: "ice-1", factionID: 500001, status: "outbound" } };
  assert.equal(ownsRequiredIceTrip(flight), true);
  for (const [field, value] of [["requiredIceSupply", false], ["resourceFamily", "ore"], ["factionID", 500004], ["ownerID", "ice-2"], ["status", "complete"]]) {
    assert.equal(ownsRequiredIceTrip({ ...flight, knownSpaceIceExpedition: { ...flight.knownSpaceIceExpedition, [field]: value } }), false, field);
  }
  assert.equal(ownsRequiredIceTrip(flight, "lowsec_mining"), false);
});
