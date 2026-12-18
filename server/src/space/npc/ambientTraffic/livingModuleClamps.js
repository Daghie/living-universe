"use strict";

// Every clamp declaration in the mod, in one file.
//
// A clamp is a config key with a shipped default, a floor and a ceiling. The bug
// this file exists to make impossible is livingConflictMaxActiveEncounters, read
// by two modules with two different literal defaults, so the cap was 2 or 4
// depending on which module asked first. Making the
// two literals agree fixes one key on one day; it leaves two readers agreeing by
// coincidence. One declaration read by every consumer is what removes the class.
//
// TWO THINGS ABOUT THIS FILE ARE LOAD-BEARING.
//
//   1. EVERY number below is the one in server/src/config/schema/xeve.js, which is
//      the authority. server/tests/livingClampDeclarations.test.js asserts exactly
//      that, key by key, so drift fails in the fast lane rather than in a tick.
//      If this file and the schema disagree, the schema is right.
//   2. It ships as core (always-installed platform), NOT with either module,
//      because its consumers span two separately installable modules:
//      livingConflictRuntime.js is livingConflict, livingUniverseRuntime.js and
//      the descriptors are livingUniverse. Same call as livingDeterminism.js and
//      livingModuleHost.js, and for the same reason -- a shared file classified
//      into one module is a MODULE_NOT_FOUND on an install that has only the
//      other. That is also why it is not named for either module and does not
//      live in ./livingModules/, which is descriptors only.
//
// Data only, no requires, so the descriptors and the runtimes can both read it
// without a cycle. Read a spec with livingModuleHost.applyClamp(spec, config).

