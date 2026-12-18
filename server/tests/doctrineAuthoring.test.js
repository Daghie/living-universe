"use strict";

// The authoring surface itself: names in, type IDs out, and every way of
// getting it wrong refused at the point of writing rather than at spawn.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const reference = require("./helpers/referenceData").linkReferenceData();
// Every assertion here needs the item registry. On a machine with no generated
// world there is nothing to check against, so say so rather than pass silently.
const skip = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const {
  DoctrineAuthoringError,
  checkTypeConstantNames,
  constantNameMatchesItemName,
  defineDoctrine,
  defineLazyTypes,
  defineTypes,
  derivePilotSkills,
  finalizeDoctrine,
  itemTypeIDByName,
} = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/doctrineAuthoring",
));

// ---------------------------------------------------------------------------
// The declared spec surface
// ---------------------------------------------------------------------------

test("a field no doctrine declares is refused at authoring time", { skip }, () => {
  // Both authoring paths used to end in `...passthrough`, so this doctrine
  // would have loaded with no equipment band at all and a stray field beside
  // it. Nothing would have said so until the band policy came back null at
  // spawn, in a different file, months later.
  assert.throws(
    () => defineDoctrine({
      doctrineID: "scratch_typo_band",
      role: "escort",
      equipementBand: "elite",
      hull: "Caracal",
      modules: ["Damage Control II"],
    }),
    (error) => (
      error instanceof DoctrineAuthoringError &&
      error.data.reason === "UNKNOWN_DOCTRINE_FIELD" &&
      /equipementBand \(did you mean equipmentBand\?\)/.test(error.message)
    ),
  );

  // The legacy path is held to the same list.
  assert.throws(
    () => finalizeDoctrine({
      doctrineID: "scratch_typo_skills",
      role: "escort",
      equipmentBand: "elite",
      shipTypeID: 621,
      pilotSkils: { Drones: 5 },
    }),
    (error) => (
      error instanceof DoctrineAuthoringError &&
      error.data.reason === "UNKNOWN_DOCTRINE_FIELD"
    ),
  );
});

test("finalizeDoctrine refuses an illegal fit instead of loading it", { skip }, () => {
  // The guarantee this path did not have. `defineDoctrine` has refused an
  // illegal fit at require time since it was written; `finalizeDoctrine` never
  // called validateDoctrine at all, so 189 of the tree's 240 doctrines were
  // checked only by a sweep test in another directory.
  assert.throws(
    () => finalizeDoctrine({
      doctrineID: "scratch_frigate_guns_on_nothing",
      role: "escort",
      equipmentBand: "civilian",
      shipTypeID: 672, // Shuttle: no turret hardpoints, no powergrid to speak of
      modules: [{ typeID: 2410, quantity: 5 }], // Heavy Missile Launcher II
    }),
    (error) => (
      error instanceof DoctrineAuthoringError &&
      /is not a legal fit/.test(error.message)
    ),
  );
});

test("a skill override can say why it is there", { skip }, () => {
  // The provenance slot. An imported doctrine package carries a per-skill
  // `sources` naming the prerequisite chain that demanded the level; against a
  // bare number there was nowhere to put it.
  const skills = derivePilotSkills([621], {
    common: false,
    extraSkills: {
      Drones: { level: 5, sources: ["prerequisite:3452", "package:caldari_escort_v1"] },
      Navigation: 4,
    },
  });
  const byName = new Map(skills.map((entry) => [entry.name, entry]));

  assert.equal(byName.get("Drones").level, 5);
  assert.deepEqual(
    byName.get("Drones").sources,
    ["prerequisite:3452", "package:caldari_escort_v1"],
  );
  // A plain number still means the same level, and carries no provenance
  // rather than an empty one.
  assert.equal(byName.get("Navigation").level, 4);
  assert.equal("sources" in byName.get("Navigation"), false);
});

