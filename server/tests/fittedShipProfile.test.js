"use strict";

// The ratio table, as a test rather than as a measurement somebody once took.
//
// The 2026-08-28 investigation measured every doctrine's fitted state against the
// base hull row the travel model was using, found all of them wrong by more than
// 5% on both align time and velocity, and wrote the numbers into a work item.
// Numbers in a work item go stale. This file re-derives them on every run, so a
// regression that quietly reconnects the travel model to the catalogue hull fails
// here instead of being noticed in a year.
//
// World lane: `getMovementAttributesForType` needs the static universe, so this
// is `npm --prefix server run test:world`. The fast lane skips it rather than
// half-running it.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const governancePath = "server/src/space/npc/governance";

const fittedShipProfile = require(path.join(repoRoot, governancePath, "fittedShipProfile"));
const registry = require(path.join(repoRoot, governancePath, "npcCatalogRegistry"));
const worldData = require(path.join(repoRoot, "server/src/space/worldData"));

const ALIGN_DENOMINATOR = Math.log(4);

function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
}

function everyDoctrine() {
  const doctrines = [];
  for (const catalog of registry.listAllDoctrines()) {
    for (const doctrine of catalog.doctrines) {
      doctrines.push({ catalog: catalog.key, doctrine });
    }
  }
  return doctrines;
}

function profileFor(doctrine) {
  return fittedShipProfile.resolveFittedProfile({
    shipTypeID: doctrine.shipTypeID,
    modules: doctrine.modules,
    pilotSkills: doctrine.pilotSkills,
  });
}

test("every doctrine in the registry builds a fitted state", { skip }, () => {
  fittedShipProfile.clearFittedProfileCache();
  const unfitted = [];
  for (const { catalog, doctrine } of everyDoctrine()) {
    const profile = profileFor(doctrine);
    if (profile.source !== "fitted") {
      unfitted.push(`${catalog}/${doctrine.doctrineID}: ${profile.fallbackReason}`);
    }
  }
  // A fallback is the resolver quietly returning to the catalogue hull, which is
  // exactly the defect this work removed. It must never be the normal case.
  assert.deepEqual(
    unfitted,
    [],
    `doctrines that fell back to the catalogue hull:\n${unfitted.join("\n")}`,
  );
  assert.deepEqual(fittedShipProfile.getFittedProfileDiagnostics().fallbacks, []);
});

// The investigation's headline was "240 of 240 doctrines differ by more than 5%
// on both align time and velocity". That was measured before the 416 imported
// package doctrines landed, and against the current 656 it is no longer true on
// *both* axes: a transport whose fit is four cargo expanders gains mass at the
// same rate Navigation V gains speed, and the velocity ratio lands back near 1.
// Align time still moves on effectively every hull, which is the invariant worth
// guarding -- align is what the travel model spends most of its time on.
test("the fitted ship differs from the catalogue hull it used to fly as", { skip }, () => {
  const alignRatios = [];
  const velocityRatios = [];
  const unchanged = [];
  let differingOnBoth = 0;
  let compared = 0;

  for (const { catalog, doctrine } of everyDoctrine()) {
    const base = worldData.getMovementAttributesForType(doctrine.shipTypeID) || {};
    const baseMass = Number(base.mass) || 0;
    const baseInertia = Number(base.inertia) || 0;
    const baseVelocity = Number(base.maxVelocity) || 0;
    if (baseMass <= 0 || baseInertia <= 0 || baseVelocity <= 0) continue;

    const baseAlign = (ALIGN_DENOMINATOR * baseMass * baseInertia) / 1_000_000;
    const profile = profileFor(doctrine);
    const alignRatio = profile.alignTimeSeconds / baseAlign;
    const velocityRatio = profile.maxVelocity / baseVelocity;
    alignRatios.push(alignRatio);
    velocityRatios.push(velocityRatio);
    compared += 1;
    if (Math.abs(alignRatio - 1) > 0.05 && Math.abs(velocityRatio - 1) > 0.05) {
      differingOnBoth += 1;
    }
    if (Math.abs(alignRatio - 1) <= 0.05 && Math.abs(velocityRatio - 1) <= 0.05) {
      unchanged.push(`${catalog}/${doctrine.doctrineID} align=${alignRatio.toFixed(3)} velocity=${velocityRatio.toFixed(3)}`);
    }
  }

  assert.ok(compared > 500, `expected the registry to yield hulls to compare, got ${compared}`);
  // Every doctrine declares Spaceship Command V and Evasive Maneuvering V, which
  // alone put align at 0.675 before a module contributes. A hull that matches its
  // catalogue row on both axes is close enough to a doctrine with no skills on it
  // to be worth looking at, so keep this to a handful.
  assert.ok(
    unchanged.length <= 20,
    `${unchanged.length} doctrines matched their base hull row on both axes:\n${unchanged.slice(0, 20).join("\n")}`,
  );
  assert.ok(
    differingOnBoth / compared > 0.7,
    `only ${differingOnBoth} of ${compared} differ on both axes`,
  );
  // The median fit still aligns faster and flies faster than its hull row said.
  // Loose bounds on purpose: this guards the direction and rough size of the
  // correction, not a fit somebody is allowed to retune.
  assert.ok(percentile(alignRatios, 0.5) < 0.85, `median align ratio ${percentile(alignRatios, 0.5)}`);
  assert.ok(percentile(velocityRatios, 0.5) > 1.1, `median velocity ratio ${percentile(velocityRatios, 0.5)}`);
});

