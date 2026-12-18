"use strict";

// Must precede every product import: the flight families reach the traffic
// doctrine catalogs, and those now resolve their fits against the item
// registry while they load rather than trusting the type IDs they were
// written with. That makes requiring one touch gameStore, which refuses to
// load in a node:test process that has not attested an isolated scratch store.
require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const FAMILIES_ROOT = path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/flightFamilies",
);

const flightFamilies = require(FAMILIES_ROOT);
const flightRoles = require(path.join(FAMILIES_ROOT, "roles"));

test("population budgets fund whole working fleets and never filler", () => {
  for (let target = 1; target <= 2000; target++) {
    const plan = flightFamilies.buildPopulationTemplates(target);
    assert.equal(plan.find(row => row.family === "shuttle").count, 0);
    assert.ok(plan.reduce((sum, row) => sum + row.count * row.size, 0) <= target);
    assert.ok(plan.filter(row => row.count).every(row => row.size >= 3));
  }
  const freight = flightFamilies.buildPopulationTemplates(1000).find(row => row.family === "hauler");
  assert.deepEqual(freight, { family: "hauler", count: 117, size: 3 });
});

test("emission order fixes the flight and actor numbering", () => {
  assert.deepEqual(
    flightFamilies.listFamilies().map((family) => family.key),
    ["shuttle", "hauler", "convoy", "police", "defence", "escort", "miner", "pirate", "salvage"],
  );
});

test("freight plans after mining and security", () => {
  const order = flightFamilies.listFamiliesForPlanning().map((family) => family.key);
  assert.ok(order.indexOf("convoy") < order.indexOf("hauler"));
  assert.ok(order.indexOf("hauler") < order.indexOf("shuttle"));
  assert.equal(order[order.length - 1], "shuttle");
});

test("spawn-group bands spread a family across its equipment tiers", () => {
  const groups = flightFamilies.LIVING_UNIVERSE_GROUPS;
  assert.equal(flightFamilies.chooseBandGroup("hauler", 0, 100), groups.haulerCivilian);
  assert.equal(flightFamilies.chooseBandGroup("hauler", 99, 100), groups.haulerTrunk);
  // Families with a single band ignore the percentile entirely.
  assert.equal(flightFamilies.chooseBandGroup("shuttle", 7, 9), groups.shuttle);
  assert.equal(flightFamilies.chooseBandGroup("convoy", 7, 9), groups.convoySecure);
});

test("a tiered family climbs one ladder instead of sitting in a percentile band", () => {
  const groups = flightFamilies.LIVING_UNIVERSE_GROUPS;
  // 100 mining wings: 7 low-security and 6 ice come off the top as their own
  // lines of work, and the 87 left are dealt the four tiers on the pilot
  // weights -- roughly 20/40/30/10 of 87.
  const wings = Array.from({ length: 100 }, (_, index) => (
    flightFamilies.chooseBandGroup("miner", index, 100)
  ));
  const count = (group) => wings.filter((wing) => wing === group).length;
  assert.equal(count(groups.minerLowsec), 7);
  assert.equal(count(groups.minerIce), 6);
  assert.equal(count(groups.minerStandard) + count(groups.minerBarge) +
    count(groups.minerExhumer) + count(groups.minerElite), 87);
  // Greenest first, and the ladder is in order: Ventures, then barges, then
  // exhumers, then exhumers with an Orca over them.
  assert.deepEqual([...new Set(wings)], [
    groups.minerLowsec, groups.minerIce,
    groups.minerStandard, groups.minerBarge, groups.minerExhumer, groups.minerElite,
  ]);
  assert.ok(count(groups.minerBarge) > count(groups.minerStandard));
  assert.ok(count(groups.minerStandard) > count(groups.minerElite));

  // The tier the wing was dealt is readable on its own, which is what the
  // population stamps onto the wing's pilots.
  assert.equal(flightFamilies.chooseFlightTier("miner", 0, 100), "");
  assert.equal(flightFamilies.chooseFlightTier("miner", 13, 100), "entry");
  assert.equal(flightFamilies.chooseFlightTier("miner", 99, 100), "specialist");
  assert.equal(flightFamilies.chooseFlightTier("hauler", 0, 100), "");

  // Patrols climb the same four rungs, and defence inherits the whole table.
  assert.equal(flightFamilies.chooseBandGroup("police", 0, 100), groups.policeRookie);
  assert.equal(flightFamilies.chooseBandGroup("police", 99, 100), groups.policeCommand);
  assert.equal(flightFamilies.chooseBandGroup("defence", 0, 100), groups.policeRookie);
  // A single wing gets the tier the weights make most likely, which is
  // `competent` on 20/40/30/10 -- largest remainder, exactly as one pilot would
  // be dealt. Not the elite rung, which is the failure the tiering exists to end.
  assert.equal(flightFamilies.chooseFlightTier("police", 0, 1), "competent");
  assert.equal(flightFamilies.chooseBandGroup("police", 0, 1), groups.policeStandard);
});

