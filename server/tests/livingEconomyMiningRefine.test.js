"use strict";

// A mining deposit whose refine token is refused used to retry the same doomed
// token every pulse forever, and shouldHoldMiningFlight kept its miner docked
// for exactly as long. One community server logged that warning every few
// seconds for hours across a repair, an uninstall and a fresh game database,
// because the token ledger lives in the market database and the trigger is an
// unclean shutdown rather than corruption.
//
// The refusal itself is the daemon protecting stock it already credited. What
// these tests pin is the escape: a salted retry, a bounded number of them, and
// a miner that goes back to work instead of holding a deposit that will never
// settle.

// The X-Eve kernel is on in this tree's config, and its event bridge refuses
// to journal an event for a runtime it never booted. These tests are about the
// settlement path, not the kernel.
require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

// An instance of its own rather than the process singleton: the deposits and stock adjustments
// below land in a ledger nothing outside this file reads.
const runtime = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyRuntime",
)).createLivingEconomyRuntime();
const stateStore = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyState",
));
const reprocessing = require(path.join(__dirname, "../src/services/reprocessing"));

const {
  makeMiningRefineAdjustmentID,
  processPendingMiningDeposits,
  MINING_REFINE_COLLISION_SALT_LIMIT,
  setRuntimeStateForTest,
} = runtime._testing;

const COLLISION =
  "seed stock adjustment id was already used with a different delta";
const DEPOSIT_ID = "LEM-living_flight_2449:mining:1787533125913:000414";
const STATION_ID = 60000004;
const VELDSPAR = 1230;
const TRITANIUM = 34;
const NOW_MS = 1_787_600_000_000;

// The token shape is persisted inside the market daemon, so the unsalted form
// has to keep matching receipts written by every earlier release. Byte for
// byte, or a crash replay credits the same minerals twice.
test("an unsalted refine token is byte for byte what shipped", () => {
  assert.equal(
    makeMiningRefineAdjustmentID({ depositID: DEPOSIT_ID }, 38),
    `${DEPOSIT_ID}:refine:38`,
  );
});

test("the salt is appended, so a salted token cannot collide with the committed one", () => {
  assert.equal(
    makeMiningRefineAdjustmentID(
      { depositID: DEPOSIT_ID, adjustmentCollisionEpoch: 1 },
      38,
    ),
    `${DEPOSIT_ID}:refine:38:r1`,
  );
  assert.equal(
    makeMiningRefineAdjustmentID(
      { depositID: DEPOSIT_ID, adjustmentCollisionEpoch: 2 },
      38,
    ),
    `${DEPOSIT_ID}:refine:38:r2`,
  );
  // Junk on disk reads as unsalted rather than as `r NaN`.
  assert.equal(
    makeMiningRefineAdjustmentID(
      { depositID: DEPOSIT_ID, adjustmentCollisionEpoch: "soon" },
      38,
    ),
    `${DEPOSIT_ID}:refine:38`,
  );
});

// One ore type, one mineral, fixed yield: the point of these tests is the
// collision path, and reprocessing data that changes with the SDE would make
// the deltas move underneath it.
async function withStubbedReprocessing(body) {
  const originalProfile = reprocessing.getReprocessingProfile;
  const originalMaterials = reprocessing.getTypeMaterials;
  reprocessing.getReprocessingProfile = (typeID) =>
    (Number(typeID) === VELDSPAR ? { portionSize: 100 } : null);
  reprocessing.getTypeMaterials = (typeID) =>
    (Number(typeID) === VELDSPAR
      ? [{ materialTypeID: TRITANIUM, quantity: 415 }]
      : []);
  try {
    // Awaited inside the try: a bare `return body()` restores the real
    // reprocessing data before the first pulse has even run.
    return await body();
  } finally {
    reprocessing.getReprocessingProfile = originalProfile;
    reprocessing.getTypeMaterials = originalMaterials;
  }
}

