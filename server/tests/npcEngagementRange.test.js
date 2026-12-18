"use strict";

// Where a combat NPC holds against the thing it is shooting, read off the fit.
//
// Orbit distance was authored per behaviour profile and per spawn override, so a
// Rokh with 50 km of rail reach flew the same 4,000 m as the frigate beside it.
// These cases hold `npcEngagementRange` to four properties:
//
//   - the band comes off the hull's own weapons rather than a constant;
//   - a shorter-ranged utility module pulls it in, because holding outside a
//     scrambler is a scrambler that never cycles;
//   - a caller that already named a distance keeps it;
//   - the measurement is cached against the fit, so a think does not walk the
//     dogma graph again for an answer that cannot have changed.
//
// Real modules and real dogma, no world: the whole point is the number the SDE
// produces, and a stubbed range would assert arithmetic nobody doubted.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const npcEquipment = require(path.join(repoRoot, "server/src/space/npc/npcEquipment"));
const engagementRange = require(path.join(repoRoot, "server/src/space/npc/npcEngagementRange"));
const { resolveItemByName } = require(
  path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
);

if (!reference.available) {
  test("npc engagement range needs the item registry", { skip: reference.reason }, () => {});
} else {
  runCases();
}

function runCases() {
  function typeIDForName(name) {
    const resolved = resolveItemByName(name);
    const typeID = Number(resolved && resolved.match && resolved.match.typeID) || 0;
    assert.ok(typeID > 0, `${name} is not in this build's item registry`);
    return typeID;
  }

  const HULL_ID = 9_610_001;
  const SHIP_TYPE_ID = typeIDForName("Rokh");

  // A long rail and a short scrambler on one hull. The gap between them is the
  // whole question: 250mm railguns reach tens of kilometres and a Warp
  // Scrambler I does not reach ten.
  const RAIL = { itemID: 9_610_101, typeID: typeIDForName("250mm Railgun I"), flagID: 27 };
  const SCRAM = { itemID: 9_610_102, typeID: typeIDForName("Warp Scrambler I"), flagID: 28 };

  function makeEntity(modules) {
    return {
      itemID: HULL_ID,
      kind: "ship",
      nativeNpc: true,
      typeID: SHIP_TYPE_ID,
      fittedItems: modules.map((module) => ({ ...module, locationID: HULL_ID, online: true })),
      activeModuleEffects: new Map(),
    };
  }

  test("the band comes off the hull's own guns, not a constant", () => {
    const entity = makeEntity([RAIL]);
    const measurement = engagementRange.resolveNpcEngagementRange(entity);

    assert.ok(measurement.weaponOptimalMeters > 0, "the rail has to answer a range at all");
    assert.equal(measurement.limitedBy, "weapon");
    assert.equal(
      measurement.rangeMeters,
      Math.round(measurement.weaponOptimalMeters * engagementRange.ENGAGEMENT_BAND_FRACTION),
      "and the hull holds inside it rather than on its edge",
    );
  });

  test("the shortest tool on the hull decides the band, not the longest gun", () => {
    const gunsOnly = engagementRange.resolveNpcEngagementRange(makeEntity([RAIL]));
    const withScram = engagementRange.resolveNpcEngagementRange(makeEntity([RAIL, SCRAM]));

    assert.equal(withScram.limitedBy, "utility");
    assert.ok(
      withScram.utilityRangeMeters < gunsOnly.weaponOptimalMeters,
      "the fixture only means anything if the scrambler is the shorter of the two",
    );
    assert.ok(
      withScram.rangeMeters < gunsOnly.rangeMeters,
      "a hull that wants to use its point has to come inside point range",
    );
    assert.ok(
      withScram.rangeMeters <= withScram.utilityRangeMeters,
      "and the band it picks is inside the point, not merely nearer it",
    );
  });

  test("a hull with nothing the dogma can measure keeps whatever the caller had", () => {
    const entity = makeEntity([]);
    const directive = { movementMode: "orbit", orbitDistanceMeters: 4_000 };

    assert.equal(engagementRange.resolveNpcEngagementRangeMeters(entity), 0);
    assert.equal(
      engagementRange.applyEngagementRange(entity, directive).orbitDistanceMeters,
      4_000,
    );
  });

  test("an explicitly named distance and a non-holding mode are both left alone", () => {
    const entity = makeEntity([RAIL]);

    assert.equal(
      engagementRange.applyEngagementRange(
        entity,
        { movementMode: "orbit", orbitDistanceMeters: 30_000 },
        { explicitRange: true },
      ).orbitDistanceMeters,
      30_000,
      "a player's orbit order is a decision that has already been made",
    );
    const fleeing = engagementRange.applyEngagementRange(
      entity,
      { movementMode: "flee", orbitDistanceMeters: 7_000 },
    );
    assert.equal(fleeing.movementMode, "flee");
    assert.equal(
      fleeing.orbitDistanceMeters,
      7_000,
      "a hull running away is not choosing a band",
    );
  });

  // THE WORK-COUNT REGRESSION.
  //
  // Measuring walks every fitted weapon through the full dogma graph, and this
  // runs once per hull per think -- so an answer that is not cached is a
  // per-hull dogma build on every tick of every fight. The count is asserted
  // rather than the wall time, because a timing assertion here would be a flaky
  // test that never failed for the reason it was written.
  test("the measurement is built once per fit, however many thinks ask for it", () => {
    const entity = makeEntity([RAIL, SCRAM]);
    const realSnapshot = npcEquipment.buildNpcWeaponModuleSnapshot;
    let snapshotBuilds = 0;
    npcEquipment.buildNpcWeaponModuleSnapshot = (...args) => {
      snapshotBuilds += 1;
      return realSnapshot(...args);
    };
    try {
      for (let think = 0; think < 25; think += 1) {
        engagementRange.resolveNpcEngagementRangeMeters(entity);
      }
      const buildsForOneFit = snapshotBuilds;
      assert.ok(buildsForOneFit > 0, "the first think has to actually measure something");
      assert.ok(
        buildsForOneFit <= 2,
        `25 thinks built ${buildsForOneFit} weapon snapshots; one fit is one measurement`,
      );

      // A refit has to invalidate it, or the cache is just a stale answer. The
      // key is the weapon-bank signature, which carries the fitted module's
      // type -- so swapping the gun for a shorter one has to move the band.
      // Guns only here: the hull above bands off its scrambler, and a
      // scram-limited band is the same number whatever the turret is.
      const refitted = makeEntity([RAIL]);
      const before = engagementRange.resolveNpcEngagementRangeMeters(refitted);
      const buildsBeforeRefit = snapshotBuilds;
      refitted.fittedItems[0].typeID = typeIDForName("125mm Railgun I");
      const after = engagementRange.resolveNpcEngagementRangeMeters(refitted);
      assert.ok(
        snapshotBuilds > buildsBeforeRefit,
        "a swapped gun changes the fit, so the answer is measured again",
      );
      assert.ok(
        after < before,
        `a smaller rail is a shorter band, but ${before} became ${after}`,
      );
    } finally {
      npcEquipment.buildNpcWeaponModuleSnapshot = realSnapshot;
    }
  });

  // #44: a living hull promoted to fight carries the posture's authored 9 km orbit (and the encounter and pirate
  // postures carry 7.5, 8 and 4 km). Those are defaults UNDER the fit, never the distance it flies: the behaviour loop
  // runs every orbit directive through applyEngagementRange, and none of the living postures names a range as an order.
  test("a promoted living responder's authored orbit is replaced by the range of its fit", () => {
    const policy = require(path.join(repoRoot, "server/src/space/npc/npcEngagementPolicy"));
    const promoted = policy.getPromotionOverrides({ npcRole: "police", warFactionID: 0, posture: policy.POSTURE.RESPONDER });
    assert.equal(promoted.orbitDistanceMeters, 9_000, "the authored default the issue worried about");
    const entity = makeEntity([RAIL, SCRAM]);
    const flown = engagementRange.applyEngagementRange(entity, { ...promoted });
    const fit = engagementRange.resolveNpcEngagementRangeMeters(entity);
    assert.ok(fit > 0 && fit !== 9_000, `the fit has to answer a different number than the default, got ${fit}`);
    assert.equal(flown.orbitDistanceMeters, fit);
    assert.equal(flown.movementMode, "orbit");
  });

  // #505: a governed LU pilot carries its own skill map (nativeNpcService buildPilotSkillMap,
  // characterID 0). The shots already used it; the range check did not, so a skilled pilot
  // judged its reach short and closed in further than it needed to. Same map, same answer.
  test("#505: the engagement band comes off the guns with the pilot's skills, as the shots do", () => {
    const skillTypeID = typeIDForName("Sharpshooter");
    const skilled = makeEntity([RAIL]);
    skilled.skillMap = new Map([[skillTypeID,
      { typeID: skillTypeID, effectiveSkillLevel: 5, trainedSkillLevel: 5, skillLevel: 5 }]]);
    const plainBand = engagementRange.resolveNpcEngagementRange(makeEntity([RAIL]));
    const skilledBand = engagementRange.resolveNpcEngagementRange(skilled);
    assert.ok(skilledBand.weaponOptimalMeters > plainBand.weaponOptimalMeters,
      `Sharpshooter V reaches further (${skilledBand.weaponOptimalMeters} vs ${plainBand.weaponOptimalMeters} m)`);
    assert.ok(skilledBand.rangeMeters > plainBand.rangeMeters, "and the hull holds further out");
    // The cache follows the map: a replaced map is measured again, the same one is a hit.
    const cached = engagementRange.resolveNpcEngagementRange(skilled);
    assert.equal(cached.rangeMeters, skilledBand.rangeMeters, "the same skills answer the same band");
    skilled.skillMap = new Map();
    assert.equal(engagementRange.resolveNpcEngagementRange(skilled).rangeMeters, plainBand.rangeMeters,
      "the skill map is part of the cache key");
  });
}
