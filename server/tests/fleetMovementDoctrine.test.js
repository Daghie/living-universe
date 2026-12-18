"use strict";

// A fleet hull's job, read off its actual fit.
//
// Fleet movement doctrine (effort 1) gives every fleet-context NPC one of
// three geometric roles -- brawler, sniper, logi -- and the role decides which
// range band the hull fights in. Nothing authors the role directly by default:
// it derives from the fitted weapons, the way the capital doctrine already
// derives preferred range, so a doctrine author who changes the guns changes
// the behaviour without touching anything else.
//
// What has to hold:
//
//   a short-range weapon fit derives brawler
//   a long-range weapon fit derives sniper
//   remote reps fitted derive logi, whatever else the hull carries
//   an authored override on the behavior profile beats all derivation
//
// Real published types, resolved by name the way every doctrine is authored
// (docs/SHIP-DOCTRINES.md: never type a type ID).

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// Hull constants below are resolved by name at module load, so with no generated reference data
// this file throws before any case registers -- a broken file rather than an absent prerequisite.
if (!reference.available) {
  test("fleet movement doctrine needs the item registry", { skip: reference.reason }, () => {});
  return;
}

const repoRoot = path.join(__dirname, "..", "..");
const {
  resolveFleetRole,
  resolveFleetStation,
  resolveFleetSpread,
  resolveFleetMovementPlan,
  FLEET_ROLES,
} = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetMovementDoctrine"),
);
// The strict, exact-name resolver every doctrine file is authored through.
// `resolveItemByName` is the chat-window one and answers "ambiguous" for most
// frigate hulls, because the tree carries unpublished duplicates of them.
const { itemTypeIDByName, FLEET_ROLE_VALUES } = require(
  path.join(repoRoot, "server/src/space/npc/governance/doctrineAuthoring"),
);
const npcEquipment = require(
  path.join(repoRoot, "server/src/space/npc/npcEquipment"),
);

function typeIDForName(name) {
  const typeID = Number(itemTypeIDByName(name)) || 0;
  assert.ok(typeID > 0, `${name} is not in this build's item registry`);
  return typeID;
}

const HULL_ID = 9_500_001;
const SHIP_TYPE_ID = typeIDForName("Rokh");
// A large blaster reaches under twenty kilometres with everything in falloff;
// a large railgun holds several times that. The two ends of the derivation.
const BLASTER_TYPE_ID = typeIDForName("Neutron Blaster Cannon II");
const RAILGUN_TYPE_ID = typeIDForName("425mm Railgun II");
const REMOTE_SHIELD_TYPE_ID = typeIDForName("Large Remote Shield Booster II");

function moduleItem(itemID, typeID, flagID) {
  return { itemID, typeID, locationID: HULL_ID, flagID, online: true };
}

function makeEntity(modules) {
  return {
    itemID: HULL_ID,
    kind: "ship",
    nativeNpc: true,
    typeID: SHIP_TYPE_ID,
    fittedItems: modules,
  };
}

test("a short-range weapon fit derives brawler", () => {
  const entity = makeEntity([
    moduleItem(9_500_101, BLASTER_TYPE_ID, 27),
    moduleItem(9_500_102, BLASTER_TYPE_ID, 28),
  ]);
  assert.equal(resolveFleetRole(entity, {}), "brawler");
});

test("a long-range weapon fit derives sniper", () => {
  const entity = makeEntity([
    moduleItem(9_500_201, RAILGUN_TYPE_ID, 27),
    moduleItem(9_500_202, RAILGUN_TYPE_ID, 28),
  ]);
  assert.equal(resolveFleetRole(entity, {}), "sniper");
});

test("remote reps derive logi, whatever else the hull carries", () => {
  const entity = makeEntity([
    moduleItem(9_500_301, REMOTE_SHIELD_TYPE_ID, 27),
    // Guns beside the reps change nothing: reps are the job.
    moduleItem(9_500_302, BLASTER_TYPE_ID, 28),
  ]);
  assert.equal(resolveFleetRole(entity, {}), "logi");
});

