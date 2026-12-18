"use strict";

// The two big runtimes read their clamps off the declarations, not off literals.
//
// livingClampDeclarations.test.js proves the DECLARATIONS agree with
// config/schema/xeve.js. That is only half of it, and the half that was already
// true when livingConflictMaxActiveEncounters was declared on a descriptor and
// still read inline by both runtimes with its own `4`. A declaration nobody reads
// is not a migration.
//
// So this file asserts the OTHER half, for every clamp the two big runtimes own:
// the reader in the runtime resolves the same number the declaration does, over a
// config object the test hands it. A reader that keeps a literal fails the
// default column; a reader that keeps a hand-written Math.max fails a bound.
//
// The config objects are deliberately partial. That is the seam the literals were
// ever visible through -- the process config materialises every schema default and
// rejects an out-of-range value at load, so an inline default only fires for an
// injected config. Which is also why these numbers must be the schema's: a test
// that passes `{}` and gets a number the server never has is a test describing a
// server nobody runs.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ambient = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
const economy = require(path.join(ambient, "livingEconomyRuntime.js"));
const universe = require(path.join(ambient, "livingUniverseRuntime.js"));
const mobilization = require(path.join(ambient, "livingEconomyMobilization.js"));
const BLOCKS = require(path.join(ambient, "livingModuleClamps.js"));

const MINUTE_MS = 60_000;

// Several economy readers interpolate their clamped base toward a war-economy
// surge. At ramp zero -- peacetime, which is where a fresh process sits -- both
// scale helpers return the base unchanged, so the table below is reading the
// clamp and nothing else. Reset explicitly rather than assuming: mobilization
// level is process-wide, and a file that ran earlier may have moved it.
function atPeace() {
  mobilization._reset();
}

// One row per clamp: the reader's name in the runtime's `_testing.clampReaders`,
// the value with nothing configured, and a probe for each bound the schema
// declares. `null` means the schema declares no such bound.
//
// Every "expected" is the schema's own number, transformed by whatever the reader
// does after the clamp -- seconds to milliseconds, percent to fraction. Where a
// reader transforms, the row says so, because a transformed expectation that
// disagrees with the schema is exactly what this file cannot tell apart from a
// reader still holding a literal.
const UNIVERSE_ROWS = [
  // livingUniversePopulationSize has no row because it has no declaration -- see
  // the note where one would sit in livingModuleClamps.js, and the case at the
  // bottom of this file for the stepped rule it has instead.
  ["schedulerBudgetMs", "livingUniverseSchedulerBudgetMs", 8, [0, 1], [999, 50]],
  ["observedFlightBudgetMs", "livingUniverseObservedFlightBudgetMs", 10, [-1, 0], [999, 50]],
  ["maxDueFlightsPerTick", "livingUniverseMaxDueFlightsPerTick", 64, [0, 1], [99_999, 1_000]],
  ["flightBudgetPerThousandMs", "livingUniverseFlightBudgetPerThousandMs", 15, [-1, 0], [9_999, 200]],
  ["genesisSliceMs", "livingUniverseGenesisSliceMs", 250, [-1, 0], [9_999, 1_000]],
  [
    "replacementSchedulerSharePercent",
    "livingUniverseReplacementSchedulerSharePercent",
    75,
    [0, 1],
    [100, 99],
  ],
  ["pilotSyncBatchSize", "livingUniversePilotSyncBatchSize", 128, [0, 16], [99_999, 1_000]],
  ["materializationBatchLimit", "livingUniverseMaterializationsPerTick", 6, [0, 1], [5_000, 20]],
  [
    "corporationStockReserveDepth",
    "livingUniverseCorporationStockReserveDepth",
    2,
    [-5, 0],
    [9_999, 50],
  ],
  ["fallbackFitTripCount", "livingUniverseFallbackFitTripCount", 2, [-1, 0], [9_999, 100]],
  [
    "offGridTravelTimeMultiplier",
    "livingUniverseOffGridTravelTimeMultiplier",
    1,
    [0, 1],
    [9_999, 100],
  ],
  ["roamingGroupLimit", "livingConflictRoamingGroupLimit", 96, [0, 2], [9_999, 512]],
  [
    "roamingTransitionLimit",
    "livingConflictRoamingMaxTransitionsPerTick",
    16,
    [0, 1],
    [9_999, 128],
  ],
  [
    "roamingPresenceCheckLimit",
    "livingConflictRoamingMaxPresenceChecksPerTick",
    192,
    [0, 8],
    [99_999, 4_096],
  ],
  ["roamingWorkBudgetMs", "livingConflictRoamingWorkBudgetMs", 1.5, [0, 0.25], [99, 10]],
  ["roamingCampLimit", "livingConflictGateCampLimit", 6, [0, 1], [999, 32]],

  // Seconds in the schema, milliseconds out of the reader.
  ["dockedDwellMs", "livingUniverseDockedDwellSeconds", 180_000, [1, 5_000], null],
  ["dutyDwellMs", "livingUniverseDutyDwellSeconds", 300_000, [1, 15_000], null],
  ["transitMs", "livingUniverseVirtualTransitSeconds", 18_000, [0, 1_000], null],
  ["crossingMs", "livingUniverseVirtualSystemDwellSeconds", 25_000, [0, 1_000], null],
  ["replacementMs", "livingUniverseReplacementDelaySeconds", 300_000, [1, 10_000], null],
];

