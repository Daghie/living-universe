"use strict";

// b31 save-fence P3b F2 (R18 audit F2): the tackler refit caught EVERY error from its ledger transaction as 'rolled back
// whole', deleted its intent and marked the wing settled - but a pending fence means the batch is committed in the cache.
// The intent (which owns both tokens) must survive a pending outcome; a real failure still drops it as before.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const { createWingTacklerRefit } = require("../src/_secondary/wingTacklerRefit");
const { pendingError } = require("../src/_secondary/persistencePending");

function fixture(transactionError) {
  const actor = { actorID: "A1", flightID: "F1", corporationID: 5, stockReservationID: "old-token", skillTier: 1,
    tacklerRefitIntent: { id: "op1", corporationID: 5, oldToken: "old-token", newToken: "new-token", stationID: 60001,
      shipTypeID: 587, items: [{ typeID: 1, quantity: 1 }], oldItems: [{ typeID: 2, quantity: 1 }], doctrineID: "d", profileID: "p" } };
  const issues = { "old-token": { status: "issued", actorID: "A1" } };
  const ledger = { deployments: { getIssue: (_corp, token) => issues[token] || null, batch: run => run(),
      returnFit: () => ({ success: true }), reserve: () => ({ success: true }), issue: () => ({ success: true }) },
    factionResources: { transaction: () => { throw transactionError; } } };
  const marks = [];
  const d = { ledger: () => ledger, checkpoint: () => true, markActor: a => marks.push(a.actorID), variants: () => [],
    actors: () => [actor], hullMass: () => 1, assignDoctrine() {}, fallbackDoctrineID: () => "x" };
  return { actor, refit: createWingTacklerRefit(d), marks };
}

test("F2: a pending fence keeps the refit intent and reports pending (not settled)", () => {
  const f = fixture(pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING"));
  const outcome = f.refit.applyIntent(f.actor, 1000);
  assert.equal(outcome.status, "pending");
  assert.ok(f.actor.tacklerRefitIntent, "the intent survives: it owns both tokens");
  assert.equal(f.actor.tacklerRefitIntent.newToken, "new-token");
});

test("F2: a real failure still drops the intent (unchanged behaviour, guard)", () => {
  const f = fixture(new Error("TACKLER_REFIT_STOCK_UNAVAILABLE"));
  const outcome = f.refit.applyIntent(f.actor, 1000);
  assert.equal(outcome.status, "unchanged");
  assert.equal(f.actor.tacklerRefitIntent, undefined);
});