test("an authored override beats derivation", () => {
  const entity = makeEntity([
    moduleItem(9_500_401, BLASTER_TYPE_ID, 27),
  ]);
  assert.equal(
    resolveFleetRole(entity, { fleetRole: "sniper" }),
    "sniper",
    "bait and standoff intent the fit cannot express",
  );
});

// Tackle is the fourth role, and effort 2's whole reason for touching this
// derivation. It is deliberately narrower than "carries a point": a battleship
// with a scram in a spare mid is not a tackler, it is a battleship that will
// scram whatever wanders into range. What makes a tackler is a hull light
// enough to leave the ball and chase one enemy down -- so the derivation asks
// the hull first and the fit second.

const GROUP_FRIGATE = 25;

test("a frigate with a point flies tackle", () => {
  const entity = {
    ...makeEntity([
      moduleItem(9_500_801, typeIDForName("Warp Scrambler II"), 20),
      moduleItem(9_500_802, typeIDForName("Light Neutron Blaster II"), 27),
    ]),
    typeID: typeIDForName("Merlin"),
    groupID: GROUP_FRIGATE,
  };
  assert.equal(resolveFleetRole(entity, {}), "tackle");
});

function tackleEntity(itemID = 9_500_810) {
  return {
    ...makeEntity([
      moduleItem(itemID + 1, typeIDForName("Warp Scrambler II"), 20),
      moduleItem(itemID + 2, typeIDForName("Light Neutron Blaster II"), 27),
    ]),
    itemID,
    typeID: typeIDForName("Merlin"),
    groupID: GROUP_FRIGATE,
  };
}

test("a tackler holds neither a line slot nor the wing melee", () => {
  // Its station is its claim. A tackler that took the melee would orbit what
  // its wing shoots, which is the one thing tackle exists not to do.
  assert.equal(resolveFleetStation(tackleEntity(), {}), "tackle");
});

test("a tackler's orbit is inside the reach of the point it is holding with", () => {
  // Every other role bands its orbit off its guns. A tackler bands off the
  // module that does the job: an orbit chosen for the blasters would sit
  // outside scram range and the enemy would simply warp off.
  const entity = tackleEntity(9_500_830);
  const point = npcEquipment.getNpcHostileModules(entity)
    .find(({ definition }) => definition && definition.family === "warpScrambler");
  assert.ok(point, "the fixture carries a scrambler");
  const pointRangeMeters = npcEquipment.estimateNpcHostileEffectiveRange(
    entity,
    point.moduleItem,
  );
  assert.ok(pointRangeMeters > 0, "the scrambler declares a reach");

  const plan = resolveFleetSpread(entity, {}, { batchIndex: 2, batchTotal: 5 });
  assert.equal(plan.role, "tackle");
  assert.ok(
    plan.orbitDistanceMeters > 0 && plan.orbitDistanceMeters <= pointRangeMeters,
    `${plan.orbitDistanceMeters} m orbit on a ${pointRangeMeters} m point`,
  );
});

// The role decides the station on its own, and the hull gets no vote. Heavy
// brawlers spent one revision holding a slot in a "van" -- a second, much
// shorter battle line -- because a battleship told to orbit arrived nose-on and
// ground there. That was the engine's straight-line close plus a hull arriving
// still boosted, both fixed in allianceFcFleet, so every brawler orbits again
// whatever it weighs.
const GROUP_BATTLESHIP = 27;
const GROUP_CRUISER = 26;
const GROUP_COMBAT_BATTLECRUISER = 419;
const GROUP_DREADNOUGHT = 485;

function stationEntity(groupID, modules) {
  return { ...makeEntity(modules), groupID };
}

test("every brawler takes the melee, whatever the hull weighs", () => {
  const brawlerGuns = [moduleItem(9_500_501, BLASTER_TYPE_ID, 27)];
  for (const groupID of [
    GROUP_BATTLESHIP,
    GROUP_DREADNOUGHT,
    GROUP_COMBAT_BATTLECRUISER,
    GROUP_CRUISER,
    // A hull the scene gave no group at all reads the same as any other.
    0,
  ]) {
    assert.equal(
      resolveFleetStation(stationEntity(groupID, brawlerGuns), {}),
      "melee",
      `group ${groupID}`,
    );
  }
});

