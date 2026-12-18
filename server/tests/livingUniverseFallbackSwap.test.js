"use strict";

// The swap itself, not which doctrine falls to which.
//
// `doctrineFallbacks.test.js` proves the pairing -- that every primary resolves
// to a cheaper fallback of the same role and subprofile. Nothing proved the
// runtime *swap*: `applyReplacementFallback` and `restorePrimaryFit` had never
// been executed by a test, and until the skill tier hull ladder landed on
// 2026-09-01 they had never been executed in practice either, because a census
// of a fresh population reported "pilots with a fallback: 0". The ladder puts 76
// of 400 pilots on imported Pirate doctrines, which are the only ones in the tree
// declaring a fallback, so a code path that had been dead since it was written
// now runs on every pirate loss.
//
// These cases hold it to three properties:
//
//   - the hull, the profile row and the drone bay move together, so a pilot is
//     never presenting as one ship while flying another;
//   - `primaryDoctrineID` round-trips, so the restore is a restore rather than a
//     second lookup that could disagree with the first;
//   - a further loss while already down RESETS the countdown rather than
//     extending it, so a pilot that keeps dying stays in the cheap hull instead
//     of accumulating a sentence nobody can read off the actor.
//
// The population plan walks the real route table, so this is the world lane.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));

let runtimeApi = null;
function runtime() {
  if (!runtimeApi) {
    runtimeApi = require(path.join(
      repoRoot,
      "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
    ));
  }
  return runtimeApi;
}

const T1 = 1_700_000_000_000;
const TRIP_COUNT = 2;

// Two settings decide which of the two recovery rules runs. Pin both rather than
// inheriting the operator's config/xeve.json: with the stock ledger on, recovery
// is a question about corporation stock and the countdown below never runs at
// all, which would make these cases pass or fail on somebody else's world.
function withCheapFallbackRule(body) {
  const pinned = {
    livingUniverseFallbackFitTripCount: TRIP_COUNT,
    livingUniverseCorporationStockEnabled: false,
  };
  const had = new Map();
  for (const [key, value] of Object.entries(pinned)) {
    had.set(key, Object.prototype.hasOwnProperty.call(config, key) ? config[key] : undefined);
    config[key] = value;
  }
  try {
    return body();
  } finally {
    for (const [key, previous] of had) {
      if (previous === undefined) delete config[key];
      else config[key] = previous;
    }
  }
}

// A ladder-placed pirate: the only kind of pilot in the world that has a
// fallback to fall to. `assert.ok` rather than a filter that quietly finds
// nothing, because a population with no fallback pilot is the exact regression
// this file exists to notice.
function ladderPilotWithFallback() {
  const api = runtime();
  const state = api.plan.buildPopulationPlan(400, T1);
  const actor = Object.values(state.actors).find((candidate) => (
    candidate.fallbackDoctrineID && !candidate.primaryDoctrineID
  ));
  assert.ok(actor, "no pilot in a fresh population carries a fallback fit");
  return { api, state, actor };
}

test("a loss swaps the hull, the profile row and the drone bay together", { skip }, () => {
  withCheapFallbackRule(() => {
    const { api, actor } = ladderPilotWithFallback();
    const before = {
      doctrineID: actor.doctrineID,
      fallbackDoctrineID: actor.fallbackDoctrineID,
      profileID: actor.profileID,
      shipTypeID: actor.shipTypeID,
      equipmentBand: actor.equipmentBand,
      droneBay: actor.droneBay,
    };

    assert.equal(api.machines.applyReplacementFallback(actor), true);

    assert.equal(actor.doctrineID, before.fallbackDoctrineID,
      "the pilot must be flying the fallback its own doctrine declared");
    assert.notEqual(actor.shipTypeID, 0);
    assert.notEqual(actor.profileID, before.profileID,
      "presenting as the primary while flying the fallback is the failure this catches");
    assert.notEqual(actor.droneBay, before.droneBay,
      "the bay must come from the fallback rather than being carried over");
    assert.ok(Array.isArray(actor.droneBay));

    // Everything the swap overwrote is kept, which is what makes the restore a
    // restore. All five fields, because a missing one restores as undefined.
    assert.equal(actor.primaryDoctrineID, before.doctrineID);
    assert.equal(actor.primaryProfileID, before.profileID);
    assert.equal(actor.primaryShipTypeID, before.shipTypeID);
    assert.equal(actor.primaryEquipmentBand, before.equipmentBand);
    assert.equal(actor.primaryDroneBay, before.droneBay);
    assert.equal(actor.fallbackTripsRemaining, TRIP_COUNT);
  });
});

test("the pilot's own fit comes back byte for byte", { skip }, () => {
  withCheapFallbackRule(() => {
    const { api, actor } = ladderPilotWithFallback();
    const before = { ...actor };

    api.machines.applyReplacementFallback(actor);
    api.machines.restorePrimaryFit(actor);

    for (const field of [
      "doctrineID", "profileID", "shipTypeID", "equipmentBand", "droneBay",
    ]) {
      assert.deepEqual(actor[field], before[field], `${field} did not round-trip`);
    }
    // And the actor is no longer marked as down, or the hull ladder would skip
    // it forever on the next replan.
    assert.equal(actor.primaryDoctrineID, null);
    assert.equal(actor.fallbackTripsRemaining, 0);
  });
});

test("trips flown in the fallback are what buys the primary back", { skip }, () => {
  withCheapFallbackRule(() => {
    const { api, actor } = ladderPilotWithFallback();
    const primaryDoctrineID = actor.doctrineID;

    api.machines.applyReplacementFallback(actor);
    for (let trip = 1; trip < TRIP_COUNT; trip += 1) {
      assert.equal(api.machines.recoverFromFallbackFit(actor), false,
        `trip ${trip} of ${TRIP_COUNT} must not recover the primary yet`);
      assert.equal(actor.primaryDoctrineID, primaryDoctrineID);
    }
    assert.equal(api.machines.recoverFromFallbackFit(actor), true);
    assert.equal(actor.doctrineID, primaryDoctrineID);
    assert.equal(actor.primaryDoctrineID, null);
  });
});

test("a second loss while already down resets the sentence rather than extending it", { skip }, () => {
  withCheapFallbackRule(() => {
    const { api, actor } = ladderPilotWithFallback();
    const primaryDoctrineID = actor.doctrineID;
    const primaryShipTypeID = actor.shipTypeID;

    api.machines.applyReplacementFallback(actor);
    const fallbackDoctrineID = actor.doctrineID;
    // Serve part of the sentence, then lose the fallback too.
    api.machines.recoverFromFallbackFit(actor);
    assert.equal(actor.fallbackTripsRemaining, TRIP_COUNT - 1);

    assert.equal(api.machines.applyReplacementFallback(actor), true);

    assert.equal(actor.fallbackTripsRemaining, TRIP_COUNT,
      "the countdown must reset, not accumulate");
    assert.equal(actor.doctrineID, fallbackDoctrineID,
      "a fallback has no fallback of its own, so the pilot stays where it is");
    // The hull it is owed is still the one it started in, not the one it just
    // lost -- a second swap must not overwrite the kept primary with the
    // fallback's own fields.
    assert.equal(actor.primaryDoctrineID, primaryDoctrineID);
    assert.equal(actor.primaryShipTypeID, primaryShipTypeID);
  });
});
