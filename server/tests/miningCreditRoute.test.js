"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
const { savedMiningSiteRoute } = require("../src/_secondary/miningSitePermissions");

// Home 1 -> 2 -> 3 (first belt). Second belt 4 hangs off 2. The escort met the miner at 1 (meeting road [9, 1]).
function hopping(extra = {}) {
  const operation = { ownerID: "MM-x", empireRequest: true, status: "outbound", rendezvousSystemIDs: [9, 1],
    escortHomeSystemIDs: [1, 9, 8], systemIDs: [1, 2, 4],
    miningSiteRoutes: { systemIDs: [3, 2, 4], homeSystemIDs: [1, 2, 4], previousHomeSystemIDs: [1, 2, 3] }, ...extra };
  return { family: "miner", lowsecExpedition: operation, missionJourney: { ownerID: "MM-x" } };
}
const world = { getSolarSystemByID: () => ({}) };

test("a rendezvous wing may hop to a saved second belt in another system, miner and escort alike", () => {
  const miner = hopping(), escort = { ...hopping(), family: "escort" };
  for (const flight of [miner, escort]) {
    assert.deepEqual(permission.route(flight, 3, 4), [3, 2, 4]);
    assert.deepEqual(permission.route(flight, 3, 1), [3, 2, 1]);
  }
});

test("a rendezvous wing that has not hopped keeps the meeting road before and after the trip", () => {
  const flight = hopping({ miningSiteRoutes: undefined, status: "rendezvous" });
  assert.deepEqual(permission.route(flight, 9, 1), [9, 1]);
  const forming = hopping({ status: "forming" });
  assert.deepEqual(permission.route(forming, 9, 1), [9, 1]);
});

test("a homebound escort still routes over its recorded meeting and home legs after a hop", () => {
  const flight = hopping({ escortHomebound: true });
  assert.deepEqual(permission.route(flight, 1, 8), [1, 9, 8]);
  assert.deepEqual(savedMiningSiteRoute(hopping().lowsecExpedition, 1, 8), [1, 9, 8]);
});

const { settleAbandonedHop } = require("../src/_secondary/miningHopSettlement");

test("a wing recalled while hopping closes the cargo record of the belt it finished", () => {
  const flight = { family: "miner", miningSiteTransition: { moving: true },
    miningManifest: { ore: [{ typeID: 46280, quantity: 333 }], completedAtMs: 0, siteSequence: 1, siteTravelPending: true } };
  assert.equal(settleAbandonedHop(flight, 5000), true);
  assert.equal(flight.miningManifest.completedAtMs, 5000);
  assert.equal(flight.miningManifest.siteTravelPending, undefined);
  assert.equal(flight.miningSiteTransition, undefined);
  // Nothing to settle: no hop, no ore, or already closed.
  for (const manifest of [{ ore: [{ quantity: 5 }], completedAtMs: 0 }, { ore: [], completedAtMs: 0, siteSequence: 1 },
    { ore: [{ quantity: 5 }], completedAtMs: 9, siteSequence: 1 }]) {
    assert.equal(settleAbandonedHop({ family: "miner", miningManifest: manifest }, 5000), false);
  }
});