test("only a brawler has a station to choose -- everything else holds the line", () => {
  const railGuns = [moduleItem(9_500_601, RAILGUN_TYPE_ID, 27)];
  const reps = [moduleItem(9_500_602, REMOTE_SHIELD_TYPE_ID, 27)];
  assert.equal(resolveFleetStation(stationEntity(GROUP_BATTLESHIP, railGuns), {}), "line");
  assert.equal(resolveFleetStation(stationEntity(GROUP_CRUISER, railGuns), {}), "line");
  assert.equal(resolveFleetStation(stationEntity(GROUP_BATTLESHIP, reps), {}), "line");
});

test("the station rides the movement plan, so callers never re-derive it", () => {
  const plan = resolveFleetMovementPlan(
    stationEntity(GROUP_BATTLESHIP, [moduleItem(9_500_701, BLASTER_TYPE_ID, 27)]),
    {},
    { batchIndex: 1, batchTotal: 5 },
    { fleetFormation: true },
  );
  assert.equal(plan.role, "brawler");
  assert.equal(plan.station, "melee");
});

// The clump's two mechanical causes are one shared orbit shell and near-shared
// orbit planes. `resolveFleetSpread` fixes both deterministically at think
// time: a per-hull orbit radius inside the role band, seeded by spawn
// batchIndex (itemID when there is no batch), and a well-separated orbit plane
// per hull. Deterministic means re-issuing the order every think cannot make a
// hull wander; distinct means ten brawlers stop sharing one shell.

function brawlerEntity(itemID) {
  return {
    itemID,
    kind: "ship",
    nativeNpc: true,
    typeID: SHIP_TYPE_ID,
    fittedItems: [moduleItem(itemID + 100, BLASTER_TYPE_ID, 27)],
  };
}

function brawlerBatchPlans(count) {
  return Array.from({ length: count }, (_, index) => resolveFleetSpread(
    brawlerEntity(9_600_001 + index),
    {},
    { batchIndex: index + 1, batchTotal: count },
  ));
}

function vectorLength(v) {
  return Math.sqrt((v.x ** 2) + (v.y ** 2) + (v.z ** 2));
}

function axisAngleDegrees(a, b) {
  const dot = Math.abs((a.x * b.x) + (a.y * b.y) + (a.z * b.z));
  return (Math.acos(Math.min(1, dot)) * 180) / Math.PI;
}

test("the same hull and seed always get the same plan", () => {
  const seed = { batchIndex: 3, batchTotal: 10 };
  assert.deepEqual(
    resolveFleetSpread(brawlerEntity(9_600_050), {}, seed),
    resolveFleetSpread(brawlerEntity(9_600_050), {}, seed),
    "a re-issued order must not move the goalposts",
  );
});

test("a batch of brawlers stops sharing one orbit shell", () => {
  const plans = brawlerBatchPlans(10);
  const radii = plans.map((plan) => plan.orbitDistanceMeters);
  const distinct = new Set(radii.map((radius) => Math.round(radius)));
  assert.ok(
    distinct.size >= 8,
    `10 hulls landed on only ${distinct.size} shells: ${[...distinct].join(", ")}`,
  );
});

test("the plan names its band, and the radius honours it", () => {
  // Band adherence is a harness regression metric, so the band a hull was
  // assigned has to be readable off the plan, not a secret of the seeding.
  for (const plan of brawlerBatchPlans(10)) {
    assert.ok(plan.bandMinMeters > 0, "a band has a floor");
    assert.ok(plan.bandMaxMeters > plan.bandMinMeters, "a band has width");
    assert.ok(
      plan.orbitDistanceMeters >= plan.bandMinMeters &&
        plan.orbitDistanceMeters <= plan.bandMaxMeters,
      `${plan.orbitDistanceMeters} m outside the declared ${plan.bandMinMeters}-${plan.bandMaxMeters} m band`,
    );
  }
});

