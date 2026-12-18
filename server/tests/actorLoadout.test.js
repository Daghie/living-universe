"use strict";

// The three doctrine-assignment operations, and the guard that keeps them the
// only place the field list is written.
//
// `livingUniverseFallbackSwap.test.js` proves the swap through the runtime and
// needs the real route table, so it is in the world lane. This file is the fast
// lane: `governance/actorLoadout.js` resolves nothing and loads no world, which
// is the whole reason it could be extracted.
//
// The case that matters most here is the one that reads like a bug and is not:
// `swapToFallback` deliberately does not write `pilotSkills`. The actor is
// carrying the union of both fits' skills, put there by
// `applyFallbackPilotSkills`, and narrowing it to the fallback's own list would
// strand the restore in a hull the pilot can no longer legally fly. There is a
// case below asserting the union survives a full round trip, because "these two
// fields are not written" is exactly the kind of intent a later reader tidies
// away.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const actorLoadout = require(path.join(
  repoRoot,
  "server/src/space/npc/governance/actorLoadout",
));

function primaryDoctrine() {
  return {
    doctrineID: "test_primary_v1",
    shipTypeID: 16238,
    equipmentBand: "standard",
    droneBay: [{ typeID: 2456, quantity: 5 }],
    pilotSkills: [{ typeID: 3300, level: 4 }],
    subprofile: "roamer",
  };
}

function fallbackDoctrine() {
  return {
    doctrineID: "test_fallback_v1",
    shipTypeID: 587,
    equipmentBand: "militia",
    droneBay: [],
    pilotSkills: [{ typeID: 3301, level: 3 }],
    subprofile: "roamer",
  };
}

function actorOnPrimary() {
  const actor = { actorID: "pilot", corporationID: 1000127, homeStationID: 60005203 };
  actorLoadout.assignDoctrine(actor, primaryDoctrine(), {
    profileID: "profile_primary",
    fallbackDoctrineID: "test_fallback_v1",
  });
  return actor;
}

test("assignDoctrine sets every one of the nine fields", () => {
  const actor = actorOnPrimary();
  assert.equal(actor.doctrineID, "test_primary_v1");
  assert.equal(actor.profileID, "profile_primary");
  assert.equal(actor.shipTypeID, 16238);
  assert.equal(actor.equipmentBand, "standard");
  assert.deepEqual(actor.droneBay, [{ typeID: 2456, quantity: 5 }]);
  assert.deepEqual(actor.pilotSkills, [{ typeID: 3300, level: 4 }]);
  assert.equal(actor.subprofile, "roamer");
  assert.equal(actor.fallbackDoctrineID, "test_fallback_v1");
  assert.equal(actor.fallbackTripsRemaining, 0);
  // Nothing that came from the origin rather than the profile row moves.
  assert.equal(actor.corporationID, 1000127);
  assert.equal(actor.homeStationID, 60005203);
  for (const field of actorLoadout.DOCTRINE_FIELDS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(actor, field),
      `assignDoctrine left ${field} unset -- it is in DOCTRINE_FIELDS, so something must write it`,
    );
  }
});

test("assignDoctrine resets a part-served fallback sentence", () => {
  const actor = actorOnPrimary();
  actor.fallbackTripsRemaining = 3;
  actorLoadout.assignDoctrine(actor, primaryDoctrine(), { profileID: "profile_primary" });
  assert.equal(actor.fallbackTripsRemaining, 0);
  // No fallback passed means no fallback, not "keep the last one".
  assert.equal(actor.fallbackDoctrineID, null);
});

test("swapToFallback shadows the primary and moves the fit", () => {
  const actor = actorOnPrimary();
  const before = { ...actor };
  assert.equal(actorLoadout.isFlyingFallback(actor), false);

  assert.equal(
    actorLoadout.swapToFallback(actor, fallbackDoctrine(), {
      tripCount: 4,
      profileID: "profile_fallback",
    }),
    true,
  );

  assert.equal(actorLoadout.isFlyingFallback(actor), true);
  assert.equal(actor.doctrineID, "test_fallback_v1");
  assert.equal(actor.profileID, "profile_fallback");
  assert.equal(actor.shipTypeID, 587);
  assert.equal(actor.equipmentBand, "militia");
  assert.deepEqual(actor.droneBay, []);
  assert.equal(actor.fallbackTripsRemaining, 4);

  assert.equal(actor.primaryDoctrineID, before.doctrineID);
  assert.equal(actor.primaryProfileID, before.profileID);
  assert.equal(actor.primaryShipTypeID, before.shipTypeID);
  assert.equal(actor.primaryEquipmentBand, before.equipmentBand);
  assert.deepEqual(actor.primaryDroneBay, before.droneBay);
});