test("every family says how strong each of its fleets is, ladder or no ladder", () => {
  const groups = flightFamilies.LIVING_UNIVERSE_GROUPS;
  // The ladder's four rungs, in order, for the family the ladder was written
  // for: Ventures, barges, exhumers, exhumers under an Orca.
  assert.equal(flightFamilies.flightRung("miner", groups.minerStandard), 1);
  assert.equal(flightFamilies.flightRung("miner", groups.minerBarge), 2);
  assert.equal(flightFamilies.flightRung("miner", groups.minerExhumer), 3);
  assert.equal(flightFamilies.flightRung("miner", groups.minerElite), 4);
  // The reserved lines of work have no tier and are still placed, because a
  // Mackinaw wing under an Orca is not first-rung work whatever it is mining.
  assert.equal(flightFamilies.chooseFlightTier("miner", 0, 100), "");
  assert.equal(flightFamilies.flightRung("miner", groups.minerLowsec), 3);
  assert.equal(flightFamilies.flightRung("miner", groups.minerIce), 4);

  // And so does a family with no ladder at all, which is the case the badge
  // used to answer by reading the best pilot in the fleet.
  assert.equal(flightFamilies.flightRung("hauler", groups.haulerCivilian), 1);
  assert.equal(flightFamilies.flightRung("hauler", groups.haulerTrunk), 4);
  assert.equal(flightFamilies.flightRung("convoy", groups.convoySecure), 3);
  assert.equal(flightFamilies.flightRung("pirate", groups.pirateCommand), 4);
  assert.equal(flightFamilies.flightRung("shuttle", groups.shuttle), 1);

  // A group the family does not fly, and a family nobody registered, are both
  // "cannot say" rather than "first rung".
  assert.equal(flightFamilies.flightRung("hauler", groups.minerElite), 0);
  assert.equal(flightFamilies.flightRung("salvager", groups.shuttle), 0);
});

test("an unregistered family is an error, not a silent shuttle", () => {
  assert.throws(
    () => flightFamilies.chooseBandGroup("salvager", 0, 1),
    /not registered/,
  );
  assert.equal(flightFamilies.getFamily("salvager"), null);
  assert.equal(flightFamilies.hasFamily("salvager"), false);
});

test("roaming hostility is symmetric and comes from the descriptors", () => {
  assert.equal(flightFamilies.areFamiliesHostile("pirate", "police"), true);
  assert.equal(flightFamilies.areFamiliesHostile("police", "pirate"), true);
  assert.equal(flightFamilies.areFamiliesHostile("pirate", "hauler"), false);
  assert.equal(flightFamilies.areFamiliesHostile("miner", "shuttle"), false);
  assert.equal(flightFamilies.areFamiliesHostile("pirate", "salvager"), false);
});

test("the roaming contest has exactly two named sides", () => {
  const sides = flightFamilies.getRoamingSides();
  assert.equal(sides.aggressor.key, "pirate");
  assert.equal(sides.responder.key, "police");
  assert.deepEqual(
    flightFamilies.listRoamingFamilies().map((family) => family.key).sort(),
    ["pirate", "police"],
  );
});

test("crew roles are a separate axis from flight families", () => {
  assert.deepEqual(
    flightRoles.buildCapabilities("miner"),
    ["mining", "resource_survey", "industrial_haul", "shuttle"],
  );
  // An unknown role gets itself as its only capability.
  assert.deepEqual(flightRoles.buildCapabilities("cartographer"), ["cartographer"]);
  assert.deepEqual(flightRoles.buildCapabilities(null), ["traffic"]);
  assert.equal(flightRoles.getShipDisplaySuffix("police"), "Patrol");
  assert.equal(flightRoles.getShipDisplaySuffix("cartographer"), "Shuttle");
  assert.equal(flightRoles.isArmedResponder("escort"), true);
  assert.equal(flightRoles.isArmedResponder("police"), true);
  assert.equal(flightRoles.isArmedResponder("miner"), false);
});

// Owner, 29 Oct 2026: a combat wing Merlin (typeID 603) was killed as "Salvation Angels
// Shuttle 3263". Roles with no suffix of their own fell back to "Shuttle", so a hull flown
// by an armed or working role was labelled as a shuttle in space. Only real shuttle and
// capsuleer-traffic roles may read as one.
test("combat and salvager hulls are not labelled as shuttles", () => {
  for (const role of ["combat", "salvager"]) {
    assert.notEqual(flightRoles.getShipDisplaySuffix(role), "Shuttle", role);
  }
});

test("capability arrays are copies, so a caller cannot poison the table", () => {
  const first = flightRoles.buildCapabilities("miner");
  first.push("wormhole_survey");
  assert.deepEqual(
    flightRoles.buildCapabilities("miner"),
    ["mining", "resource_survey", "industrial_haul", "shuttle"],
  );
});

