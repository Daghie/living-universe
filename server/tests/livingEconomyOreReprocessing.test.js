"use strict";

// Ore used to be a dead end. A corporation could hold two million units of
// Veldspar and be blocked on Tritanium at the same time, because every recipe
// in the economy consumes minerals, no blueprint makes one, and the only
// ore->mineral conversion in the tree fired on a single path — a miner flight
// docking at a refinery. Procurement bid for the ore, the ore landed, and
// nothing ever ate it.
//
// What these tests pin is the stage that closes that gap, and the two things
// that make it safe rather than merely present: it converts only what a
// shortfall needs, and its debit and its credit cannot disagree.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const stage = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyReprocessing",
));
const stateStore = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyState",
));

const VELDSPAR = 1230;
const SCORDITE = 1228;
const TRITANIUM = 34;
const PYERITE = 35;
const STATION_ID = 60000004;
const OTHER_STATION_ID = 60000010;
const NOW_MS = 1_787_600_000_000;

// One portion of Veldspar is 415 Tritanium; one of Scordite is 346 Tritanium
// and 173 Pyerite. Fixed here rather than read from the SDE so the deltas below
// do not move when CCP's data does.
const REPROCESSING = {
  getReprocessingProfile(typeID) {
    if (Number(typeID) === VELDSPAR || Number(typeID) === SCORDITE) {
      return { portionSize: 100 };
    }
    return null;
  },
  getTypeMaterials(typeID) {
    if (Number(typeID) === VELDSPAR) {
      return [{ materialTypeID: TRITANIUM, quantity: 415 }];
    }
    if (Number(typeID) === SCORDITE) {
      return [
        { materialTypeID: TRITANIUM, quantity: 346 },
        { materialTypeID: PYERITE, quantity: 173 },
      ];
    }
    return [];
  },
};

const STATIONS = [
  { stationID: STATION_ID, name: "Test Dock", systemID: 30000001, corporationID: 1000001 },
  { stationID: OTHER_STATION_ID, name: "Far Dock", systemID: 30000002, corporationID: 1000002 },
];

function getStation(stationID) {
  return STATIONS.find((station) => station.stationID === Number(stationID)) || null;
}

function stockKey(stationID, typeID) {
  return `${stationID}:${typeID}`;
}

function makeStock(rows) {
  const map = new Map();
  for (const row of rows) {
    map.set(stockKey(row.stationID, row.typeID), {
      station_id: row.stationID,
      type_id: row.typeID,
      quantity: row.quantity,
      price: row.price || 5,
    });
  }
  return map;
}

function getStockRow(stockMap, stationID, typeID) {
  return stockMap.get(stockKey(Number(stationID), Number(typeID))) || {
    station_id: Number(stationID),
    type_id: Number(typeID),
    quantity: 0,
    price: 0,
  };
}

// A pending replacement demand whose production plan is short of a mineral the
// whole region cannot cover — the exact shape `demandCoverage` writes when it
// stamps a requirement PRODUCTION_INPUT_STOCK_EXHAUSTED.
function stateShortOf(mineralTypeID, requiredQuantity, regionalAvailable = 0) {
  const state = stateStore.buildDefaultState();
  state.replacementDemands["LER-000001"] = {
    demandID: "LER-000001",
    status: "pending",
    stationID: STATION_ID,
    fulfilledQuantities: {},
    requirements: [{
      typeID: 587,
      quantity: 1,
      supply: {
        supplyStatus: "blocked_inputs",
        blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
        blockedInputsSinceMs: NOW_MS - 600_000,
        producerStationID: STATION_ID,
        inputRequirements: [{
          typeID: mineralTypeID,
          typeName: "mineral",
          requiredQuantity,
          availableQuantity: 0,
          regionalAvailableQuantity: regionalAvailable,
          routableQuantity: 0,
          missingQuantity: requiredQuantity,
        }],
      },
    }],
  };
  return state;
}

function dependencies(overrides = {}) {
  return {
    getStockRow,
    getStation,
    reprocessing: REPROCESSING,
    stations: STATIONS,
    resolveEfficiency: () => 1,
    maxRunsPerPulse: 8,
    ...overrides,
  };
}