test("a special hold counts towards what it may hold and nothing else", { skip }, () => {
  const miasmos = everyDoctrine()
    .map(({ doctrine }) => doctrine)
    .find((doctrine) => doctrine.doctrineID === "industrial_crew_miasmos_hauler_v1");
  assert.ok(miasmos, "the Miasmos hauler doctrine should exist");

  const profile = profileFor(miasmos);
  const general = fittedShipProfile.generalHaulCapacityM3(profile);
  assert.ok(general > 0 && general < 5_000, `general capacity ${general}`);
  assert.ok(
    Number(profile.holdCapacities.generalMining) > 50_000,
    `expected a large mining hold, got ${JSON.stringify(profile.holdCapacities)}`,
  );

  // Veldspar rides the mining hold. Tritanium, a mineral rather than ore, does
  // not -- and neither may take the hold's volume when it cannot use it.
  const veldspar = 1230;
  const tritanium = 34;
  assert.ok(
    fittedShipProfile.haulCapacityForTypeM3(profile, veldspar) > general,
    "ore should be able to use the mining hold",
  );
  assert.equal(
    fittedShipProfile.haulCapacityForTypeM3(profile, tritanium),
    general,
    "a mineral must not be given the ore hold's volume",
  );
});

test("the Bustard's fleet hangar stops being invisible", { skip }, () => {
  const bustard = everyDoctrine()
    .map(({ doctrine }) => doctrine)
    .find((doctrine) => doctrine.doctrineID === "jita_hauler_secure_bustard_v3");
  assert.ok(bustard, "the Bustard hauler doctrine should exist");

  const profile = profileFor(bustard);
  assert.ok(profile.fleetHangarM3 > 50_000, `fleet hangar ${profile.fleetHangarM3}`);
  assert.equal(
    fittedShipProfile.generalHaulCapacityM3(profile),
    profile.cargoCapacityM3 + profile.fleetHangarM3,
  );
});

// The Miasmos is the hull that makes the difference visible: 1,360 m3 of general
// cargo beside a 63,000 m3 ore hold. A per-good total cannot express that a unit
// does not straddle the two; a manifest can.
function miasmosProfile() {
  const miasmos = everyDoctrine()
    .map(({ doctrine }) => doctrine)
    .find((doctrine) => doctrine.doctrineID === "industrial_crew_miasmos_hauler_v1");
  assert.ok(miasmos, "the Miasmos hauler doctrine should exist");
  return profileFor(miasmos);
}

test("a manifest picks the hold each good is legal in", { skip }, () => {
  const profile = miasmosProfile();
  const veldspar = 1230;
  const tritanium = 34;

  const plan = fittedShipProfile.planManifest(profile, [
    { typeID: veldspar, quantity: 100, unitVolumeM3: 0.1 },
    { typeID: tritanium, quantity: 100, unitVolumeM3: 0.01 },
  ]);

  assert.equal(plan.tripCount, 1, "both lines fit on one trip");
  assert.deepEqual(plan.unplaced, []);
  const oreAssignment = plan.trips[0].assignments.find((entry) => entry.typeID === veldspar);
  const mineralAssignment = plan.trips[0].assignments.find((entry) => entry.typeID === tritanium);
  // Ore takes the ore hold; the mineral cannot, so it rides general cargo. That
  // is the whole point: one trip carrying two goods in two different holds.
  assert.equal(oreAssignment.hold, "generalMining");
  assert.equal(oreAssignment.quantity, 100);
  assert.equal(mineralAssignment.holdKind, "general");
  assert.equal(mineralAssignment.quantity, 100);
});

