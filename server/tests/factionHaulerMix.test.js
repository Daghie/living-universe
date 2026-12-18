"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { chooseHaulerBand, countRolePacks, createFactionHaulerMix } = require("../src/_secondary/factionHaulerMix");
const bands = require("../src/space/npc/ambientTraffic/flightFamilies/families/hauler").bands;
const actorLoadout = require("../src/space/npc/governance/actorLoadout");
const reference = require("./helpers/referenceData").linkReferenceData();

test("each faction independently gets the existing 55/27/12/5/1 crew deal", () => {
  for (const faction of [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020]) {
    const counts = Object.fromEntries(bands.map(band => [band.group, 0]));
    for (let index = 0; index < 100; index++) counts[chooseHaulerBand(bands, index, 100)]++;
    assert.deepEqual(Object.values(counts), [55, 27, 12, 5, 1], String(faction));
  }
  assert.equal(chooseHaulerBand(bands, 0, 1), "haulerCivilian");
});

test("the mix counts both one-pilot tail crews when no two-pilot pack exists", () => {
  assert.equal(countRolePacks(86, [1, 3]), 30);
  assert.equal(countRolePacks(87, [1, 3]), 29);
  assert.equal(countRolePacks(88, [1, 3]), 30);
  assert.equal(countRolePacks(89, [1, 3]), 31);
  assert.equal(countRolePacks(86, [1, 2, 3]), 29);
  const total = countRolePacks(86, [1, 3]);
  assert.equal(chooseHaulerBand(bands, 16, total), "haulerCivilian", "an exact 55 percent boundary stays in its band");
  assert.equal(chooseHaulerBand(bands, total - 1, total), "haulerSecure");
});

test("an absent faction size falls to the next smaller catalogue size", () => {
  const attempted = [];
  const mix = createFactionHaulerMix({ bands,
    getGroupID: (_race, key, faction) => { attempted.push([faction, key]); return key === "haulerBulk" ? key : null; },
    expandGroup: () => [1, 2, 3],
  });
  assert.equal(mix.select(500011, 2, "haulerTrunk").groupKey, "haulerBulk");
  assert.deepEqual(attempted, [[500011, "haulerTrunk"], [500011, "haulerSecure"], [500011, "haulerBulk"]]);
});

test("small starter supply and a refused larger issue do not mint a larger hull", () => {
  const small = { doctrineID: "small", shipTypeID: 10, equipmentBand: "civilian", pilotSkills: [], logisticsProfile: { logisticsClass: "feeder" } };
  const mix = createFactionHaulerMix({ bands, getDoctrine: id => id === "small" ? small : null,
    getProfileID: id => id, actorLoadout });
  const pilot = { actorID: "new", doctrineID: "large", profileID: "large", shipTypeID: 20,
    haulerMixVersion: 1, haulerSmallDoctrineID: "small", pilotSkills: [{ typeID: 1, level: 5 }] };
  assert.equal(mix.genesisActor(pilot).shipTypeID, 10);
  assert.equal(pilot.shipTypeID, 20);
  const original = structuredClone(pilot);
  assert.equal(mix.drawFallback(pilot, () => "refused", {}), false);
  assert.deepEqual(pilot, original, "no finite small fit means no actor mutation");
  const draws = [];
  assert.equal(mix.drawFallback(pilot, (actor, hull) => { draws.push(hull); actor.stockReservationID = "finite-small"; return "drawn"; }, {}), true);
  assert.deepEqual(draws, [10]);
  assert.equal(pilot.shipTypeID, 10);
  assert.equal(pilot.primaryShipTypeID, 20);
  assert.equal(pilot.stockReservationID, "finite-small");
  assert.deepEqual(pilot.pilotSkills, original.pilotSkills);
});

test("a saved Badger without a new-crew marker has no reship or extra grant", () => {
  const mix = createFactionHaulerMix({ bands, getDoctrine: () => { throw Error("OLD_CREW_LOOKUP"); }, actorLoadout });
  const pilot = { actorID: "old", shipTypeID: 648, doctrineID: "saved-badger" };
  assert.equal(mix.genesisActor(pilot), pilot);
  assert.equal(mix.smallDoctrine(pilot), null);
  assert.equal(mix.drawFallback(pilot, () => { throw Error("OLD_CREW_DRAW"); }, {}), false);
});

test("all size classes accept unrestricted work under the 21 October owner travel rule", () => {
  // CHANGELOG: all haulers may leave home at any distance; shipment custody
  // provides the mandatory escort. Size still controls fit, hold and value.
  const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
  for (const [logisticsClass, lowSecurityAccess] of [["feeder", false], ["regional", false],
    ["bulk", false], ["secure", true], ["trunk", false]]) {
    const profile = { logisticsClass, lowSecurityAccess };
    for (const jumps of [1, 2, 3, 6, 7, 12, 13, 40]) {
      const routeClass = jumps <= 2 ? "feeder" : jumps <= 6 ? "regional" : jumps <= 12 ? "bulk" : "trunk";
      const allowedLogisticsClasses = routeClass === "feeder" ? ["feeder", "regional", "bulk", "secure", "trunk"]
        : routeClass === "regional" ? ["regional", "bulk", "secure", "trunk"] : ["bulk", "secure", "trunk"];
      const route = { riskBand: "highsec", allowedLogisticsClasses };
      assert.equal(planner.routeSupportsProfile(route, profile), true);
      assert.equal(planner.routeSupportsProfile(route, { ...profile, allowsDomesticRoute: () => true }), true);
    }
    assert.equal(planner.routeSupportsProfile({ riskBand: "lowsec", allowedLogisticsClasses: ["secure"] }, profile), true);
    assert.equal(planner.routeSupportsProfile({ riskBand: "lowsec", allowedLogisticsClasses: ["secure"] },
      { ...profile, allowsDomesticRoute: () => true }), true, "outside-home protection is enforced by the trip owner");
  }
  assert.equal(planner.routeSupportsProfile({ riskBand: "highsec", allowedLogisticsClasses: ["feeder"] },
    { logisticsClass: "unavailable-hold", allowsDomesticRoute: () => true }), false);
  assert.equal(planner.routeSupportsProfile(null, { logisticsClass: "feeder" }), false);
});

test("every selected size uses its intended named hull and a strictly legal existing fit", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const catalog = require("../src/space/npc/governance/regionalTrafficDoctrineCatalog");
  const author = require("../src/space/npc/governance/doctrineAuthoring");
  const validate = require("../src/space/npc/governance/npcDoctrineGovernance").validateDoctrine;
  const doctrines = new Map(catalog.getRegionalTrafficDoctrines().map(row => [row.doctrineID, row]));
  for (const empire of Object.values(catalog.EMPIRE_DEFINITIONS)) for (const [index, band] of bands.entries()) {
    const id = `regional_${empire.key}_${band.group.toLowerCase()}_v1`, doctrine = doctrines.get(id);
    assert.ok(doctrine, id);
    assert.equal(doctrine.shipTypeID, author.itemTypeIDByName(empire.haulers[index]), id);
    assert.equal(doctrine.role, "hauler");
    assert.equal(validate(doctrine).success, true, id);
  }
});
