"use strict";

require("./helpers/testEnv")();

// Can this hull hit that target? (playerCorporations/ops/weaponApplication): a coarse [0,1]
// from the hull's weapon snapshots, the distance and the target's signature
// and speed.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  estimateApplication,
  profileFromSnapshots,
  reachOf,
  targetFacts,
} = require("../src/_secondary/playerCorporations/ops/weaponApplication");

const damage = { em: 0, thermal: 10, kinetic: 10, explosive: 0 };
// Numbers of the size the EveJS server's snapshots give.
const largeRail = { family: "hybridTurret", optimalRange: 60_000, falloff: 20_000, trackingSpeed: 0.02, optimalSigRadius: 400, rawShotDamage: damage, durationMs: 6000 };
const smallBlaster = { family: "hybridTurret", optimalRange: 1_500, falloff: 2_500, trackingSpeed: 0.4, optimalSigRadius: 40, rawShotDamage: damage, durationMs: 2000 };
const cruiseMissile = {
  family: "missileLauncher", approxRange: 150_000, explosionRadius: 330, explosionVelocity: 69,
  damageReductionFactor: 0.882, rawShotDamage: damage, durationMs: 10_000,
};

const frigate = { signature: 35, speed: 400 };
const battleship = { signature: 400, speed: 100 };

test("a turret in optimal against a still target applies fully; at optimal plus falloff, half", () => {
  const profile = profileFromSnapshots([largeRail]);
  assert.equal(estimateApplication(profile, { distance: 30_000, signature: 400, speed: 0 }), 1);
  assert.ok(Math.abs(estimateApplication(profile, { distance: 80_000, signature: 400, speed: 0 }) - 0.5) < 1e-9);
  assert.ok(estimateApplication(profile, { distance: 140_000, signature: 400, speed: 0 }) < 0.01);
});

test("large guns apply badly to a fast frigate; small guns apply well to it", () => {
  const large = estimateApplication(profileFromSnapshots([largeRail]), { distance: 20_000, ...frigate });
  const small = estimateApplication(profileFromSnapshots([smallBlaster]), { distance: 2_000, ...frigate });
  assert.ok(large < 0.1, `large ${large}`);
  assert.ok(small > 0.5, `small ${small}`);
  // The same large guns against a battleship at the same range: fine.
  assert.ok(estimateApplication(profileFromSnapshots([largeRail]), { distance: 20_000, ...battleship }) > 0.9);
});

test("missiles: out of flight range is zero; in range the explosion against signature and speed", () => {
  const profile = profileFromSnapshots([cruiseMissile]);
  assert.equal(profile[0].kind, "missile");
  assert.equal(estimateApplication(profile, { distance: 160_000, ...battleship }), 0);
  assert.equal(estimateApplication(profile, { distance: 50_000, signature: 400, speed: 40 }), 1);
  const moving = estimateApplication(profile, { distance: 50_000, ...battleship });
  assert.ok(moving > 0.8 && moving < 1, `moving battleship ${moving}`);
  const onFrigate = estimateApplication(profile, { distance: 50_000, ...frigate });
  assert.ok(onFrigate > 0 && onFrigate < 0.2, `frigate ${onFrigate}`);
});

test("a hull that closes on its target is scored at the range it will fight at", () => {
  const profile = profileFromSnapshots([smallBlaster]);
  const where = { distance: 30_000, signature: 150, speed: 0 };
  assert.ok(estimateApplication(profile, where) < 0.01, "from where it stands");
  assert.equal(estimateApplication(profile, where, { closes: true }), 1, "once it has closed");
});

test("several weapons: a mean weighted by damage per second", () => {
  const profile = profileFromSnapshots([largeRail, smallBlaster]);
  // Blaster dps = 3x the rail's (2 s cycle vs 6 s): 3/4 of the weight.
  const value = estimateApplication(profile, { distance: 30_000, signature: 400, speed: 0 });
  assert.ok(Math.abs(value - 0.25) < 0.01, `value ${value}`);
});

test("nothing readable is unknown, not zero", () => {
  assert.equal(estimateApplication([], { distance: 1000, signature: 40, speed: 0 }), null);
  assert.deepEqual(profileFromSnapshots([null, { family: "x" }]), []);
  assert.equal(reachOf([]), 0);
  assert.equal(reachOf(profileFromSnapshots([largeRail, cruiseMissile])), 150_000);
});

test("targetFacts: surface distance, signature (else radius) and speed", () => {
  const shooter = { position: { x: 0, y: 0, z: 0 }, radius: 100 };
  const target = { position: { x: 10_000, y: 0, z: 0 }, radius: 50, velocity: { x: 0, y: 300, z: 400 } };
  assert.deepEqual(targetFacts(shooter, target), { distance: 9_850, signature: 50, speed: 500 });
  assert.equal(targetFacts(shooter, { ...target, signatureRadius: 35 }).signature, 35);
});

test("a turret with no tracking speed applies nothing, as the server's turret shot gives it no chance to hit", () => {
  const noTracking = { ...largeRail, trackingSpeed: 0 };
  const profile = profileFromSnapshots([noTracking]);
  assert.equal(profile[0].kind, "turret");
  assert.equal(estimateApplication(profile, { distance: 30_000, signature: 400, speed: 0 }), 0);
  assert.equal(estimateApplication(profile, { distance: 30_000, signature: 400, speed: 200 }), 0);
});