function installState(depositOverrides = {}) {
  const state = stateStore.buildDefaultState();
  state.miningDeposits[DEPOSIT_ID] = {
    depositID: DEPOSIT_ID,
    status: "pending",
    assignedFlightID: "living_flight_2449",
    cycleID: "living_flight_2449:mining:1787533125913:000414",
    destinationStationID: STATION_ID,
    ore: [{ typeID: VELDSPAR, typeName: "Veldspar", quantity: 10_000, volume: 0.1 }],
    oreUnits: 10_000,
    oreVolumeM3: 1_000,
    creditedTypeIDs: [],
    outputValuations: [],
    refineryEfficiency: 0.72,
    createdAtMs: NOW_MS - 60_000,
    lastUpdatedAtMs: NOW_MS - 60_000,
    ...depositOverrides,
  };
  setRuntimeStateForTest(state, NOW_MS);
  return state;
}

function livingStateWithMiner() {
  return {
    flights: {
      living_flight_2449: {
        flightID: "living_flight_2449",
        family: "miner",
        phase: "docked",
        lastTransitionReason: "waiting-for-mining-deposit-credit",
        nextTransitionAtMs: NOW_MS + 600_000,
        miningManifest: {
          depositID: DEPOSIT_ID,
          depositStatus: "pending",
          depositedAtMs: 0,
          lastError: null,
        },
      },
    },
  };
}

// Refuses exactly the tokens it is told to and records everything it was asked
// for, so a test can assert which token the next pulse used.
function ledger(poisonedTokens) {
  const poisoned = new Set(poisonedTokens);
  const submitted = [];
  const submit = async (adjustments) => adjustments.map((adjustment) => {
    submitted.push(String(adjustment.adjustmentID));
    if (poisoned.has(String(adjustment.adjustmentID))) {
      return { success: false, retryable: true, error: new Error(COLLISION) };
    }
    return {
      success: true,
      response: {
        station_id: adjustment.station.stationID,
        type_id: adjustment.good.typeID,
        quantity: adjustment.deltaQuantity,
        price: 5,
      },
    };
  });
  return { submit, submitted };
}

test("a refused refine token salts the deposit instead of wedging it", async () => {
  await withStubbedReprocessing(async () => {
    const state = installState();
    const livingState = livingStateWithMiner();
    const deposit = state.miningDeposits[DEPOSIT_ID];
    const first = ledger([`${DEPOSIT_ID}:refine:${TRITANIUM}`]);

    await processPendingMiningDeposits(
      livingState,
      new Map(),
      NOW_MS,
      null,
      first.submit,
    );

    assert.deepEqual(first.submitted, [`${DEPOSIT_ID}:refine:${TRITANIUM}`]);
    assert.equal(deposit.status, "pending");
    assert.equal(deposit.adjustmentCollisionEpoch, 1);
    assert.equal(deposit.lastError, COLLISION);
    assert.equal(state.metrics.miningRefineAdjustmentCollisionRetries, 1);
    // Nothing was credited, so nothing was double-counted.
    assert.deepEqual(deposit.creditedTypeIDs, []);
    assert.equal(state.metrics.mineralUnitsRefined, 0);

    // Next pulse: the salted token is free, so the minerals land and the
    // deposit finally settles.
    const second = ledger([`${DEPOSIT_ID}:refine:${TRITANIUM}`]);
    await processPendingMiningDeposits(
      livingState,
      new Map(),
      NOW_MS + 30_000,
      null,
      second.submit,
    );

    assert.deepEqual(second.submitted, [`${DEPOSIT_ID}:refine:${TRITANIUM}:r1`]);
    assert.equal(deposit.status, "delivered");
    assert.equal(deposit.lastError, null);
    assert.deepEqual(deposit.creditedTypeIDs, [TRITANIUM]);
    assert.equal(state.metrics.miningDepositsDelivered, 1);
    assert.equal(state.metrics.miningDepositsQuarantined, 0);
    // 10,000 units at portion size 100 is 100 portions, 415 Tritanium each,
    // at the 0.72 efficiency frozen on the deposit.
    assert.equal(state.metrics.mineralUnitsRefined, Math.floor(415 * 100 * 0.72));
    assert.equal(
      livingState.flights.living_flight_2449.miningManifest.depositStatus,
      "delivered",
    );
  });
});