test("a constant identifier is checked against the item its number resolves to", { skip }, () => {
  // The words in a different order with different punctuation is a match;
  // a different calibre is not. This is the check that would have caught the
  // escort wings flying frigate guns on cruiser hulls.
  assert.equal(constantNameMatchesItemName("RAILGUN_125MM_II", "125mm Railgun II"), true);
  assert.equal(constantNameMatchesItemName("ONE_MN_AFTERBURNER_I", "1MN Afterburner I"), true);
  assert.equal(constantNameMatchesItemName("ONE_HUNDRED_MN_AFTERBURNER_II", "100MN Afterburner II"), true);
  assert.equal(constantNameMatchesItemName("RAILGUN_125MM_II", "150mm Railgun II"), false);
  assert.equal(constantNameMatchesItemName("HEAVY_MISSILE_LAUNCHER_II", "Light Missile Launcher II"), false);
});

test("names resolve to type IDs, and anything inexact throws", { skip }, () => {
  assert.equal(itemTypeIDByName("Caracal"), 621);
  assert.equal(itemTypeIDByName("Heavy Missile Launcher II"), 2410);

  // A typo.
  assert.throws(() => itemTypeIDByName("Carakal"), DoctrineAuthoringError);
  // A prefix of several real items. The registry's own lookup would fall back
  // to substring matching here; this must not.
  assert.throws(() => itemTypeIDByName("Heavy Missile Launcher"), DoctrineAuthoringError);
  // A type ID, which is the thing being taken off the authoring surface.
  assert.throws(() => itemTypeIDByName("2410"), DoctrineAuthoringError);
});

test("an exact name shared with unpublished rows still resolves to the real hull", { skip }, () => {
  // The tree carries four unpublished `♦ Caracal` placeholders that normalize
  // to the same name as the ship. Exactly one published item wins.
  const TYPE = defineTypes({ CARACAL: "Caracal", MOA: "Moa", MERLIN: "Merlin" });
  assert.deepEqual(TYPE, { CARACAL: 621, MOA: 623, MERLIN: 603 });
});

test("defineTypes reports every bad name at once", { skip }, () => {
  assert.throws(
    () => defineTypes({ GOOD: "Caracal", BAD_ONE: "Carakal", BAD_TWO: "Nonexistent Widget" }),
    (error) => {
      assert.ok(error instanceof DoctrineAuthoringError);
      assert.equal(error.data.failures.length, 2);
      return true;
    },
  );
});

test("defineLazyTypes resolves nothing until a constant is read", { skip }, () => {
  // The point of the lazy table: a catalog declares it at module scope, and
  // requiring that catalog must not cost a hundred registry lookups -- or fail
  // outright in a process that has no registry to look in.
  let reads = 0;
  const TYPE = defineLazyTypes(new Proxy({ CARACAL: "Caracal", MOA: "Moa" }, {
    ownKeys(target) {
      return Reflect.ownKeys(target);
    },
    get(target, key) {
      if (typeof key === "string" && key in target) {
        reads += 1;
      }
      return Reflect.get(target, key);
    },
  }));

  // Declaring it read the *keys* to build the getters, and no name yet.
  assert.equal(reads, 0);
  assert.equal(TYPE.CARACAL, 621);
  // Reading one resolves the whole table at once, which is what keeps
  // "every bad name reported together" true of the lazy form too.
  assert.ok(reads >= 2);

  const before = reads;
  assert.equal(TYPE.MOA, 623);
  assert.equal(reads, before, "a resolved table is not resolved again");
});

test("defineLazyTypes reports every bad name at once, on first read", { skip }, () => {
  const TYPE = defineLazyTypes({
    GOOD: "Caracal",
    BAD_ONE: "Carakal",
    BAD_TWO: "Nonexistent Widget",
  });
  // Declaring it is silent; reading any constant is what throws.
  assert.throws(
    () => TYPE.GOOD,
    (error) => {
      assert.ok(error instanceof DoctrineAuthoringError);
      assert.equal(error.data.failures.length, 2);
      return true;
    },
  );
});

