"use strict";

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const identity = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyStockAdjustmentIdentity",
));

const COLLISION_FOR =
  "seed stock adjustment id was already used for a different station or type";
const COLLISION_WITH =
  "seed stock adjustment id was already used with a different delta";

// Every token shape that is already committed inside the market daemon. A
// change here does not fail a test somewhere else — it silently stops a
// crash-replay from recognising its own receipt, and the stock is credited
// twice. These strings are the contract.
test("the committed token shapes are reproduced byte for byte", () => {
  assert.equal(
    identity.makeAdjustmentID("living-salvage", 1, "LES-000004", 60003760, "output", 34),
    "living-salvage:1:LES-000004:60003760:output:34",
  );
  assert.equal(
    identity.makeAdjustmentID("LES-000004", "salvage", 34),
    "LES-000004:salvage:34",
  );
  assert.equal(
    identity.makeAdjustmentID("living-industry", 1, "LEI-00000007", 60003760, "output", 34),
    "living-industry:1:LEI-00000007:60003760:output:34",
  );
  assert.equal(
    identity.makeAdjustmentID(
      "living-industry-v2", 1, 2, "LEI-00000007", 60003760, 645, "reserve", 34,
    ),
    "living-industry-v2:1:2:LEI-00000007:60003760:645:reserve:34",
  );
  assert.equal(
    identity.makeAdjustmentID("living-campaign", "LED-9", 34, 120),
    "living-campaign:LED-9:34:120",
  );
  assert.equal(
    identity.makeAdjustmentID("living-campaign", "v2", 17, "LED-9", 60003760, 34, 120),
    "living-campaign:v2:17:LED-9:60003760:34:120",
  );
  assert.equal(
    identity.makeAdjustmentID("living-replacement", "LED-9", 34),
    "living-replacement:LED-9:34",
  );
  assert.equal(
    identity.makeAdjustmentID("living-replacement", "v2", 17, "LED-9", 60003760, 34, 120, "r2"),
    "living-replacement:v2:17:LED-9:60003760:34:120:r2",
  );
  assert.equal(
    identity.makeAdjustmentID("living-faction-import", "v1", 17, 60003760, 645, 3, "q12"),
    "living-faction-import:v1:17:60003760:645:3:q12",
  );
  assert.equal(
    identity.makeAdjustmentID("living-procurement-fill", "LEO-4:s2:q90"),
    "living-procurement-fill:LEO-4:s2:q90",
  );
  assert.equal(
    identity.makeAdjustmentID("living-reprice", 17, 60003760, 34, 900, 12.5),
    "living-reprice:17:60003760:34:900:12.5",
  );
  assert.equal(
    identity.makeAdjustmentID("LEF-000012-a1b2c3d4", "reserve"),
    "LEF-000012-a1b2c3d4:reserve",
  );
});

test("a refusal is recognised however the layer that caught it wrapped it", () => {
  // Four files used to test this sentence with their own extractor, and they
  // looked in different fields. A refusal that arrived as `{ message }` counted
  // as a collision in the runtime and as a plain failure in salvage.
  const carriers = [
    new Error(COLLISION_FOR),
    { error: new Error(COLLISION_FOR) },
    { error: { message: COLLISION_WITH } },
    { errorMsg: COLLISION_FOR },
    { message: COLLISION_WITH },
    COLLISION_FOR,
    { success: false, errorMsg: `daemon rejected: ${COLLISION_WITH}` },
  ];
  for (const carrier of carriers) {
    assert.equal(
      identity.isIdentityCollision(carrier),
      true,
      `missed a collision in ${JSON.stringify(String(carrier))}`,
    );
  }
});

test("an ordinary failure is not an identity collision", () => {
  const misses = [
    null,
    undefined,
    "",
    { success: true },
    new Error("MARKET_DAEMON_UNAVAILABLE"),
    { errorMsg: "seed stock adjustment id was already used" },
    { errorMsg: "station not found" },
  ];
  for (const carrier of misses) {
    assert.equal(identity.isIdentityCollision(carrier), false);
  }
});