test("every spread radius stays inside the hull's own gun envelope", () => {
  const entity = brawlerEntity(9_600_070);
  const gunRangeMeters = Math.max(
    ...npcEquipment.getNpcWeaponModules(entity)
      .map((m) => npcEquipment.estimateNpcWeaponEffectiveRange(entity, m)),
  );
  for (const plan of brawlerBatchPlans(10)) {
    assert.ok(plan.role === "brawler");
    assert.ok(
      plan.orbitDistanceMeters > 0 && plan.orbitDistanceMeters <= gunRangeMeters,
      `${plan.orbitDistanceMeters} m orbit on ${gunRangeMeters} m guns`,
    );
  }
});

test("orbit planes across a batch are unit-length and well separated", () => {
  const plans = brawlerBatchPlans(10);
  for (const plan of plans) {
    assert.ok(
      Math.abs(vectorLength(plan.orbitPlaneNormal) - 1) < 1e-6,
      "a plane normal is a unit vector",
    );
  }
  for (let i = 0; i < plans.length; i += 1) {
    for (let j = i + 1; j < plans.length; j += 1) {
      const angle = axisAngleDegrees(plans[i].orbitPlaneNormal, plans[j].orbitPlaneNormal);
      assert.ok(
        angle > 15,
        `hulls ${i} and ${j} orbit ${angle.toFixed(1)} degrees apart -- same pancake`,
      );
    }
  }
});

test("both orbit directions appear in a batch", () => {
  const directions = new Set(brawlerBatchPlans(10).map((plan) => plan.orbitDirection));
  assert.deepEqual([...directions].sort(), [-1, 1]);
});

test("with no batch, the itemID still seeds a distinct deterministic spread", () => {
  const first = resolveFleetSpread(brawlerEntity(9_600_301), {}, {});
  const firstAgain = resolveFleetSpread(brawlerEntity(9_600_301), {}, {});
  const second = resolveFleetSpread(brawlerEntity(9_600_302), {}, {});
  assert.deepEqual(first, firstAgain);
  assert.notEqual(
    Math.round(first.orbitDistanceMeters),
    Math.round(second.orbitDistanceMeters),
    "two hulls with no batch still spread",
  );
});

// The doctrine activates only for ships in a fleet-formation context. Belt
// rats, ambient traffic and dungeon spawns keep current behaviour: the single
// entry point a caller wires in answers null unless the context says fleet
// formation, so a path that never says so cannot change by accident.

test("no fleet-formation context, no doctrine", () => {
  const entity = brawlerEntity(9_900_001);
  assert.equal(resolveFleetMovementPlan(entity, {}, { batchIndex: 1, batchTotal: 5 }), null);
  assert.equal(
    resolveFleetMovementPlan(entity, {}, { batchIndex: 1, batchTotal: 5 }, {}),
    null,
    "an empty context is a belt rat, not a fleet",
  );
  assert.equal(
    resolveFleetMovementPlan(entity, {}, { batchIndex: 1, batchTotal: 5 }, { fleetFormation: "yes" }),
    null,
    "only the explicit boolean activates the doctrine",
  );
});

test("in a fleet-formation context the full plan comes back", () => {
  const entity = brawlerEntity(9_900_002);
  const seed = { batchIndex: 2, batchTotal: 5 };
  const plan = resolveFleetMovementPlan(entity, {}, seed, { fleetFormation: true });
  assert.ok(plan, "a fleet hull gets a plan");
  assert.equal(plan.role, "brawler");
  assert.deepEqual(plan, {
    ...resolveFleetSpread(entity, {}, seed),
  }, "the plan is the same seeded spread the band tests pin down");
});

test("the roles a doctrine may author are exactly the roles that exist", () => {
  // The authoring loader types `fleetRole` against its own list, because it is
  // stock-side and cannot require the mod. Two lists that must agree and never
  // meet is how "logistics" becomes a role that loads and does nothing.
  assert.deepEqual([...FLEET_ROLE_VALUES].sort(), [...FLEET_ROLES].sort());
});

test("an unfittable override is refused rather than trusted", () => {
  const entity = makeEntity([
    moduleItem(9_500_501, BLASTER_TYPE_ID, 27),
  ]);
  assert.equal(
    resolveFleetRole(entity, { fleetRole: "warpspeed-nonsense" }),
    "brawler",
    "a typo in a doctrine file must not invent a fourth role",
  );
});