test("a shipment too big for one hull comes back as a trip count", { skip }, () => {
  const profile = miasmosProfile();
  const oreHoldM3 = Number(profile.holdCapacities.generalMining);
  const veldspar = 1230;
  // Three ore holds' worth, in units of 1 m3 each.
  const quantity = Math.floor(oreHoldM3 * 3);

  const plan = fittedShipProfile.planManifest(profile, [
    { typeID: veldspar, quantity, unitVolumeM3: 1 },
  ]);
  assert.ok(plan.complete, "the shipment should be fully placed across trips");
  assert.ok(
    plan.tripCount >= 3 && plan.tripCount <= 4,
    `three holds' worth should take three or four trips, got ${plan.tripCount}`,
  );
  const placed = plan.trips
    .flatMap((trip) => trip.assignments)
    .reduce((total, entry) => total + entry.quantity, 0);
  assert.equal(placed, quantity, "every unit is on some trip");
});

test("a good no hold on this hull may take is reported, not silently dropped", { skip }, () => {
  // A hull with a special hold and nothing general: only what the hold accepts
  // can ride. Built by hand because no shipped doctrine is shaped this way.
  const holdOnly = {
    source: "fitted",
    cargoCapacityM3: 0,
    fleetHangarM3: 0,
    holdCapacities: { generalMining: 10_000 },
  };
  const tritanium = 34;
  const plan = fittedShipProfile.planManifest(holdOnly, [
    { typeID: tritanium, quantity: 50, unitVolumeM3: 0.01 },
  ]);
  assert.equal(plan.tripCount, 0);
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.unplaced, [{ typeID: tritanium, quantity: 50 }]);
});

test("units are floored per hold, not against the summed volume", { skip }, () => {
  // Hand-built, because the difference is arithmetic rather than a property of
  // any one hull: 1,500 and 1,600 m3 of hold take one 1,000 m3 unit each, and
  // the 3,100 m3 total claims three.
  const twoHolds = {
    source: "fitted",
    cargoCapacityM3: 1_500,
    fleetHangarM3: 1_600,
    holdCapacities: {},
  };
  const tritanium = 34;
  assert.equal(fittedShipProfile.haulCapacityForTypeM3(twoHolds, tritanium), 3_100);
  assert.equal(Math.floor(3_100 / 1_000), 3, "the summed total would claim three");
  assert.equal(
    fittedShipProfile.maximumUnitsForTypeM3(twoHolds, tritanium, 1_000),
    2,
    "each hold takes one; nothing rides half in each",
  );

  // And on a real hauler the per-hold answer is never the larger of the two.
  const profile = miasmosProfile();
  const veldspar = 1230;
  for (const unitVolumeM3 of [0.1, 1, 100, 700, 7_000]) {
    const bySum = Math.floor(
      fittedShipProfile.haulCapacityForTypeM3(profile, veldspar) / unitVolumeM3,
    );
    const byHold = fittedShipProfile.maximumUnitsForTypeM3(profile, veldspar, unitVolumeM3);
    assert.ok(
      byHold <= bySum,
      `per-hold flooring must never claim more than the summed volume at ${unitVolumeM3} m3: ${byHold} > ${bySum}`,
    );
  }
});

test("a slow hull is priced higher than a fast one on the same route", { skip }, () => {
  const freighter = { alignTimeSeconds: 60, maxVelocity: 80, warpSpeedAU: 1.5 };
  const shuttle = { alignTimeSeconds: 3, maxVelocity: 400, warpSpeedAU: 5 };
  const slowJump = fittedShipProfile.estimateJumpSeconds(freighter);
  const fastJump = fittedShipProfile.estimateJumpSeconds(shuttle);
  assert.ok(
    slowJump > fastJump * 1.5,
    `expected the freighter to cost markedly more per jump: ${slowJump} vs ${fastJump}`,
  );
});

test("a distinct fit is built once and then cached", { skip }, () => {
  fittedShipProfile.clearFittedProfileCache();
  const doctrine = everyDoctrine()[0].doctrine;
  const first = profileFor(doctrine);
  const second = profileFor(doctrine);
  assert.equal(first, second, "the same fit should return the identical cached profile");
  assert.equal(fittedShipProfile.getFittedProfileDiagnostics().builds, 1);
  assert.equal(fittedShipProfile.getFittedProfileDiagnostics().cacheHits, 1);
});