test("promotion happens once and only upward", () => {
  const metrics = {};
  const job = { jobID: "LEI-1" };

  assert.equal(
    identity.promoteLegacyNamespace(job, 500, {
      to: 2,
      metrics,
      metric: "industryAdjustmentNamespaceMigrations",
    }),
    true,
  );
  assert.equal(job.adjustmentNamespaceVersion, 2);
  assert.equal(job.adjustmentNamespaceMigratedAtMs, 500);
  assert.equal(metrics.industryAdjustmentNamespaceMigrations, 1);

  // Already there: no second stamp, no second count.
  assert.equal(
    identity.promoteLegacyNamespace(job, 900, {
      to: 2,
      metrics,
      metric: "industryAdjustmentNamespaceMigrations",
    }),
    false,
  );
  assert.equal(job.adjustmentNamespaceMigratedAtMs, 500);
  assert.equal(metrics.industryAdjustmentNamespaceMigrations, 1);

  assert.equal(identity.promoteLegacyNamespace(null, 900, { to: 2 }), false);
  assert.equal(identity.promoteLegacyNamespace({}, 900, {}), false);
});

test("a salvage job carries its epoch instead of a version number", () => {
  const job = { jobID: "LES-1" };
  assert.equal(
    identity.promoteLegacyNamespace(job, 700, {
      field: "adjustmentEpochMs",
      to: 1_787_000_000_000,
    }),
    true,
  );
  assert.equal(job.adjustmentEpochMs, 1_787_000_000_000);
  // An epoch already stamped is not re-stamped by a later, smaller epoch.
  assert.equal(
    identity.promoteLegacyNamespace(job, 800, {
      field: "adjustmentEpochMs",
      to: 1_786_000_000_000,
    }),
    false,
  );
  assert.equal(job.adjustmentEpochMs, 1_787_000_000_000);
});

test("a collision epoch climbs, so the salted retry cannot reuse a token", () => {
  const metrics = {};
  const demand = { demandID: "LED-9" };
  const options = { metrics, metric: "replacementAdjustmentCollisionRetries" };
  identity.bumpCollisionEpoch(demand, 100, options);
  assert.equal(demand.adjustmentCollisionEpoch, 1);
  identity.bumpCollisionEpoch(demand, 200, options);
  assert.equal(demand.adjustmentCollisionEpoch, 2);
  assert.equal(demand.adjustmentCollisionAtMs, 200);
  assert.equal(metrics.replacementAdjustmentCollisionRetries, 2);

  // A junk value on disk restarts the count rather than producing NaN.
  const poisoned = { adjustmentCollisionEpoch: "soon" };
  identity.bumpCollisionEpoch(poisoned, 300, {});
  assert.equal(poisoned.adjustmentCollisionEpoch, 1);
});

test("quarantine stamps once, then reports the record as already quarantined", () => {
  const metrics = {};
  const demand = { demandID: "LED-9", status: "pending" };
  const options = {
    lastError: COLLISION_FOR,
    metrics,
    metric: "campaignAdjustmentConflictsQuarantined",
  };

  assert.equal(identity.quarantineConflict(demand, 400, options), true);
  assert.equal(demand.status, identity.CONFLICT_STATUS);
  assert.equal(demand.adjustmentConflictAtMs, 400);
  assert.equal(demand.lastError, COLLISION_FOR);
  assert.equal(metrics.campaignAdjustmentConflictsQuarantined, 1);

  // Still true — callers break out of a loop on it — but counted once.
  assert.equal(identity.quarantineConflict(demand, 900, options), true);
  assert.equal(demand.adjustmentConflictAtMs, 400);
  assert.equal(metrics.campaignAdjustmentConflictsQuarantined, 1);

  const bare = { status: "pending" };
  identity.quarantineConflict(bare, 500, {});
  assert.equal(bare.lastError, identity.CONFLICT_STATUS);
});