// Records every token it was asked for and refuses the ones it is told to, so a
// test can assert which leg ran and in what order.
function ledger(poisonedTokens = []) {
  const poisoned = new Set(poisonedTokens);
  const submitted = [];
  const submit = async (adjustments) => adjustments.map((adjustment) => {
    submitted.push({
      id: String(adjustment.adjustmentID),
      delta: adjustment.deltaQuantity,
      typeID: adjustment.good.typeID,
    });
    if (poisoned.has(String(adjustment.adjustmentID))) {
      return {
        success: false,
        error: new Error("seed stock adjustment id was already used with a different delta"),
      };
    }
    return { success: true, response: {} };
  });
  return { submit, submitted };
}

test("the shortfall is what the region cannot cover, not what the station lacks", () => {
  // The producer holds none of it, but the region holds 90,000 of the 100,000:
  // the hauler answers that, and only the last 10,000 wants an ore in a hopper.
  const state = stateShortOf(TRITANIUM, 100_000, 90_000);
  assert.deepEqual(
    [...stage.listMineralShortfalls(state).entries()],
    [[TRITANIUM, 10_000]],
  );
});

test("a requirement the region can cover asks for no reprocessing at all", () => {
  const state = stateShortOf(TRITANIUM, 100_000, 100_000);
  assert.equal(stage.listMineralShortfalls(state).size, 0);
});

test("the cheapest ore that yields the mineral goes in the hopper", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  // Both ores are on the same dock, and both yield Tritanium. Scordite is worth
  // more per unit and yields less of it, so Veldspar is the one that burns.
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
    { stationID: STATION_ID, typeID: SCORDITE, quantity: 100_000 },
  ]);

  const runs = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);

  assert.equal(runs.length, 1);
  assert.equal(runs[0].oreTypeID, VELDSPAR);
  // 4,150 Tritanium at 415 per portion is ten portions, and a portion is 100
  // units of ore. Whole portions only: a remainder stays ore.
  assert.equal(runs[0].orePortions, 10);
  assert.equal(runs[0].oreUnits, 1_000);
  assert.deepEqual(runs[0].outputs, [
    { typeID: TRITANIUM, typeName: "Tritanium", quantity: 4_150 },
  ]);
  assert.equal(state.metrics.oreReprocessingRunsPlanned, 1);
});

test("only enough ore for the shortfall is converted, never the whole shelf", async () => {
  const state = stateShortOf(TRITANIUM, 415);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 2_000_000 },
  ]);

  const runs = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);

  assert.equal(runs.length, 1);
  assert.equal(runs[0].orePortions, 1);
  assert.equal(runs[0].oreUnits, 100);
});

test("a dock holding less than one portion is not a source", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 99 },
  ]);

  assert.deepEqual(await stage.planRuns(state, stockMap, dependencies(), NOW_MS), []);
});

test("a shortfall a pending run already promises is not planned twice", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
  ]);

  const first = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);
  assert.equal(first.length, 1);
  // Nothing has settled yet — the minerals are owed, not credited — and the
  // coverage audit still reports the same shortfall.
  const second = await stage.planRuns(state, stockMap, dependencies(), NOW_MS + 15_000);
  assert.deepEqual(second, []);
  assert.equal(Object.keys(state.reprocessingRuns).length, 1);
});

test("the ore is debited before the minerals are credited, and never in one batch", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
  ]);
  const [run] = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);

  const first = ledger();
  await stage.settleRuns(state, stockMap, dependencies({ submitAdjustments: first.submit }), NOW_MS);
  assert.deepEqual(first.submitted, [
    { id: `${run.runID}:ore:${VELDSPAR}`, delta: -1_000, typeID: VELDSPAR },
  ]);
  assert.equal(run.status, "pending");
  assert.equal(run.oreDebitedAtMs, NOW_MS);
  assert.equal(state.metrics.oreUnitsReprocessed, 1_000);
  assert.deepEqual(run.creditedTypeIDs, []);

  const second = ledger();
  await stage.settleRuns(
    state,
    stockMap,
    dependencies({ submitAdjustments: second.submit }),
    NOW_MS + 15_000,
  );
  assert.deepEqual(second.submitted, [
    { id: `${run.runID}:mineral:${TRITANIUM}`, delta: 4_150, typeID: TRITANIUM },
  ]);
  assert.equal(run.status, "settled");
  assert.deepEqual(run.creditedTypeIDs, [TRITANIUM]);
  assert.equal(state.metrics.mineralUnitsReprocessed, 4_150);
  assert.equal(state.metrics.oreReprocessingRunsSettled, 1);
});