test("pilot skills are derived from the fit, not typed", { skip }, () => {
  const skills = derivePilotSkills([621, 2410]); // Caracal, Heavy Missile Launcher II
  const byName = new Map(skills.map((entry) => [entry.name, entry.level]));

  // From the hull and the launcher.
  assert.ok(byName.has("Caldari Cruiser"));
  assert.ok(byName.has("Heavy Missiles"));
  // The support skills no module declares and every fit needs -- the gap
  // commit 397dd4d had to close by hand across the cruiser doctrines.
  assert.equal(byName.get("CPU Management"), 5);
  assert.equal(byName.get("Power Grid Management"), 5);

  // Every name matches its own type ID, which is what makes a stale authored
  // name impossible.
  const { resolveItemByTypeID } = require(path.join(
    repoRoot,
    "server/src/services/inventory/itemTypeRegistry",
  ));
  for (const entry of skills) {
    assert.equal(entry.name, resolveItemByTypeID(entry.typeID).name);
    assert.equal(resolveItemByTypeID(entry.typeID).categoryID, 16);
  }
});

test("a doctrine is written by name and validated on the spot", { skip }, () => {
  const doctrine = defineDoctrine({
    doctrineID: "test_escort_caracal_v1",
    role: "escort",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: [
      "Heavy Missile Launcher II x5",
      "Medium Shield Extender II x2",
      "10MN Afterburner II",
      "Ballistic Control System II x2",
      "Damage Control II",
    ],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" },
  });

  assert.equal(doctrine.shipTypeID, 621);
  assert.equal(doctrine.hullName, "Caracal");
  assert.equal(doctrine.modules.length, 5);

  // The charge knows which module it loads into without anyone saying so.
  assert.deepEqual(doctrine.charges[0].moduleTypeIDs, [2410]);
  assert.equal(doctrine.charges[0].quantityPerModule, 100);
});

// The three fleet fields effort 2 makes real.
//
// `fleetRole` and `fc` used to be nothing at all, and `engagementRange` was a
// promise effort 1 wrote down and never built. All three ride the untyped
// passthrough today, which means a typo in one is a doctrine that loads
// cleanly and behaves as though the field were absent.
//
// Note the name: it is `fleetRole`, not `role`. `role` is already a free-form
// descriptive string on doctrines across the tree -- "escort", "miner",
// "police" -- and typing it would refuse to load about forty fits that are
// perfectly correct.

test("the fleet fields are validated and land on the doctrine", { skip }, () => {
  const doctrine = defineDoctrine({
    doctrineID: "test_fleet_fields_caracal_v1",
    role: "escort",
    fleetRole: "tackle",
    engagementRange: 7_500,
    fc: true,
    equipmentBand: "elite",
    hull: "Caracal",
    modules: ["Heavy Missile Launcher II x5", "Damage Control II"],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" },
  });

  assert.equal(doctrine.fleetRole, "tackle");
  assert.equal(doctrine.engagementRangeMeters, 7_500);
  assert.equal(doctrine.fc, true);
  assert.equal(doctrine.role, "escort", "the descriptive role is untouched");
});

test("a fleet field that cannot mean anything refuses to load", { skip }, () => {
  const base = {
    role: "escort",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: ["Heavy Missile Launcher II x5", "Damage Control II"],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" },
  };

  // A role that is not one of the four. This is the whole point of typing the
  // field: "tackler" and "logistics" both read fine and both do nothing.
  assert.throws(
    () => defineDoctrine({ ...base, doctrineID: "test_bad_role_v1", fleetRole: "tackler" }),
    DoctrineAuthoringError,
  );
  // A range that is not a distance.
  assert.throws(
    () => defineDoctrine({ ...base, doctrineID: "test_bad_range_v1", engagementRange: -1 }),
    DoctrineAuthoringError,
  );
  assert.throws(
    () => defineDoctrine({ ...base, doctrineID: "test_bad_range2_v1", engagementRange: "far" }),
    DoctrineAuthoringError,
  );
  // A commander flag that is not a flag. `fc: "yes"` is truthy and would
  // silently elect the hull.
  assert.throws(
    () => defineDoctrine({ ...base, doctrineID: "test_bad_fc_v1", fc: "yes" }),
    DoctrineAuthoringError,
  );
});