module.exports = Object.freeze({
  ambientTraffic: Object.freeze({
    // xeve.js: defaultValue 1, minValue 1, maxValue 8. The inline read carried the
    // floor but not the ceiling, so a config asking for 500 convoys got 500 rather
    // than the 8 the schema declares as the maximum.
    convoyCount: Object.freeze({
      key: "ambientTrafficConvoyCount",
      fallback: 1,
      min: 1,
      max: 8,
      integer: true,
    }),

    // xeve.js: defaultValue 60003760 (Jita IV - Moon 4 - Caldari Navy Assembly
    // Plant), minValue 1. The inline read fell back to 0, which is not a station
    // and simply failed the route lookup.
    originStationID: Object.freeze({
      key: "ambientTrafficOriginStationID",
      fallback: 60_003_760,
      min: 1,
      integer: true,
    }),

    // xeve.js: defaultValue 60005203 (Republic Security Services, Tama),
    // minValue 1. Same 0 fallback as the origin.
    destinationStationID: Object.freeze({
      key: "ambientTrafficDestinationStationID",
      fallback: 60_005_203,
      min: 1,
      integer: true,
    }),
  }),

  livingUniverse: Object.freeze({
    // xeve.js: defaultValue 1, minValue 1, maxValue 100. A development accelerator
    // for off-grid durations only. Both runtimes carried a byte-identical copy of
    // the reader for this one.
    //
    // Stays on livingUniverse rather than moving to livingConflict with the four
    // below, because off-grid duration scaling applies to the population's own
    // virtual dwell times as much as to an encounter. livingConflictRuntime reads
    // it from here by name for that reason.
    offGridActivityTimeMultiplier: Object.freeze({
      key: "livingUniverseOffGridActivityTimeMultiplier",
      fallback: 1,
      min: 1,
      max: 100,
    }),

    // xeve.js: defaultValue 1, minValue 1, maxValue 100. The travel-time twin of
    // the multiplier above, and the second key in this runtime that had two
    // readers: the flight scheduler at getFlightTimings() and the status
    // projection both wrote out the same Math.max/Math.min pair, byte for byte.
    offGridTravelTimeMultiplier: Object.freeze({
      key: "livingUniverseOffGridTravelTimeMultiplier",
      fallback: 1,
      min: 1,
      max: 100,
    }),

    // livingUniversePopulationSize IS NOT HERE, AND THAT IS THE DECISION, NOT AN
    // OMISSION. livingUniverseRuntime.clampPopulationTarget rounds the target to
    // POPULATION_STEP (1,000) up to 5,000, snaps it down to 10,000, 15,000 or
    // 20,000 above that, and floors it at POPULATION_MINIMUM (1,000), which
    // is not a fallback/min/max triple and is not the schema's floor of 1 either.
    // Declaring it here would put a second, weaker answer for that key beside the
    // stepped one -- one key resolving to two numbers, which is the defect this
    // file exists to remove. If the two are ever to agree, the schema is the half
    // to change.

    // xeve.js: defaultValue 8, minValue 1, maxValue 50. Milliseconds of tick
    // budget, so fractional values are meaningful and this one is not an integer.
    schedulerBudgetMs: Object.freeze({
      key: "livingUniverseSchedulerBudgetMs",
      fallback: 8,
      min: 1,
      max: 50,
    }),

    // xeve.js: defaultValue 10, minValue 0, maxValue 50. #18: the most one server
    // tick may spend ticking the player-observed flight lane. Work past it is
    // carried to the next pass (nearest a player first), so the lane can no longer
    // grow to 55-81% of a tick; 0 = uncapped (every candidate ticks every pass,
    // in the same order; nothing is carried).
    observedFlightBudgetMs: Object.freeze({
      key: "livingUniverseObservedFlightBudgetMs",
      fallback: 10,
      min: 0,
      max: 50,
    }),

    // xeve.js: defaultValue 10, minValue 0, maxValue 50. L5 (b29 perf): the
    // slice of each 100 ms tick the once-a-second pass may use; the host spreads
    // the pass over consecutive ticks in its usual order. 0 = one-shot pass.
    // Read by livingModuleHost's default host, not by a descriptor.
    tickSliceMs: Object.freeze({
      key: "livingUniverseTickSliceMs",
      fallback: 10,
      min: 0,
      max: 50,
    }),

    // xeve.js: defaultValue 250, minValue 0, maxValue 1000. L15 (b29 perf): the
    // most one pass may spend building (or loading) the population at start-up;
    // the rest waits for the next pass and other modules see no state until it is
    // done. 0 = the whole start-up in one pass, as before.
    genesisSliceMs: Object.freeze({
      key: "livingUniverseGenesisSliceMs",
      fallback: 250,
      min: 0,
      max: 1_000,
    }),

    // xeve.js: defaultValue 15, minValue 0, maxValue 200. L5/O3: due-flight work
    // ms per second per 1,000 flights; schedulerBudgetMs above stays the floor
    // per pass and the cap per call. 0 = the fixed schedulerBudgetMs per pass.
    flightBudgetPerThousandMs: Object.freeze({
      key: "livingUniverseFlightBudgetPerThousandMs",
      fallback: 15,
      min: 0,
      max: 200,
    }),

    // xeve.js: defaultValue 64, minValue 1, maxValue 1000.
    maxDueFlightsPerTick: Object.freeze({
      key: "livingUniverseMaxDueFlightsPerTick",
      fallback: 64,
      min: 1,
      max: 1_000,
      integer: true,
    }),

    // xeve.js: defaultValue 75, minValue 1, maxValue 99.
    replacementSchedulerSharePercent: Object.freeze({
      key: "livingUniverseReplacementSchedulerSharePercent",
      fallback: 75,
      min: 1,
      max: 99,
      integer: true,
    }),

    // xeve.js: defaultValue 128, minValue 16, maxValue 1000.
    pilotSyncBatchSize: Object.freeze({
      key: "livingUniversePilotSyncBatchSize",
      fallback: 128,
      min: 16,
      max: 1_000,
      integer: true,
    }),

    // xeve.js: defaultValue 6, minValue 1, maxValue 20. The inline read carried
    // the floor and no ceiling, so an injected 5_000 materialised 5_000 hulls in
    // one tick against a schema that caps the batch at 20. 6 is an upper bound: the
    // 8 ms per-tick spawn time budget (livingPresence) is what paces ordinary traffic.
    materializationsPerTick: Object.freeze({
      key: "livingUniverseMaterializationsPerTick",
      fallback: 6,
      min: 1,
      max: 20,
      integer: true,
    }),

    // xeve.js: defaultValue 2, minValue 0, maxValue 50. Floor without ceiling
    // again.
    corporationStockReserveDepth: Object.freeze({
      key: "livingUniverseCorporationStockReserveDepth",
      fallback: 2,
      min: 0,
      max: 50,
      integer: true,
    }),

    // xeve.js: defaultValue 2, minValue 0, maxValue 100. The inline literal was
    // 0, and 0 is the value that DISABLES the fallback fit entirely -- the same
    // defect as the encounter cap, except this default did not merely differ from
    // the schema's, it turned the feature off.
    fallbackFitTripCount: Object.freeze({
      key: "livingUniverseFallbackFitTripCount",
      fallback: 2,
      min: 0,
      max: 100,
      integer: true,
    }),

    // The five durations below are seconds; every reader scales to milliseconds
    // at the call site. They went through one shared getDurationMs(key, default,
    // floor) helper, which is a clamp reader with the declaration passed in as
    // arguments -- one function, but five undeclared literal triples.
    //
    // xeve.js: defaultValue 180, minValue 5.
    dockedDwellSeconds: Object.freeze({
      key: "livingUniverseDockedDwellSeconds",
      fallback: 180,
      min: 5,
    }),

    // xeve.js: defaultValue 300, minValue 15.
    dutyDwellSeconds: Object.freeze({
      key: "livingUniverseDutyDwellSeconds",
      fallback: 300,
      min: 15,
    }),

    // xeve.js: defaultValue 18, minValue 1.
    virtualTransitSeconds: Object.freeze({
      key: "livingUniverseVirtualTransitSeconds",
      fallback: 18,
      min: 1,
    }),

    // xeve.js: defaultValue 25, minValue 1.
    virtualSystemDwellSeconds: Object.freeze({
      key: "livingUniverseVirtualSystemDwellSeconds",
      fallback: 25,
      min: 1,
    }),

    // xeve.js: defaultValue 300, minValue 10.
    replacementDelaySeconds: Object.freeze({
      key: "livingUniverseReplacementDelaySeconds",
      fallback: 300,
      min: 10,
    }),
  }),

  // Moved off the livingUniverse block when livingConflict became a module of its
  // own. They were only ever there because there was one descriptor for the whole
  // mod, and a clamp declared on the module that does not own the behaviour is the
  // same misdirection this file exists to end -- a reader looking for the
  // encounter cap was looking under the wrong module.
  livingConflict: Object.freeze({
    // xeve.js: defaultValue 4, minValue 1, maxValue 10. The key the host was built
    // for. Read by livingConflictRuntime and livingUniverseRuntime, which is why
    // it had two literals to disagree about.
    maxActiveEncounters: Object.freeze({
      key: "livingConflictMaxActiveEncounters",
      fallback: 4,
      min: 1,
      max: 10,
      integer: true,
    }),

    // xeve.js: defaultValue 90, minValue 10. Seconds; the runtime scales to ms.
    initialDelaySeconds: Object.freeze({
      key: "livingConflictInitialDelaySeconds",
      fallback: 90,
      min: 10,
    }),

    // xeve.js: defaultValue 1200, minValue 60. The inline literal was 2_700 --
    // the same defect as the encounter cap, a hand-written default disagreeing
    // with the schema that owns the key.
    encounterIntervalSeconds: Object.freeze({
      key: "livingConflictEncounterIntervalSeconds",
      fallback: 1_200,
      min: 60,
    }),

    // xeve.js: defaultValue 600, minValue 60.
    encounterDurationSeconds: Object.freeze({
      key: "livingConflictEncounterDurationSeconds",
      fallback: 600,
      min: 60,
    }),
  }),

  // The roaming kernel's gate is livingConflictRoamingEnabled, and its five work
  // limits are the ones the first pass through this file left inline in
  // livingUniverseRuntime as getRoamingWorkBudgetMs and friends. They are declared
  // here rather than on livingConflict because the budget, the group limit and the
  // camp limit bound the roaming kernel's own pass -- the conflict engine's cap is
  // maxActiveEncounters above, and putting them in one block would be the same
  // misdirection the livingConflict split undid.
  livingRoaming: Object.freeze({
    // xeve.js: defaultValue 96, minValue 2, maxValue 512.
    groupLimit: Object.freeze({
      key: "livingConflictRoamingGroupLimit",
      fallback: 96,
      min: 2,
      max: 512,
      integer: true,
    }),

    // xeve.js: defaultValue 16, minValue 1, maxValue 128.
    transitionLimit: Object.freeze({
      key: "livingConflictRoamingMaxTransitionsPerTick",
      fallback: 16,
      min: 1,
      max: 128,
      integer: true,
    }),

    // xeve.js: defaultValue 192, minValue 8, maxValue 4096.
    presenceCheckLimit: Object.freeze({
      key: "livingConflictRoamingMaxPresenceChecksPerTick",
      fallback: 192,
      min: 8,
      max: 4_096,
      integer: true,
    }),

    // xeve.js: defaultValue 1.5, minValue 0.25, maxValue 10. Milliseconds of tick
    // budget; fractional on purpose, so no integer flag.
    workBudgetMs: Object.freeze({
      key: "livingConflictRoamingWorkBudgetMs",
      fallback: 1.5,
      min: 0.25,
      max: 10,
    }),

    // xeve.js: defaultValue 6, minValue 1, maxValue 32.
    gateCampLimit: Object.freeze({
      key: "livingConflictGateCampLimit",
      fallback: 6,
      min: 1,
      max: 32,
      integer: true,
    }),
  }),

  // The living economy's pulse budget and its per-pulse work limits. Nineteen
  // keys, all of which were inline in livingEconomyRuntime, and two of which had
  // drifted from the schema outright -- see maxActiveJobs and maxJobsPerPulse.
  //
  // A note on what these numbers are NOT. Several readers below feed a
  // mobilization ramp that scales the clamped value up or down for a war economy
  // (`mobilization.scaleUp(base, ...)`). That surge ceiling is the ramp's, not the
  // schema's, and it deliberately exceeds the maximum declared here: the clamp
  // bounds what an OPERATOR may configure, the ramp bounds what the simulation may
  // do with it. Do not fold one into the other.
  livingEconomy: Object.freeze({
    // xeve.js: defaultValue 15, minValue 5. Seconds; the runtime scales to ms.
    pulseSeconds: Object.freeze({
      key: "livingEconomyPulseSeconds",
      fallback: 15,
      min: 5,
    }),

    // xeve.js: defaultValue 4, minValue 0.5, maxValue 25.
    workBudgetMs: Object.freeze({
      key: "livingEconomyWorkBudgetMs",
      fallback: 4,
      min: 0.5,
      max: 25,
    }),

    // xeve.js: defaultValue 1000, minValue 100, maxValue 4000.
    stockBootstrapBatchSize: Object.freeze({
      key: "livingEconomyStockBootstrapBatchSize",
      fallback: 1_000,
      min: 100,
      max: 4_000,
      integer: true,
    }),

    // xeve.js: defaultValue 320, minValue 50, maxValue 4000. The reader raises the
    // clamped value further when the catalog is too large to reconcile inside
    // fullStockReconcileSeconds; that cadence arithmetic stays at the call site.
    stockReconcileBatchSize: Object.freeze({
      key: "livingEconomyStockReconcileBatchSize",
      fallback: 320,
      min: 50,
      max: 4_000,
      integer: true,
    }),

    // xeve.js: defaultValue 14400, minValue 900. Seconds. Read in two places --
    // getStockReconcileBatchSize() and the status projection -- each with its own
    // copy of the literal pair, which is the two-readers shape exactly.
    fullStockReconcileSeconds: Object.freeze({
      key: "livingEconomyFullStockReconcileSeconds",
      fallback: 14_400,
      min: 900,
    }),

    // xeve.js: defaultValue 300, minValue 30. Seconds.
    routePlanningSeconds: Object.freeze({
      key: "livingEconomyRoutePlanningSeconds",
      fallback: 300,
      min: 30,
    }),

    // xeve.js: defaultValue 320, minValue 1, maxValue 1000. The inline literal was
    // 72 against a schema default of 320, and no ceiling at all.
    maxActiveJobs: Object.freeze({
      key: "livingEconomyMaxActiveJobs",
      fallback: 320,
      min: 1,
      max: 1_000,
      integer: true,
    }),

    // xeve.js: defaultValue 24, minValue 1, maxValue 100. The inline literal was 8
    // against a schema default of 24.
    maxJobsPerPulse: Object.freeze({
      key: "livingEconomyMaxJobsPerPulse",
      fallback: 24,
      min: 1,
      max: 100,
      integer: true,
    }),

    // xeve.js: defaultValue 75, minValue 0, maxValue 100. Declared in the schema's
    // units -- percent -- and divided by 100 at the one call site that wants a
    // fraction. The inline read clamped the fraction to 0..1 instead, which is the
    // same interval said in units the schema does not use.
    replacementFreightSharePercent: Object.freeze({
      key: "livingEconomyReplacementFreightSharePercent",
      fallback: 75,
      min: 0,
      max: 100,
    }),

    // xeve.js: defaultValue 2, minValue 0, maxValue 10.
    stockInputProductsPerStation: Object.freeze({
      key: "livingEconomyStockInputProductsPerStation",
      fallback: 2,
      min: 0,
      max: 10,
      integer: true,
    }),

    // xeve.js: defaultValue 24, minValue 0, maxValue 200.
    stockInputMaxRowsPerPulse: Object.freeze({
      key: "livingEconomyStockInputMaxRowsPerPulse",
      fallback: 24,
      min: 0,
      max: 200,
      integer: true,
    }),

    // xeve.js: defaultValue 16, minValue 0, maxValue 500.
    maxActiveRepositions: Object.freeze({
      key: "livingEconomyMaxActiveRepositions",
      fallback: 16,
      min: 0,
      max: 500,
      integer: true,
    }),

    // xeve.js: defaultValue 2, minValue 0, maxValue 50.
    maxRepositionsPerPulse: Object.freeze({
      key: "livingEconomyMaxRepositionsPerPulse",
      fallback: 2,
      min: 0,
      max: 50,
      integer: true,
    }),

    // xeve.js: defaultValue 8, minValue 0, maxValue 100.
    maxRepricesPerPulse: Object.freeze({
      key: "livingEconomyMaxRepricesPerPulse",
      fallback: 8,
      min: 0,
      max: 100,
      integer: true,
    }),

    // xeve.js: defaultValue 12, minValue 1, maxValue 48.
    factionShipyardHullsPerPulse: Object.freeze({
      key: "livingEconomyFactionShipyardHullsPerPulse",
      fallback: 12,
      min: 1,
      max: 48,
      integer: true,
    }),

    // xeve.js: defaultValue 30, minValue 5, maxValue 1440. Minutes.
    factionSmugglerDeliveryMinutes: Object.freeze({
      key: "livingEconomyFactionSmugglerDeliveryMinutes",
      fallback: 30,
      min: 5,
      max: 1_440,
      integer: true,
    }),

    // xeve.js: defaultValue 8, minValue 1, maxValue 64.
    oreReprocessingMaxRunsPerPulse: Object.freeze({
      key: "livingEconomyOreReprocessingMaxRunsPerPulse",
      fallback: 8,
      min: 1,
      max: 64,
      integer: true,
    }),

    // xeve.js: defaultValue 10, minValue 0, maxValue 1440. Minutes. The inline
    // read took its default from miningDemand.DEFAULT_BLOCKED_MINUTES rather than
    // a literal -- better than a literal, but still a second authority for a
    // number the schema owns.
    ...require("../../../_secondary/mineralReserveConfig").clamps,
    miningDemandBlockedMinutes: Object.freeze({
      key: "livingEconomyMiningDemandBlockedMinutes",
      fallback: 10,
      min: 0,
      max: 1_440,
    }),

    // xeve.js: defaultValue 100, minValue 30, maxValue 200. Percent, divided by
    // 100 at the call site for the same reason as the freight share above.
    npcRefineryEfficiencyPercent: Object.freeze({
      key: "livingEconomyNpcRefineryEfficiencyPercent",
      fallback: 100,
      min: 30,
      max: 200,
      integer: true,
    }),

    // xeve.js: defaultValue 0, minValue 0. Seconds, and 0 means "derive the delay
    // from the telemetry interval instead" -- which is why this one has a floor of
    // zero and a branch at the call site rather than a ceiling here.
    archiveDelaySeconds: Object.freeze({
      key: "livingEconomyArchiveDelaySeconds",
      fallback: 0,
      min: 0,
    }),

    // xeve.js: defaultValue 600, minValue 60. Seconds, and the THIRD file to read
    // this key: livingEconomyRuntime derives its archive delay from it and
    // livingEconomyTelemetry paces its snapshots by it, each with its own copy of
    // the floor and a `DEFAULT_INTERVAL_SECONDS` constant of its own.
    telemetryIntervalSeconds: Object.freeze({
      key: "livingEconomyTelemetryIntervalSeconds",
      fallback: 600,
      min: 60,
    }),

    // xeve.js: defaultValue 24, minValue 6, maxValue 10080. Read only by
    // livingEconomyTelemetry, and declared here because it sits beside a key that
    // is not. 24, not the old 1008: at ~33 KB a snapshot the seven-day window was
    // a ~33 MB row rewritten whole every 600 s; 24 is 4 hours at ~0.8 MB.
    telemetryRetentionSnapshots: Object.freeze({
      key: "livingEconomyTelemetryRetentionSnapshots",
      fallback: 24,
      min: 6,
      max: 10_080,
      integer: true,
    }),
  }),

  pirateMining: Object.freeze({
    // xeve.js: defaultValue 10, minValue 0, maxValue 1000. L14 / #274: launch-attempt time per
    // slice of one pirate mining pass; the rest of the pass resumes about a second later
    // (livingModules/pirateMiningSlices.js). 0 = one unbounded pass, as before. 10, not the old
    // #274 40: L5 slices the pass at 10 ms per tick (livingUniverseTickSliceMs) and one slice is one
    // indivisible item there.
    sliceMs: Object.freeze({
      key: "livingUniversePirateMiningSliceMs",
      fallback: 10,
      min: 0,
      max: 1_000,
      integer: true,
    }),
  }),
});