test("a debit that does not land credits nothing, and retries the same token", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
  ]);
  const [run] = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);
  const submitted = [];
  const submit = async (adjustments) => adjustments.map((adjustment) => {
    submitted.push(String(adjustment.adjustmentID));
    return { success: false, error: new Error("MARKET_DAEMON_UNAVAILABLE") };
  });

  await stage.settleRuns(state, stockMap, dependencies({ submitAdjustments: submit }), NOW_MS);
  await stage.settleRuns(
    state,
    stockMap,
    dependencies({ submitAdjustments: submit }),
    NOW_MS + 15_000,
  );

  assert.deepEqual(submitted, [
    `${run.runID}:ore:${VELDSPAR}`,
    `${run.runID}:ore:${VELDSPAR}`,
  ]);
  assert.equal(run.status, "pending");
  assert.equal(run.oreDebitedAtMs, 0);
  assert.equal(run.lastError, "ore-debit-deferred");
  assert.equal(state.metrics.mineralUnitsReprocessed, 0);
});

// The mining deposit answers a token clash by salting and trying again, because
// the worst case there is crediting the same minerals twice. A debit cannot
// take that trade: the worst case is destroying the ore twice.
test("a token clash on the debit is quarantined, never salted", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
  ]);
  const [run] = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);
  const pass = ledger([`${run.runID}:ore:${VELDSPAR}`]);

  await stage.settleRuns(state, stockMap, dependencies({ submitAdjustments: pass.submit }), NOW_MS);

  assert.equal(run.status, "adjustment_conflict");
  assert.equal(run.adjustmentCollisionEpoch, undefined);
  assert.equal(state.metrics.oreReprocessingRunsQuarantined, 1);
  assert.equal(state.metrics.oreUnitsReprocessed, 0);

  // A quarantined run is out of the pending scan, so it stops asking — and the
  // shortfall is free to be planned again under a fresh run ID.
  const after = ledger([`${run.runID}:ore:${VELDSPAR}`]);
  await stage.settleRuns(
    state,
    stockMap,
    dependencies({ submitAdjustments: after.submit }),
    NOW_MS + 15_000,
  );
  assert.deepEqual(after.submitted, []);
  const replanned = await stage.planRuns(state, stockMap, dependencies(), NOW_MS + 15_000);
  assert.equal(replanned.length, 1);
  assert.notEqual(replanned[0].runID, run.runID);
});

test("a token clash on the credit salts, three times, and then gives up", async () => {
  const state = stateShortOf(TRITANIUM, 4_150);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
  ]);
  const [run] = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);
  await stage.settleRuns(
    state,
    stockMap,
    dependencies({ submitAdjustments: ledger().submit }),
    NOW_MS,
  );

  const poisoned = [`${run.runID}:mineral:${TRITANIUM}`];
  for (let salt = 1; salt <= stage.COLLISION_SALT_LIMIT; salt += 1) {
    poisoned.push(`${run.runID}:mineral:${TRITANIUM}:r${salt}`);
  }
  const seen = [];
  for (let pulse = 0; pulse <= stage.COLLISION_SALT_LIMIT; pulse += 1) {
    const pass = ledger(poisoned);
    await stage.settleRuns(
      state,
      stockMap,
      dependencies({ submitAdjustments: pass.submit }),
      NOW_MS + ((pulse + 1) * 15_000),
    );
    seen.push(...pass.submitted.map((entry) => entry.id));
  }

  assert.deepEqual(seen, poisoned);
  assert.equal(run.status, "adjustment_conflict");
  assert.equal(
    state.metrics.oreReprocessingAdjustmentCollisionRetries,
    stage.COLLISION_SALT_LIMIT,
  );
  assert.equal(state.metrics.oreReprocessingRunsQuarantined, 1);
  // The ore was consumed and the minerals were forfeited. That is a real loss,
  // and it is visible rather than silent.
  assert.equal(state.metrics.oreUnitsReprocessed, 1_000);
  assert.equal(state.metrics.mineralUnitsReprocessed, 0);
});