test("a malformed descriptor is rejected at registration", () => {
  const valid = {
    key: "scratch_valid",
    planOrder: 5,
    emitOrder: 5,
    shipsPerFlight: 1,
    planShips: () => 0,
    bands: [{ group: "shuttle", rung: 1 }],
    assignment: "scratch",
  };
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, key: undefined }),
    /missing required field "key"/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, planShips: "soon" }),
    /planShips must be a function/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, bands: [{ group: "no_such_group", rung: 1 }] }),
    /unknown spawn group/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, bands: [{ group: "shuttle" }] }),
    /must declare a rung from 1 to 4/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      bands: [{ upTo: 50, group: "shuttle", rung: 1 }],
    }),
    /last band must be the catch-all/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, key: "pirate" }),
    /already registered/,
  );

  // Two tables claiming the same decision is refused in both directions, and a
  // ladder with a missing rung is not a ladder.
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, bands: undefined }),
    /exactly one of "bands" or "tiers"/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      tiers: { entry: "shuttle", competent: "shuttle", experienced: "shuttle", specialist: "shuttle" },
    }),
    /exactly one of "bands" or "tiers"/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      bands: undefined,
      tiers: { entry: "shuttle", competent: "shuttle", experienced: "shuttle" },
    }),
    /tier "specialist" references unknown spawn group/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      reservedBands: [{ upTo: 10, group: "shuttle", rung: 1 }],
    }),
    /reservedBands without a tier ladder/,
  );
});

// A second family claiming a roaming side used to register cleanly and then throw from
// getRoamingSides() inside the Living Universe tick, where space/runtime.js catches it and
// downgrades a dead tick to one log.warn every 100 ms. The refusal has to happen here.
test("a second claim on a roaming side is refused at registration", () => {
  const valid = {
    key: "scratch_roamer",
    planOrder: 7,
    emitOrder: 7,
    shipsPerFlight: 2,
    planShips: () => 0,
    bands: [{ group: "shuttle", rung: 1 }],
    assignment: "scratch",
  };
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      roams: true,
      roamingSide: "aggressor",
    }),
    /both claim the aggressor roaming side/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      roams: true,
      roamingSide: "responder",
    }),
    /both claim the responder roaming side/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({ ...valid, roams: true }),
    /roams but declares no valid roamingSide/,
  );
  assert.throws(
    () => flightFamilies.registerFlightFamily({
      ...valid,
      roams: true,
      roamingSide: "bystander",
    }),
    /roams but declares no valid roamingSide/,
  );

  // Refused means not registered: the tick-path accessor still sees the two real sides,
  // and nothing was left behind for the next test to trip over.
  assert.equal(flightFamilies.hasFamily("scratch_roamer"), false);
  const sides = flightFamilies.getRoamingSides();
  assert.equal(sides.aggressor.key, "pirate");
  assert.equal(sides.responder.key, "police");
  assert.deepEqual(
    flightFamilies.listRoamingFamilies().map((family) => family.key).sort(),
    ["pirate", "police"],
  );
});

// Runs last: it mutates the process-wide registry, which is the point.
test("adding a family is one descriptor and nothing else", () => {
  const before = flightFamilies.buildPopulationTemplates(400);
  assert.equal(before.length, 9);
  assert.equal(before.some((row) => row.family === "salvager"), false);

  flightFamilies.registerFlightFamily({
    key: "salvager",
    planOrder: 15,
    emitOrder: 55,
    shipsPerFlight: 2,
    planShips: (target, { quantiseShips }) => quantiseShips(target, 0.05, 2),
    bands: [
      { upTo: 70, group: "haulerCivilian", rung: 1 },
      { group: "haulerSecure", rung: 3 },
    ],
    assignment: "salvaging",
    hostileTo: ["pirate"],
  });

  const after = flightFamilies.buildPopulationTemplates(400);
  assert.equal(after.length, 10);

  const salvager = after.find((row) => row.family === "salvager");
  assert.deepEqual(salvager, { family: "salvager", count: 10, size: 2 });

  // It lands between miner and pirate, as its emitOrder asks.
  assert.deepEqual(
    after.map((row) => row.family),
    ["shuttle", "hauler", "convoy", "police", "defence", "escort", "miner", "salvager", "pirate", "salvage"],
  );

  // Its ships reduce the ordinary freight budget; whole fleets still fit.
  for (const row of after) {
    if (row.family === "salvager" || row.family === "hauler") continue;
    const previous = before.find((entry) => entry.family === row.family);
    assert.deepEqual(row, previous, `${row.family} should not have moved`);
  }
  assert.ok(after.find(row => row.family === "hauler").count < before.find(row => row.family === "hauler").count);
  assert.ok(after.reduce((sum, row) => sum + row.size * row.count, 0) <= 400);

  // The behaviour it declared is live without touching the runtime.
  assert.equal(flightFamilies.areFamiliesHostile("salvager", "pirate"), true);
  assert.equal(flightFamilies.areFamiliesHostile("pirate", "salvager"), true);
  assert.equal(
    flightFamilies.chooseBandGroup("salvager", 0, 10),
    flightFamilies.LIVING_UNIVERSE_GROUPS.haulerCivilian,
  );
  assert.equal(flightFamilies.getFamily("salvager").assignment, "salvaging");
});
