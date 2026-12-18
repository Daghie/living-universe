"use strict";

require("./helpers/isolatedGameStore");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  buildMissileDynamicEntity,
} = require("../src/space/runtime/missileEntity");
const {
  evolveDestinyTick,
} = require("../src/space/runtime/scene/evolve");

function resumeFlight({ targetX, remainingMs, launchAtMs }) {
  const position = (x) => ({ x, y: 0, z: 0 });
  const target = { itemID: 2, kind: "ship", position: position(targetX), radius: 25, isMassive: true };
  const attacker = { itemID: 1, position: position(-5000), direction: position(1) };
  const snapshot = { chargeTypeID: 210, maxVelocity: 4125 };
  const receipts = [];
  const hits = [];
  const removed = [];
  attacker.persistIssuedFlight = (token, cursor) => {
    receipts.push({ token, cursor });
    return true;
  };
  const missile = buildMissileDynamicEntity(attacker, target, snapshot, launchAtMs, {
    issuedDischarge: { token: "paid-bank", dispatch: { flight: {} } },
    recoverIssuedFlight: {
      position: position(0), velocity: position(4125), direction: position(1),
      targetPoint: target.position, mode: "MISSILE", snapshot, elapsedTicks: 3, remainingMs,
    },
  });
  missile.effectStamp = 7;
  const park = {};
  const scene = {
    getCurrentSimTimeMs: () => launchAtMs,
    getDestinyPark: () => park,
    collectEvolveBalls: () => [missile],
    getEntityByID: (id) => id === target.itemID ? target : missile,
    reboxBall: () => {},
    sendDueMidWarpTransmissions: () => {},
    resolveMissileHit: (ball, victim) => hits.push([ball.issuedDischarge.token, victim.itemID]),
    removeMissileWithoutHit: (ball, details) => removed.push(details.reason),
  };
  return { scene, missile, hits, removed, receipts };
}

test("a restored paid flight has its saved movement time after delayed admission", () => {
  const { scene, missile, hits, removed, receipts } = resumeFlight({
    targetX: 3200, remainingMs: 1656.147, launchAtMs: 10000,
  });
  const frame = { stamp: 22, startSimTimeMs: 25000, simTimeMs: 26000 };
  evolveDestinyTick.call(scene, frame);
  assert.deepEqual(hits, [["paid-bank", 2]]);
  assert.deepEqual(removed, []);
  assert.deepEqual(receipts, []);
  assert.equal(missile.expiresAtMs, 26656.147);
});

test("cold admission grants only one saved budget across later Evolve frames", () => {
  const { scene, missile, hits, removed, receipts } = resumeFlight({
    targetX: 20000, remainingMs: 2656, launchAtMs: 10000,
  });
  evolveDestinyTick.call(scene, { stamp: 22, startSimTimeMs: 25000, simTimeMs: 26000 });
  assert.equal(receipts[0].cursor.remainingMs, 1656);
  assert.equal(receipts[0].cursor.elapsedTicks, 4);
  assert.equal(missile.effectStamp, 19);
  evolveDestinyTick.call(scene, { stamp: 23, startSimTimeMs: 26000, simTimeMs: 27000 });
  assert.deepEqual(hits, []);
  assert.deepEqual(removed, ["expired"]);
  assert.equal(receipts[1].cursor.end.reason, "expired");
  assert.equal(missile.expiresAtMs, 27656);
});