// Item 9: the yield is a calculation now, not one number in a config file.
test("yield comes from the station, the refiner and the operator's multiplier", () => {
  const stationOnly = stage.resolveRefineryEfficiency({ stationBaseYield: 0.5 });
  assert.equal(stationOnly, 0.5);

  // Reprocessing V is +3%/level and Reprocessing Efficiency V is +2%/level.
  const skilled = stage.resolveRefineryEfficiency({
    stationBaseYield: 0.5,
    pilot: { skills: { 3385: 5, 3389: 5 } },
  });
  assert.equal(Number(skilled.toFixed(6)), Number((0.5 * 1.15 * 1.10).toFixed(6)));

  // A better dock beats a better refiner, which is the point of reading both.
  assert.ok(stage.resolveRefineryEfficiency({ stationBaseYield: 0.7 }) > skilled);

  // The operator's multiplier scales the result and the ceiling still holds.
  assert.equal(
    stage.resolveRefineryEfficiency({ stationBaseYield: 0.5, globalMultiplier: 0.5 }),
    0.25,
  );
  assert.equal(
    stage.resolveRefineryEfficiency({ stationBaseYield: 0.9, globalMultiplier: 2 }),
    stage.MAXIMUM_YIELD,
  );
});

test("mobilization closes the gap to the ceiling and never passes it", () => {
  const peace = stage.resolveRefineryEfficiency({ stationBaseYield: 0.5 });
  const war = stage.resolveRefineryEfficiency({
    stationBaseYield: 0.5,
    mobilizationRamp: 1,
  });
  assert.equal(peace, 0.5);
  assert.equal(war, stage.MAXIMUM_YIELD);
  assert.ok(stage.resolveRefineryEfficiency({
    stationBaseYield: 0.5,
    mobilizationRamp: 0.5,
  }) > peace);
});

test("a run settles at the yield frozen on it, not at today's", async () => {
  const state = stateShortOf(TRITANIUM, 2_075);
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: VELDSPAR, quantity: 100_000 },
  ]);
  const [run] = await stage.planRuns(
    state,
    stockMap,
    dependencies({ resolveEfficiency: () => 0.5 }),
    NOW_MS,
  );

  assert.equal(run.efficiency, 0.5);
  // Ten portions at 415 Tritanium and half of it comes out.
  assert.deepEqual(run.outputs, [
    { typeID: TRITANIUM, typeName: "Tritanium", quantity: 2_075 },
  ]);

  const debit = ledger();
  await stage.settleRuns(
    state,
    stockMap,
    // The world's yield has doubled since this run was planned. The run does
    // not notice, because its outputs were frozen at planning — which is what
    // keeps a settlement replay from colliding at the market daemon.
    dependencies({ submitAdjustments: debit.submit, resolveEfficiency: () => 1 }),
    NOW_MS,
  );
  const credit = ledger();
  await stage.settleRuns(
    state,
    stockMap,
    dependencies({ submitAdjustments: credit.submit, resolveEfficiency: () => 1 }),
    NOW_MS + 15_000,
  );

  assert.deepEqual(credit.submitted, [
    { id: `${run.runID}:mineral:${TRITANIUM}`, delta: 2_075, typeID: TRITANIUM },
  ]);
});

test("every mineral a conversion yields counts against its own shortfall", async () => {
  // Short of Pyerite, which only Scordite carries — and the Tritanium that
  // comes out with it must not then be planned for a second time.
  const state = stateShortOf(PYERITE, 1_730);
  state.replacementDemands["LER-000001"].requirements[0].supply.inputRequirements.push({
    typeID: TRITANIUM,
    typeName: "Tritanium",
    requiredQuantity: 3_000,
    availableQuantity: 0,
    regionalAvailableQuantity: 0,
    routableQuantity: 0,
    missingQuantity: 3_000,
  });
  const stockMap = makeStock([
    { stationID: STATION_ID, typeID: SCORDITE, quantity: 100_000 },
  ]);

  const runs = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);

  // Nine portions cover the Tritanium and all but 173 of the Pyerite, so a
  // second run tops that up. Ten portions in total — not the nineteen it would
  // take if each mineral were sized as though the other one were not coming
  // out of the same rock.
  assert.equal(runs.reduce((sum, run) => sum + run.orePortions, 0), 10);
  assert.ok(runs.every((run) => run.oreTypeID === SCORDITE));
  const yielded = new Map();
  for (const run of runs) {
    for (const output of run.outputs) {
      yielded.set(output.typeID, (yielded.get(output.typeID) || 0) + output.quantity);
    }
  }
  assert.equal(yielded.get(TRITANIUM), 3_460);
  assert.equal(yielded.get(PYERITE), 1_730);
});