test("a doctrine that declares none of the fleet fields is unchanged", { skip }, () => {
  const doctrine = defineDoctrine({
    doctrineID: "test_no_fleet_fields_v1",
    role: "escort",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: ["Heavy Missile Launcher II x5", "Damage Control II"],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x100" },
  });
  assert.equal(doctrine.fleetRole, undefined, "no role asserted is not a role");
  assert.equal(doctrine.engagementRangeMeters, undefined);
  assert.equal(doctrine.fc, undefined);
});

test("a fit that could not fly refuses to load", { skip }, () => {
  const base = {
    role: "escort",
    equipmentBand: "elite",
    hull: "Caracal",
  };

  // More launchers than the hull has hardpoints.
  assert.throws(() => defineDoctrine({
    ...base,
    doctrineID: "test_too_many_v1",
    modules: ["Heavy Missile Launcher II x9"],
  }), DoctrineAuthoringError);

  // Ammo for a gun this fit does not carry.
  assert.throws(() => defineDoctrine({
    ...base,
    doctrineID: "test_orphan_charge_v1",
    modules: ["Heavy Missile Launcher II x5"],
    charges: { "125mm Railgun II": "Antimatter Charge S x100" },
  }), DoctrineAuthoringError);

  // A misspelled module.
  assert.throws(() => defineDoctrine({
    ...base,
    doctrineID: "test_bad_module_v1",
    modules: ["Heavy Missle Launcher II x5"],
  }), DoctrineAuthoringError);
});

test("drone skills and defence flights follow the bay", { skip }, () => {
  const doctrine = defineDoctrine({
    doctrineID: "test_drone_boat_v1",
    role: "escort",
    equipmentBand: "elite",
    hull: "Vexor",
    modules: ["125mm Railgun II x2", "Damage Control II"],
    charges: { "125mm Railgun II": "Antimatter Charge S x100" },
    drones: ["Hobgoblin II x5"],
  });

  const byName = new Map(doctrine.pilotSkills.map((entry) => [entry.name, entry.level]));
  // Launching five drones is a Drones V question, and no module declares it.
  assert.equal(byName.get("Drones"), 5);

  // A bay with no authored flight gets one derived rather than being refused.
  assert.equal(doctrine.defenseFlights.length, 1);
  const flight = doctrine.defenseFlights[0];
  assert.equal(flight.launchCount, 5);
  assert.deepEqual(flight.targetSizeClasses, ["frigate", "destroyer"]);
});

test("the industrial crew TYPE table says what it means", { skip }, () => {
  const {
    TYPE,
  } = require(path.join(
    repoRoot,
    "server/src/space/npc/governance/industrialCrewDoctrineCatalog",
  ));

  // Constants whose identifier is deliberate shorthand for a longer item name.
  // An entry here still pins the exact name; it says "this identifier is short
  // for that item", not "stop checking this one".
  const SHORTHAND = {
    SIMPLE_ASTEROID_CRYSTAL_A_II: "Simple Asteroid Mining Crystal Type A II",
    MINING_FIELD_ENHANCEMENT_CHARGE: "Mining Laser Field Enhancement Charge",
    MEDIUM_COMPACT_SHIELD_EXTENDER: "Medium F-S9 Regolith Compact Shield Extender",
  };

  const problems = checkTypeConstantNames(TYPE, SHORTHAND);
  assert.deepEqual(
    problems,
    [],
    `type constants that do not describe their item:\n${problems
      .map((entry) => `  ${entry.constantName} = ${entry.typeID} is "${entry.actualName}"`)
      .join("\n")}`,
  );
});