test("swapToFallback keeps the merged pilot skills rather than narrowing them", () => {
  const actor = actorOnPrimary();
  // What `applyFallbackPilotSkills` leaves on the actor: the union of both fits.
  const merged = [{ typeID: 3300, level: 4 }, { typeID: 3301, level: 3 }];
  actor.pilotSkills = merged;

  actorLoadout.swapToFallback(actor, fallbackDoctrine(), { tripCount: 4, profileID: "p" });
  assert.deepEqual(
    actor.pilotSkills,
    merged,
    "the swap narrowed pilotSkills to the fallback's own list, which strands the restore",
  );

  actorLoadout.restorePrimary(actor);
  assert.deepEqual(
    actor.pilotSkills,
    merged,
    "the restore narrowed pilotSkills, so the pilot cannot legally fly its own fit",
  );
});

test("swapToFallback leaves fallbackDoctrineID alone, because a fallback has none", () => {
  const actor = actorOnPrimary();
  actorLoadout.swapToFallback(actor, fallbackDoctrine(), { tripCount: 4, profileID: "p" });
  assert.equal(
    actor.fallbackDoctrineID,
    "test_fallback_v1",
    "clearing this stops applyFallbackPilotSkills recognising the actor as needing both skill sets",
  );
});

test("a second loss while already down resets the sentence and keeps the first primary", () => {
  const actor = actorOnPrimary();
  actorLoadout.swapToFallback(actor, fallbackDoctrine(), { tripCount: 4, profileID: "p" });
  actor.fallbackTripsRemaining = 1;

  actorLoadout.swapToFallback(actor, fallbackDoctrine(), { tripCount: 4, profileID: "p" });
  assert.equal(actor.fallbackTripsRemaining, 4, "a further loss must reset rather than extend");
  assert.equal(
    actor.primaryDoctrineID,
    "test_primary_v1",
    "the second swap overwrote the shadow copy with the fallback, so the restore is lost",
  );
});

test("restorePrimary is a full round trip and clears the shadow", () => {
  const actor = actorOnPrimary();
  const before = { ...actor };
  actorLoadout.swapToFallback(actor, fallbackDoctrine(), { tripCount: 4, profileID: "p" });
  assert.equal(actorLoadout.restorePrimary(actor), true);

  assert.equal(actor.doctrineID, before.doctrineID);
  assert.equal(actor.profileID, before.profileID);
  assert.equal(actor.shipTypeID, before.shipTypeID);
  assert.equal(actor.equipmentBand, before.equipmentBand);
  assert.deepEqual(actor.droneBay, before.droneBay);

  assert.equal(actor.primaryDoctrineID, null);
  assert.equal(actor.primaryProfileID, null);
  assert.equal(actor.primaryShipTypeID, 0);
  assert.equal(actor.primaryEquipmentBand, "");
  assert.equal(actor.primaryDroneBay, null);
  assert.equal(actor.fallbackTripsRemaining, 0);
  assert.equal(actorLoadout.isFlyingFallback(actor), false);
});

test("restorePrimary refuses an actor that was never in a fallback", () => {
  const actor = actorOnPrimary();
  const before = { ...actor };
  assert.equal(actorLoadout.restorePrimary(actor), false);
  // The old hand-written restore wrote `undefined` over a live doctrine here.
  assert.equal(actor.doctrineID, before.doctrineID);
  assert.equal(actor.shipTypeID, before.shipTypeID);
});

test("swapToFallback and restorePrimary read the same shadow table", () => {
  // The deletion test from the item: a tenth field must cost one edit, not three.
  const shadowed = actorLoadout.PRIMARY_SHADOW_FIELDS.map(([shadow]) => shadow);
  assert.deepEqual(shadowed, [
    "primaryDoctrineID",
    "primaryProfileID",
    "primaryShipTypeID",
    "primaryEquipmentBand",
    "primaryDroneBay",
  ]);
  const actor = actorOnPrimary();
  actorLoadout.swapToFallback(actor, fallbackDoctrine(), { tripCount: 1, profileID: "p" });
  for (const field of shadowed) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(actor, field),
      `${field} is in PRIMARY_SHADOW_FIELDS and the swap did not set it`,
    );
  }
});

test("no caller writes the loadout fields by hand any more", () => {
  // The guard, not the refactor. Three sites hand-copied these field lists and
  // disagreed; a fourth copy is how that comes back.
  const sites = [
    "server/src/space/npc/ambientTraffic/livingUniversePopulationPasses.js",
    "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js",
  ];
  // `equipmentBand` and `subprofile` are the two the drifting copies got wrong,
  // and neither has any business being assigned outside actorLoadout.
  const forbidden = /^\s*actor\.(equipmentBand|subprofile|primaryEquipmentBand|primaryDroneBay)\s*=/;
  for (const site of sites) {
    const source = fs.readFileSync(path.join(repoRoot, site), "utf8");
    const offenders = source
      .split("\n")
      .map((line, index) => [index + 1, line])
      .filter(([, line]) => forbidden.test(line));
    assert.deepEqual(
      offenders,
      [],
      `${site} assigns a loadout field directly. Call governance/actorLoadout.js instead ` +
        `-- that is the module that exists so these lists cannot drift apart again.`,
    );
  }
});