test("pirate and empire factory demand may refine advanced ore (#254/#264 owner: refine all ore, including advanced and moon ore, 3 Oct 2026)", async () => {
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const pirate = owners.EMPLOYERS.find(e => e.pirate);
  const empire = owners.EMPLOYERS.find(e => !e.pirate);
  const SPODUMAIN = 19;
  for (const employer of [pirate, empire]) {
    const state = stateShortOf(TRITANIUM, 415);
    const dock = { ...STATIONS[0], corporationID: employer.corporationID };
    const stock = makeStock([{ stationID: dock.stationID, typeID: SPODUMAIN, quantity: 200 }]);
    const runs = await stage.planRuns(state, stock, { stations: [dock], getStockRow,
      resolveEfficiency: () => 1, reprocessing: { getReprocessingProfile: id => Number(id) === SPODUMAIN ? { portionSize: 100 } : null,
        getTypeMaterials: () => [{ materialTypeID: TRITANIUM, quantity: 415 }] } }, NOW_MS);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].oreUnits, 100, "the demand pass still sizes its own run");
  }
});

test("refine-all clears whole ore portions without a demand and leaves sub-portions", async () => {
  const state = stateStore.buildDefaultState();
  const stockMap = makeStock([{ stationID: STATION_ID, typeID: VELDSPAR, quantity: 250 }]);
  const runs = await stage.planRuns(state, stockMap, dependencies({ refineAll: true }), NOW_MS);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].oreUnits, 200);
  assert.equal(runs[0].reason, "refine-all-delivered-ore");
});

test("refine-all includes moon ore and protects exact saved assembly inputs", async () => {
  const state = stateStore.buildDefaultState();
  state.industryJobs.legacy = { status: "reserving", stationID: STATION_ID, corporationID: 1000001,
    inputs: [{ typeID: VELDSPAR, quantity: 100 }], reservedInputTypeIDs: [] };
  const stock = makeStock([{ stationID: STATION_ID, typeID: VELDSPAR, quantity: 250 },
    { stationID: STATION_ID, typeID: 45490, quantity: 250 }]);
  const reprocessing = { getReprocessingProfile: id => [VELDSPAR, 45490].includes(Number(id)) ? { portionSize: 100 } : null,
    getTypeMaterials: id => [{ materialTypeID: Number(id) === 45490 ? 16640 : TRITANIUM, quantity: 100 }] };
  const runs = await stage.planRuns(state, stock, dependencies({ refineAll: true, reprocessing }), NOW_MS);
  assert.equal(runs.find(run => run.oreTypeID === VELDSPAR).oreUnits, 100);
  const moon = runs.find(run => run.oreTypeID === 45490);
  assert.equal(moon.oreUnits, 200);
  assert.equal(moon.outputs[0].typeID, 16640);
  assert.equal(state.industryJobs.legacy.inputs[0].quantity, 100);
});

test("one broken refining run cannot block a healthy run; replay preserves debit and output identities", async () => {
  let state = stateShortOf(TRITANIUM, 415);
  const stockMap = makeStock([{ stationID: STATION_ID, typeID: VELDSPAR, quantity: 200 }]);
  const [good] = await stage.planRuns(state, stockMap, dependencies(), NOW_MS);
  state.reprocessingRuns.bad = { ...structuredClone(good), runID: 'bad', stationID: 999 };
  const receipts = new Set(), warnings = [];
  let ore = 200, minerals = 0;
  const deps = dependencies({ getStation(id) { if (id === 999) throw Error('refinery unavailable'); return getStation(id); },
    reportFailure: (...row) => warnings.push(row),
    adjustStocks: async entries => entries.map(entry => {
      if (!receipts.has(entry.adjustmentID)) {
        receipts.add(entry.adjustmentID);
        if (entry.deltaQuantity < 0) ore += entry.deltaQuantity; else minerals += entry.deltaQuantity;
      }
      return { success: true };
    }),
  });
  await stage.settleRuns(state, stockMap, deps, NOW_MS);
  state = structuredClone(state);
  await stage.settleRuns(state, stockMap, deps, NOW_MS + 1);
  await stage.settleRuns(state, stockMap, deps, NOW_MS + 2);
  assert.equal(state.reprocessingRuns.bad.status, 'pending');
  assert.equal(state.reprocessingRuns[good.runID].status, 'settled');
  assert.equal(ore, 100); assert.equal(minerals, 415); assert.equal(receipts.size, 2);
  assert.ok(warnings.every(row => row[0] === 'oreReprocessing' && row[1].runID === 'bad'));
});