const ECONOMY_ROWS = [
  ["strategicTritanium", "livingEconomyStrategicTritanium", 500_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicPyerite", "livingEconomyStrategicPyerite", 500_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicMexallon", "livingEconomyStrategicMexallon", 200_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicIsogen", "livingEconomyStrategicIsogen", 50_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicNocxium", "livingEconomyStrategicNocxium", 12_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicZydrine", "livingEconomyStrategicZydrine", 5_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicMegacyte", "livingEconomyStrategicMegacyte", 5_000_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["strategicMorphite", "livingEconomyStrategicMorphite", 500_000, [-1, 0], [99_999_999_999, 10_000_000_000]],
  ["workingDays", "livingEconomyWorkingSupplyDays", 3, [0, 1], [999, 30]],
  ["burstShips", "livingEconomyReserveBurstShips", 24, [0, 12], [999, 96]],
  ["policySeconds", "livingEconomyReservePolicySeconds", 60, [0, 60], [9999, 600]],
  ["iceProductMinimum", "livingEconomyIceProductMinimum", 100, [0, 1], [9999999, 1000000]],
  // Seconds in, milliseconds out.
  ["pulseIntervalMs", "livingEconomyPulseSeconds", 15_000, [1, 5_000], null],
  ["workBudgetMs", "livingEconomyWorkBudgetMs", 4, [0, 0.5], [999, 25]],
  [
    "stockBootstrapBatchSize",
    "livingEconomyStockBootstrapBatchSize",
    1_000,
    [0, 100],
    [99_999, 4_000],
  ],
  ["fullStockReconcileMs", "livingEconomyFullStockReconcileSeconds", 14_400_000, [1, 900_000], null],
  ["routePlanningIntervalMs", "livingEconomyRoutePlanningSeconds", 300_000, [1, 30_000], null],
  ["maxActiveJobs", "livingEconomyMaxActiveJobs", 320, [0, 1], [99_999, 1_000]],
  ["maxJobsPerPulse", "livingEconomyMaxJobsPerPulse", 24, [0, 1], [999, 100]],

  // Percent in the schema, fraction out of the reader.
  [
    "replacementFreightShare",
    "livingEconomyReplacementFreightSharePercent",
    0.75,
    [-5, 0],
    [500, 1],
  ],
  ["maxActiveRepositions", "livingEconomyMaxActiveRepositions", 16, [-1, 0], [99_999, 500]],
  ["maxRepositionsPerPulse", "livingEconomyMaxRepositionsPerPulse", 2, [-1, 0], [999, 50]],
  ["maxRepricesPerPulse", "livingEconomyMaxRepricesPerPulse", 8, [-1, 0], [999, 100]],
  ["stockInputProductsPerStation", "livingEconomyStockInputProductsPerStation", 2, [-1, 0], [999, 10]],
  ["stockInputMaxRowsPerPulse", "livingEconomyStockInputMaxRowsPerPulse", 24, [-1, 0], [9_999, 200]],
  [
    "factionShipyardHullsPerPulse",
    "livingEconomyFactionShipyardHullsPerPulse",
    12,
    [0, 1],
    [999, 48],
  ],

  // Minutes in, milliseconds out.
  [
    "smugglerDeliveryAgeMs",
    "livingEconomyFactionSmugglerDeliveryMinutes",
    30 * MINUTE_MS,
    [1, 5 * MINUTE_MS],
    [99_999, 1_440 * MINUTE_MS],
  ],
  [
    "oreReprocessingMaxRunsPerPulse",
    "livingEconomyOreReprocessingMaxRunsPerPulse",
    8,
    [0, 1],
    [999, 64],
  ],
  [
    "miningDemandBlockedForMs",
    "livingEconomyMiningDemandBlockedMinutes",
    10 * MINUTE_MS,
    [-1, 0],
    [99_999, 1_440 * MINUTE_MS],
  ],

  // Percent in, multiplier out.
  ["npcRefineryGlobalMultiplier", "livingEconomyNpcRefineryEfficiencyPercent", 1, [10, 0.3], [999, 2]],
];

function runRows(label, rows, build) {
  for (const [reader, key, shipped, floorProbe, ceilingProbe] of rows) {
    test(`${label}: ${reader} resolves the schema's own numbers`, () => {
      atPeace();
      assert.equal(
        build({}).clampReaders[reader](),
        shipped,
        `${reader} with nothing configured must be the schema's default for ${key}`,
      );
      const [low, floored] = floorProbe;
      assert.equal(
        build({ [key]: low }).clampReaders[reader](),
        floored,
        `${reader} must hold the schema's floor for ${key}`,
      );
      if (ceilingProbe === null) return;
      const [high, capped] = ceilingProbe;
      assert.equal(
        build({ [key]: high }).clampReaders[reader](),
        capped,
        `${reader} must hold the schema's ceiling for ${key}`,
      );
    });
  }
}

runRows(
  "universe",
  UNIVERSE_ROWS,
  (config) => universe.createLivingUniverseRuntime({ config })._testing,
);

runRows(
  "economy",
  ECONOMY_ROWS,
  (config) => economy.createLivingEconomyRuntime({ config })._testing,
);

test("every clamp the two big runtimes declare has a reader under test", () => {
  // The check that keeps this file honest as the declarations grow. A clamp added
  // to one of these three blocks and read inline anyway would otherwise pass every
  // test here by not appearing in one.
  const covered = new Set([...UNIVERSE_ROWS, ...ECONOMY_ROWS].map(([, key]) => key));
  const declared = [
    ...Object.values(BLOCKS.livingUniverse),
    ...Object.values(BLOCKS.livingRoaming),
    ...Object.values(BLOCKS.livingEconomy),
  ].map((spec) => spec.key);

  const missing = declared.filter((key) => !covered.has(key));
  assert.deepEqual(
    missing,
    [
      // livingConflictRuntime's, covered by its own cases in
      // livingClampDeclarations.test.js and read here only through the durations
      // it divides.
      "livingUniverseOffGridActivityTimeMultiplier",
      // L5: read by livingModuleHost's default host (the slice of each tick a
      // pass may use), not by either runtime; covered by "the default host reads
      // livingUniverseTickSliceMs through its clamp" in livingModuleHostSlicedPass.test.js.
      "livingUniverseTickSliceMs",
      // The two whose readers do arithmetic the table cannot express, each with
      // its own case below: the reconcile batch is raised by catalog size, and the
      // archive delay branches on its own shipped zero.
      "livingEconomyStockReconcileBatchSize",
      "livingEconomyArchiveDelaySeconds",
      // Read by getArchiveDelayMs, which has its own test below because the
      // interval only reaches the delay when the delay itself is left at zero.
      "livingEconomyTelemetryIntervalSeconds",
      // livingEconomyTelemetry.js's, not either runtime's.
      "livingEconomyTelemetryRetentionSnapshots",
    ],
    "a declared clamp with no reader under test is a declaration nobody proved anyone reads",
  );
});

test("the archive delay derives from the telemetry interval when it is left at zero", () => {
  // Two clamps in one reader, and the only one where the shipped default of the
  // first (0 seconds) means "use the second instead" rather than "wait 0 seconds".
  // A floor written into the wrong one of the two would be invisible in the table.
  const build = (config) => economy.createLivingEconomyRuntime({ config })._testing.clampReaders;

  // Nothing configured: telemetry ships at 600 s, doubled is 20 minutes, which is
  // above the 15-minute floor the reader keeps for itself.
  assert.equal(build({}).archiveDelayMs(), 20 * MINUTE_MS);

  // A configured delay wins outright.
  assert.equal(build({ livingEconomyArchiveDelaySeconds: 90 }).archiveDelayMs(), 90_000);

  // Telemetry floored at the schema's 60 s doubles to two minutes, so the
  // reader's own 15-minute floor is what comes back.
  assert.equal(
    build({ livingEconomyTelemetryIntervalSeconds: 1 }).archiveDelayMs(),
    15 * MINUTE_MS,
  );
});

test("the stock reconcile batch keeps the schema's floor before the cadence raises it", () => {
  // The one reader whose result is not the clamp alone: it raises the batch when
  // the catalog cannot be walked inside fullStockReconcileSeconds. The clamp is
  // still the floor, so that is what is asserted rather than a catalog-sized
  // number this test would have to recompute.
  atPeace();
  const build = (config) => economy.createLivingEconomyRuntime({ config })._testing.clampReaders;
  assert.ok(build({ livingEconomyStockReconcileBatchSize: 0 }).stockReconcileBatchSize() >= 50);
  assert.ok(build({}).stockReconcileBatchSize() >= 320);
  assert.ok(
    build({ livingEconomyStockReconcileBatchSize: 99_999 }).stockReconcileBatchSize() >= 4_000,
  );
});

test("the population target keeps its stepped rule instead of a declared clamp", () => {
  // The one key the sweep left inline, so this is the case that says why. Rounding
  // to POPULATION_STEP and flooring at POPULATION_MINIMUM is not a fallback/min/max
  // triple, and the floor is 1,000 where the schema's minValue is 1. If this ever
  // starts agreeing with a declaration, the declaration is the thing to add.
  const read = (config) => universe
    .createLivingUniverseRuntime({ config })
    ._testing.clampReaders.populationTarget();

  assert.equal(read({ livingUniversePopulationSize: 1 }), 1_000, "the floor is the runtime's");
  assert.equal(read({ livingUniversePopulationSize: 1_400 }), 1_000, "and it rounds to the step");
  assert.equal(read({ livingUniversePopulationSize: 1_600 }), 2_000);
  // Above 5,000 the sizes are 10,000, 15,000 and 20,000 (owner, 15 Nov 2026), and
  // a value between them goes down to the size below it.
  assert.equal(read({ livingUniversePopulationSize: 5_000 }), 5_000);
  assert.equal(read({ livingUniversePopulationSize: 5_400 }), 5_000);
  assert.equal(read({ livingUniversePopulationSize: 9_999 }), 5_000, "6,000-9,000 are not sizes");
  assert.equal(read({ livingUniversePopulationSize: 10_000 }), 10_000);
  assert.equal(read({ livingUniversePopulationSize: 14_999 }), 10_000);
  assert.equal(read({ livingUniversePopulationSize: 15_000 }), 15_000);
  assert.equal(read({ livingUniversePopulationSize: 20_000 }), 20_000);
  assert.equal(read({ livingUniversePopulationSize: 99_999 }), 20_000, "the ceiling is 20,000");
});

test("two runtimes handed two configs resolve one key to two numbers only because they were told to", () => {
  // The inverse of the bug. Two INSTANCES may differ, because each was handed its
  // own config; what must not differ is two READERS of one key inside one process
  // config, which is what the declaration removes.
  atPeace();
  const small = economy.createLivingEconomyRuntime({ config: { livingEconomyMaxActiveJobs: 5 } });
  const large = economy.createLivingEconomyRuntime({ config: { livingEconomyMaxActiveJobs: 900 } });
  assert.equal(small._testing.clampReaders.maxActiveJobs(), 5);
  assert.equal(large._testing.clampReaders.maxActiveJobs(), 900);
});