test("a clash the salt cannot escape is quarantined, and the miner goes back to work", async () => {
  await withStubbedReprocessing(async () => {
    const state = installState();
    const livingState = livingStateWithMiner();
    const deposit = state.miningDeposits[DEPOSIT_ID];
    const manifest = livingState.flights.living_flight_2449.miningManifest;
    // Every salted spelling is taken, which is not a rewound cycle counter and
    // not something a further retry can reconcile.
    const poisoned = [`${DEPOSIT_ID}:refine:${TRITANIUM}`];
    for (let salt = 1; salt <= MINING_REFINE_COLLISION_SALT_LIMIT; salt += 1) {
      poisoned.push(`${DEPOSIT_ID}:refine:${TRITANIUM}:r${salt}`);
    }

    for (let pulse = 0; pulse <= MINING_REFINE_COLLISION_SALT_LIMIT; pulse += 1) {
      const pass = ledger(poisoned);
      await processPendingMiningDeposits(
        livingState,
        new Map(),
        NOW_MS + (pulse * 30_000),
        null,
        pass.submit,
      );
      assert.equal(pass.submitted.length, 1, `pulse ${pulse} submitted once`);
    }

    assert.equal(deposit.status, "adjustment_conflict");
    assert.equal(deposit.adjustmentCollisionEpoch, MINING_REFINE_COLLISION_SALT_LIMIT);
    assert.equal(deposit.lastError, COLLISION);
    assert.equal(state.metrics.miningDepositsQuarantined, 1);
    assert.equal(
      state.metrics.miningRefineAdjustmentCollisionRetries,
      MINING_REFINE_COLLISION_SALT_LIMIT,
    );
    assert.equal(state.metrics.miningDepositsDelivered, 0);
    assert.equal(manifest.depositStatus, "lost");
    assert.equal(manifest.lastError, "MINING_REFINE_ADJUSTMENT_CONFLICT");
    assert.ok(
      state.events.some((event) => event.kind === "mining_deposit_conflict"),
      "the quarantine is on the event journal",
    );

    // A quarantined deposit is out of the pending scan, so it stops asking.
    const after = ledger(poisoned);
    await processPendingMiningDeposits(
      livingState,
      new Map(),
      NOW_MS + 600_000,
      null,
      after.submit,
    );
    assert.deepEqual(after.submitted, []);
  });
});

// The ordinary deferral is the one that must keep retrying: a daemon that was
// down, or a row that was stale, is not an identity clash and salting it would
// forfeit an idempotent replay for no reason.
test("an ordinary failure keeps retrying the same token, unsalted", async () => {
  await withStubbedReprocessing(async () => {
    const state = installState();
    const livingState = livingStateWithMiner();
    const deposit = state.miningDeposits[DEPOSIT_ID];
    const submitted = [];
    const submit = async (adjustments) => adjustments.map((adjustment) => {
      submitted.push(String(adjustment.adjustmentID));
      return {
        success: false,
        retryable: true,
        error: new Error("MARKET_DAEMON_UNAVAILABLE"),
      };
    });

    await processPendingMiningDeposits(livingState, new Map(), NOW_MS, null, submit);
    await processPendingMiningDeposits(
      livingState,
      new Map(),
      NOW_MS + 30_000,
      null,
      submit,
    );

    assert.deepEqual(submitted, [
      `${DEPOSIT_ID}:refine:${TRITANIUM}`,
      `${DEPOSIT_ID}:refine:${TRITANIUM}`,
    ]);
    assert.equal(deposit.status, "pending");
    assert.equal(deposit.lastError, "market-credit-deferred");
    assert.equal(deposit.adjustmentCollisionEpoch, undefined);
    assert.equal(state.metrics.miningRefineAdjustmentCollisionRetries, 0);
  });
});
