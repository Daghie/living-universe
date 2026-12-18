"use strict";

// Audit of the late #279 insertions into shared files: a partial record (saved by an
// older or interrupted trip) must not crash ordinary travel or the flight tick.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const continuation = require("../src/_secondary/miningSiteContinuation");
const permissions = require("../src/_secondary/miningSitePermissions");

test("a saved mining-site route with a missing leg still routes between the legs it has", () => {
  const operation = { miningSiteRoutes: { systemIDs: [1, 2, 3], homeSystemIDs: [3, 4] } };
  assert.deepEqual(permissions.savedMiningSiteRoute(operation, 1, 4), [1, 2, 3, 4]);
  assert.equal(permissions.savedMiningSiteRoute({ miningSiteRoutes: {} }, 1, 2), null);
  assert.equal(permissions.savedMiningSiteRoute({}, 1, 2), null);
});

test("an expired site transition on a flight whose manifest was already cleared does not throw", () => {
  const marks = [];
  const { resume } = continuation.createMiningSiteContinuation({
    expired: () => true, mark: flight => marks.push(flight), search: { clear() {} },
    dispatch: { use() { throw Error("unused"); } }, checkpoint: () => true,
  });
  const flight = { family: "miner", miningSiteTransition: { moving: true } };
  assert.equal(resume(flight, 1000), false);
  assert.equal(flight.miningSiteTransition, undefined);
  assert.equal(marks.length, 1);
});

test("the current-site route override tolerates a missing route and a flight without a manifest", () => {
  const flight = { miningManifest: { currentSite: { systemID: 5 } } };
  assert.equal(continuation.routeForCurrentSite(undefined, flight), undefined);
  assert.deepEqual(continuation.routeForCurrentSite({ a: 1 }, {}), { a: 1 });
  assert.equal(continuation.routeForCurrentSite({ station: 9 }, flight).systemID, 5);
});
