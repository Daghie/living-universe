"use strict";

// Living Economy state used to live in one npcRuntimeState row. On a played
// world that row reaches 14 MB, and every economy event rewrote all of it.
// This script proves the split storage: that an existing blob migrates without
// being destroyed, that a single changed job writes a single small row, and
// that the result survives a process restart.

const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { performance } = require("perf_hooks");
const { spawnSync } = require("child_process");

const RELOAD_MODE = process.argv[2] === "--reload";
const suppliedRoot = RELOAD_MODE ? path.resolve(process.argv[3] || "") : null;
const temporaryRoot = suppliedRoot ||
  fs.mkdtempSync(path.join(os.tmpdir(), "evejs-living-economy-v2-"));
const dataDirectory = path.join(temporaryRoot, "data");

fs.mkdirSync(dataDirectory, { recursive: true });
process.env.EVEJS_GAMESTORE_DATA_DIR = dataDirectory;
process.env.EVEJS_PERSISTENCE_WORKER = "0";
// livingEconomyState reaches config and telemetry, which pull in the space
// world. Claim the world role before any transitive gameStore import, the way
// server/index.js does, or every write is refused as a reader.
process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
process.env.EVEJS_SPACE_RUNTIME_AUTOSTART = "0";

const database = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const archive = require("../src/space/npc/ambientTraffic/livingEconomyArchive");

const CLEANUP_HOOKS_SYMBOL = Symbol.for("evejs.testStore.cleanupHooksInstalled");
const CLEANUP_IN_PROGRESS_SYMBOL = Symbol.for("evejs.testStore.cleanupInProgress");

const JOB_COUNT = 4_000;
const DEPOSIT_COUNT = 3_000;
const INDUSTRY_JOB_COUNT = 900;
const PILOT_COUNT = 1_400;
const BLUEPRINT_COUNT = 1_100;
const ORDER_COUNT = 250;

function buildStationTradeFixture() {
  return {
    tradeID: "LST-VERIFY-1", kind: "buy", status: "settled",
    corporationID: 1_000_035, stationID: 60_003_760,
    typeID: 34, quantity: 100, price: 4, settledAtMs: 1_700_000_001_000,
  };
}

// Shaped after the real prod row: jobs carry an inlined routeSpec, which is what
// makes each one ~2 KB and the whole collection 8 MB.
function buildFixture() {
  const state = stateStore.buildDefaultState();
  state.createdAtMs = 1_700_000_000_000;
  state.updatedAtMs = 1_700_000_001_000;
  state.nextJobNumber = JOB_COUNT + 1;
  state.nextIndustryJobNumber = INDUSTRY_JOB_COUNT + 1;
  state.nextIndustryPilotNumber = PILOT_COUNT + 1;
  state.nextIndustryBlueprintNumber = BLUEPRINT_COUNT + 1;
  state.nextEventNumber = 1;
  // Station trading became its own split collection in 72a092a4. Include a real
  // receipt so migration and restart prove preservation of it as well as freight.
  state.stationTrades = {
    "LST-VERIFY-1": buildStationTradeFixture(),
  };

  for (let index = 0; index < JOB_COUNT; index += 1) {
    const jobID = `LEF-${String(index).padStart(6, "0")}-a1b2c3d4`;
    state.jobs[jobID] = {
      jobID,
      kind: "station_freight",
      status: index % 20 === 0 ? "in_transit" : "delivered",
      routeID: `living_dynamic_${60_003_760 + (index % 40)}_${60_000_682 + (index % 30)}`,
      assignedFlightID: `living_flight_${String(index % 2_500).padStart(4, "0")}`,
      sourceStationID: 60_003_760 + (index % 40),
      destinationStationID: 60_000_682 + (index % 30),
      typeID: 30_497,
      quantity: 2_500,
      completedAtMs: state.updatedAtMs - (index * 1_000),
      routeSpec: {
        routeID: `living_dynamic_${60_003_760 + (index % 40)}_${60_000_682 + (index % 30)}`,
        systemIDs: [30_000_142 + (index % 20), 30_000_145 + (index % 20)],
        endpointStationIDs: [60_003_760 + (index % 40), 60_000_682 + (index % 30)],
        riskBand: "highsec",
        routeClass: "feeder",
        allowedLogisticsClasses: ["feeder", "regional", "bulk", "trunk", "secure"],
        dynamic: true,
      },
      padding: "j".repeat(1_200),
    };
  }
  for (let index = 0; index < DEPOSIT_COUNT; index += 1) {
    const depositID = `LEM-living_flight_${index % 2_500}:mining:1787331614054:${
      String(index).padStart(6, "0")}`;
    state.miningDeposits[depositID] = {
      depositID,
      status: index % 500 === 0 ? "pending" : "delivered",
      deliveredAtMs: state.updatedAtMs - (index * 500),
      stationID: 60_003_760 + (index % 40),
      oreManifest: [{ typeID: 1_230, quantity: 5_000 }],
      padding: "d".repeat(800),
    };
  }
  for (let index = 0; index < INDUSTRY_JOB_COUNT; index += 1) {
    const jobID = `LEI-${String(index).padStart(8, "0")}`;
    state.industryJobs[jobID] = {
      jobID,
      status: index % 3 === 0 ? "running" : "completed",
      completedAtMs: state.updatedAtMs - (index * 2_000),
      padding: "i".repeat(700),
    };
  }
  for (let index = 0; index < PILOT_COUNT; index += 1) {
    const pilotID = String(2_126_000_001 + index);
    state.industryPilots[pilotID] = {
      pilotID,
      characterID: pilotID,
      stationID: 60_003_760 + (index % 40),
      padding: "p".repeat(380),
    };
  }
  for (let index = 0; index < BLUEPRINT_COUNT; index += 1) {
    const blueprintAssetID = `LEB-${String(index).padStart(9, "0")}`;
    state.industryBlueprints[blueprintAssetID] = {
      blueprintAssetID,
      typeID: 1_000 + index,
      runs: 10,
      padding: "b".repeat(350),
    };
  }
  for (let index = 0; index < ORDER_COUNT; index += 1) {
    const orderID = `LEP-${String(index).padStart(8, "0")}`;
    state.procurement.orders[orderID] = {
      orderID,
      status: "open",
      stationID: 60_003_760 + (index % 40),
      typeID: 1_230,
      quantity: 100,
      padding: "o".repeat(250),
    };
  }
  state.procurement.corporations = { 1_000_035: { corporationID: 1_000_035, budget: 5_000_000 } };
  state.productionClocks = { "60001783:210": 1_787_333_076_044 };
  state.factionShipyardSeedCounters = { "60005203:17715": 2 };
  state.replacementDemands["LER-00000001"] = {
    demandID: "LER-00000001",
    status: "pending",
    padding: "r".repeat(4_000),
  };
  state.campaignDemands["LEC-00000001"] = {
    demandID: "LEC-00000001",
    status: "pending",
    padding: "c".repeat(1_500),
  };
  state.salvageSites["LES-LUC-00000002"] = {
    siteID: "LES-LUC-00000002",
    status: "open",
    padding: "s".repeat(700),
  };
  state.salvageJobs["LEZ-00000001"] = {
    jobID: "LEZ-00000001",
    status: "running",
    padding: "z".repeat(700),
  };
  return state;
}

function closeStore() {
  process[CLEANUP_HOOKS_SYMBOL] = true;
  process[CLEANUP_IN_PROGRESS_SYMBOL] = true;
  try {
    database.flushAllSync();
  } catch (_error) {
    // Assertions report the meaningful failure; cleanup remains best effort.
  }
  // The owner lease outlives the connection, and this script hands the same
  // store to a child process. Release it or the child waits out the lease and
  // the spawnSync timeout kills it with no output at all.
  try {
    const ownerFence = database._persistenceOwnerFenceForTests();
    if (ownerFence) sqliteStore.releasePersistenceOwner(ownerFence);
  } catch (_error) {
    // Best effort: an unreleased lease only costs the child a wait.
  }
  database._closeSqliteForTests();
}

function runReloadVerification() {
  const state = stateStore.readState();
  assert.equal(Object.keys(state.jobs).length, JOB_COUNT - 1);
  assert.equal(Object.keys(state.miningDeposits).length, DEPOSIT_COUNT);
  assert.equal(Object.keys(state.industryJobs).length, INDUSTRY_JOB_COUNT);
  assert.equal(Object.keys(state.industryPilots).length, PILOT_COUNT);
  assert.equal(Object.keys(state.industryBlueprints).length, BLUEPRINT_COUNT);
  assert.equal(Object.keys(state.procurement.orders).length, ORDER_COUNT);
  assert.equal(state.jobs["LEF-000001-a1b2c3d4"].status, "lost");
  assert.equal(state.jobs["LEF-000000-a1b2c3d4"], undefined);
  assert.equal(state.productionClocks["60001783:210"], 1_787_333_076_044);
  assert.equal(state.procurement.corporations[1_000_035].budget, 5_000_000);
  assert.equal(state.nextJobNumber, JOB_COUNT + 2);
  assert.deepEqual(state.stationTrades, { "LST-VERIFY-1": buildStationTradeFixture() });
  const inspection = stateStore._testing.inspectSnapshot();
  assert.equal(inspection.valid, true, inspection.reason);
  closeStore();
  process.stdout.write(JSON.stringify({
    ok: true,
    generation: inspection.manifest.generation,
  }));
}

function runMainVerification() {
  const fixture = buildFixture();
  const operations = [];
  const originalEnqueue = sqliteStore.enqueuePersistenceOperation;
  sqliteStore.enqueuePersistenceOperation = (...args) => {
    const [table, upserts, deletes] = args;
    operations.push({
      table,
      upserts: upserts.map(([key, json]) => [key, json]),
      deletes: [...deletes],
    });
    return originalEnqueue(...args);
  };

  // ---- 1. an existing world, stored the old way -------------------------
  assert.equal(
    database.write("npcRuntimeState", "/livingEconomy", fixture).success,
    true,
  );
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  const legacyBefore = sqliteStore.loadRows("npcRuntimeState")
    .find((row) => row.key === "livingEconomy").json;
  const legacyBytes = Buffer.byteLength(legacyBefore, "utf8");

  const beforeMigration = stateStore.readState();
  assert.equal(Object.keys(beforeMigration.jobs).length, JOB_COUNT);
  assert.equal(
    stateStore._testing.inspectSnapshot({ includeState: false }).valid,
    false,
    "no split snapshot should exist yet",
  );

  // ---- 2. the migration ------------------------------------------------
  const migrationStartedAt = performance.now();
  const migration = stateStore.writeState(fixture);
  const migrationStageMs = performance.now() - migrationStartedAt;
  assert.equal(migration.success, true, migration.errorMsg);
  assert.equal(migration.migration, true);
  assert.equal(migration.fullRewrite, true);
  assert.equal(stateStore.flushDurably().success, true);

  const migrated = stateStore._testing.inspectSnapshot();
  assert.equal(migrated.valid, true, migrated.reason);
  // The assembled snapshot must equal what the state module would have made of
  // the legacy blob - same normalization on both sides, so a field silently
  // dropped by the split shows up here.
  assert.deepEqual(migrated.state, stateStore._testing.normalizeState(fixture));

  // The legacy blob is preserved untouched: it is the downgrade escape hatch.
  assert.equal(
    sqliteStore.loadRows("npcRuntimeState").find((row) => row.key === "livingEconomy").json,
    legacyBefore,
    "the migration must not rewrite or destroy the legacy row",
  );

  // ---- 3. one job changes ----------------------------------------------
  const nextState = stateStore._testing.normalizeState(fixture);
  nextState.updatedAtMs += 1_000;
  nextState.jobs["LEF-000001-a1b2c3d4"].status = "lost";
  nextState.nextJobNumber += 1;
  const partialBefore = database._flushStatsForTests.partial;
  const fullBefore = database._flushStatsForTests.full;
  const deltaStartedAt = performance.now();
  const delta = stateStore.writeState(nextState, {
    dirtyJobsIDs: ["LEF-000001-a1b2c3d4"],
  });
  const deltaStageMs = performance.now() - deltaStartedAt;
  assert.equal(delta.success, true, delta.errorMsg);
  assert.equal(delta.fullRewrite, false, "a dirty-ID write must not full-rewrite");
  assert.equal(delta.migration, false);
  assert.equal(delta.stats.collections.jobs.upserts, 1);
  assert.equal(delta.stats.collections.miningDeposits.upserts, 0);
  assert.equal(delta.stats.collections.stationTrades.upserts, 0);
  assert.equal(delta.stats.telemetryWrites, 0, "telemetry must not ride along");
  assert.equal(delta.stats.clocksWrites, 0, "production clocks must not ride along");
  assert.equal(stateStore.flushDurably().success, true);

  const deltaOperation = operations.at(-1);
  const deltaKeys = deltaOperation.upserts.map(([key]) => key);
  assert.ok(deltaKeys.includes("livingEconomyJobsV2LEF-000001-a1b2c3d4"));
  // b29 L11: the clock and ID counters are the hot meta row now; the meta row itself does not move.
  assert.ok(deltaKeys.includes("livingEconomyMetaHotV1"));
  assert.ok(!deltaKeys.includes("livingEconomyMetaV2"), "a counter-only change must not rewrite the meta row");
  assert.ok(!deltaKeys.includes("livingEconomy"), "the legacy row must not be rewritten");
  assert.ok(
    !deltaKeys.some((key) => key.startsWith("livingEconomyDepositsV2")),
    "an unrelated collection must not be rewritten",
  );

  const deltaPayloadBytes = Buffer.byteLength(
    JSON.stringify({ upserts: deltaOperation.upserts, deletes: deltaOperation.deletes }),
    "utf8",
  );
  const legacyPayloadBytes = Buffer.byteLength(
    JSON.stringify({ upserts: [["livingEconomy", legacyBefore]], deletes: [] }),
    "utf8",
  );
  assert.ok(
    deltaPayloadBytes < legacyPayloadBytes * 0.01,
    `delta payload ${deltaPayloadBytes} was not at least 99% smaller than ` +
    `${legacyPayloadBytes}`,
  );
  assert.ok(database._flushStatsForTests.partial > partialBefore);
  assert.equal(database._flushStatsForTests.full, fullBefore);

  // The meta row is written on every delta, so anything large that leaks into
  // it silently reintroduces the whole problem. Guard the shape, not the clock.
  const metaRow = stateStore._testing.buildMeta(fixture);
  for (const absent of [
    "stationTrades", "jobs", "miningDeposits", "industryJobs", "industryPilots", "industryBlueprints",
    "replacementDemands", "campaignDemands", "salvageSites", "salvageJobs",
    "events", "telemetry", "productionClocks", "factionShipyardSeedCounters",
    // Row layout 2: the big maps are rows of their own.
    "reprocessingRuns", "miningDemands", "industryT1AccessGrants", "refineEarmarks", "miningDemandWatch",
    "stockInputWatch", "industryCareerCoverage", "procurement",
  ]) {
    assert.equal(metaRow[absent], undefined, `${absent} must not be in the meta row`);
  }
  const procurementRow = stateStore._testing.inspectSnapshot({ includeState: false }).components.procurement;
  assert.equal(procurementRow.procurement.orders, undefined);
  assert.ok(procurementRow.procurement.corporations, "procurement corporations are in the procurement row");
  const metaBytes = Buffer.byteLength(JSON.stringify(metaRow), "utf8");
  assert.ok(
    metaBytes < 100_000,
    `the meta row is ${metaBytes} bytes; something large leaked back into it`,
  );

  // ---- 3b. the same delta the way the runtime actually calls it --------
  // persistState passes borrowReference so the 12 MB state object is not
  // cloned. Without it, normalizeState's deep clone dominates and the measured
  // stage time says nothing about the write.
  nextState.updatedAtMs += 1_000;
  nextState.jobs["LEF-000003-a1b2c3d4"].status = "lost";
  const borrowedStartedAt = performance.now();
  const borrowed = stateStore.writeState(nextState, {
    borrowReference: true,
    trustedNormalizedState: true,
    dirtyJobsIDs: ["LEF-000003-a1b2c3d4"],
  });
  const borrowedStageMs = performance.now() - borrowedStartedAt;
  assert.equal(borrowed.success, true, borrowed.errorMsg);
  assert.equal(borrowed.fullRewrite, false);
  assert.equal(borrowed.stats.collections.jobs.upserts, 1);
  assert.equal(stateStore.flushDurably().success, true);

  // ---- 4. money path: a procurement order settles ----------------------
  nextState.updatedAtMs += 1_000;
  nextState.procurement.orders["LEP-00000000"].status = "settled";
  const settle = stateStore.writeState(nextState, {
    dirtyProcurementOrdersIDs: ["LEP-00000000"],
  });
  assert.equal(settle.success, true, settle.errorMsg);
  assert.equal(settle.stats.collections.procurementOrders.upserts, 1);
  assert.equal(settle.stats.collections.jobs.upserts, 0);
  assert.equal(stateStore.flushDurably().success, true);
  const settleKeys = operations.at(-1).upserts.map(([key]) => key);
  assert.ok(settleKeys.includes("livingEconomyProcurementOrdersV2LEP-00000000"));

  // ---- 5. a job is pruned ---------------------------------------------
  delete nextState.jobs["LEF-000000-a1b2c3d4"];
  nextState.updatedAtMs += 1_000;
  const removal = stateStore.writeState(nextState, {
    removedJobsIDs: ["LEF-000000-a1b2c3d4"],
  });
  assert.equal(removal.success, true, removal.errorMsg);
  assert.equal(removal.stats.collections.jobs.removals, 1);
  assert.equal(stateStore.flushDurably().success, true);

  // ---- 6. a record filed under the wrong ID is refused ----------------
  const corrupt = stateStore._testing.normalizeState(nextState);
  corrupt.jobs["LEF-000002-a1b2c3d4"].jobID = "LEF-999999-deadbeef";
  const refused = stateStore.writeState(corrupt, {
    dirtyJobsIDs: ["LEF-000002-a1b2c3d4"],
  });
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "LIVING_ECONOMY_STORAGE_RECORD_ID_MISMATCH");
  // A refused write may have staged part of a batch, so the next write restates
  // everything before deltas resume (b92b7fcf).
  nextState.updatedAtMs += 1_000;
  const recovery = stateStore.writeState(nextState, { dirtyJobsIDs: [] });
  assert.equal(recovery.success, true, recovery.errorMsg);
  assert.equal(recovery.fullRewrite, true, "the write after a refusal must be a full rewrite");
  assert.equal(stateStore.flushDurably().success, true);

  // ---- 6b. a finished job is archived --------------------------------
  // The split fixed write cost, not row size. A delivered job keeps carrying
  // the route spec, flight assignment and priority weighting it needed while
  // it was moving; archiving strips those once telemetry has rolled the job
  // into a snapshot. What must survive is the ledger - retention prunes on
  // completedAtMs, and the trader report sums the money fields.
  const archiveSpecs = archive.buildArchiveSpecs({ isUnresolvedEstateJob: () => false });
  const jobsArchiveSpec = archiveSpecs.find((spec) => spec.collection === "jobs");
  // index 3001: delivered, and completedAtMs is 3,001 seconds behind the
  // fixture clock, so it is comfortably past any sane archive delay.
  const archiveJobID = "LEF-003001-a1b2c3d4";
  const jobRowBytes = (jobID) => {
    const row = sqliteStore.loadRows("npcRuntimeState").find((candidate) => (
      candidate.key.startsWith("livingEconomyJobsV2") && candidate.key.endsWith(jobID)
    ));
    assert.ok(row, `no split row for ${jobID}`);
    return Buffer.byteLength(String(row.json), "utf8");
  };
  const isActiveFixtureJob = (job) => ["reserving", "in_transit", "delivery_pending"]
    .includes(String(job && job.status || ""));

  const archiveTarget = nextState.jobs[archiveJobID];
  assert.equal(archiveTarget.status, "delivered", "fixture job 3001 must be finished");
  const archiveBeforeBytes = jobRowBytes(archiveJobID);
  const archiveNowMs = nextState.updatedAtMs;
  const archiveDelayMs = 20 * 60 * 1_000;
  // Telemetry has reported everything up to ten minutes ago.
  const capturedThroughMs = archiveNowMs - (10 * 60 * 1_000);
  const archiveOptions = {
    nowMs: archiveNowMs,
    delayMs: archiveDelayMs,
    capturedThroughMs,
    isActiveJob: isActiveFixtureJob,
  };
  assert.equal(
    archive.isArchivable(archiveTarget, jobsArchiveSpec, archiveOptions),
    true,
    "a long-delivered, already-reported job should be archivable",
  );
  // A job telemetry has not reported yet must wait, however old it is.
  assert.equal(
    archive.isArchivable(archiveTarget, jobsArchiveSpec, {
      ...archiveOptions,
      capturedThroughMs: archiveNowMs - (7 * 24 * 60 * 60 * 1_000),
    }),
    false,
    "a job the last snapshot predates must not be archived",
  );
  // An in-flight job must not be, however old it is.
  const liveJob = Object.values(nextState.jobs).find(isActiveFixtureJob);
  assert.ok(liveJob, "fixture must contain an in-flight job");
  assert.equal(
    archive.isArchivable(liveJob, jobsArchiveSpec, archiveOptions),
    false,
    "an in-flight job must never be archived",
  );

  archive.archiveRecord(archiveTarget, jobsArchiveSpec, archiveNowMs);
  nextState.updatedAtMs += 1_000;
  const archiveWrite = stateStore.writeState(nextState, { dirtyJobsIDs: [archiveJobID] });
  assert.equal(archiveWrite.success, true, archiveWrite.errorMsg);
  assert.equal(archiveWrite.fullRewrite, false, "archiving one job is a delta");
  assert.equal(archiveWrite.stats.collections.jobs.upserts, 1);
  assert.equal(stateStore.flushDurably().success, true);

  const archiveAfterBytes = jobRowBytes(archiveJobID);
  assert.ok(
    archiveAfterBytes < archiveBeforeBytes,
    `archived row is ${archiveAfterBytes} bytes, was ${archiveBeforeBytes}`,
  );
  const archivedRow = JSON.parse(
    sqliteStore.loadRows("npcRuntimeState").find((candidate) => (
      candidate.key.startsWith("livingEconomyJobsV2") && candidate.key.endsWith(archiveJobID)
    )).json,
  );
  for (const dropped of ["routeSpec", "routeID", "assignedFlightID"]) {
    assert.equal(
      dropped in archivedRow, false, `${dropped} should not survive archiving`,
    );
  }
  for (const kept of ["jobID", "status", "completedAtMs", "sourceStationID", "quantity"]) {
    assert.ok(kept in archivedRow, `${kept} must survive archiving`);
  }
  assert.equal(archivedRow.jobID, archiveJobID, "the ID guard still holds");
  assert.ok(archivedRow[archive.ARCHIVED_AT_FIELD] > 0, "archived records are stamped");
  const archiveRowReductionPercent =
    Math.round((1 - (archiveAfterBytes / archiveBeforeBytes)) * 100_000) / 1_000;

  const rows = sqliteStore.loadRows("npcRuntimeState");
  const rowKeys = rows.map((row) => row.key);
  assert.ok(rowKeys.includes("livingEconomy"), "legacy row still present");
  assert.ok(rowKeys.includes("livingEconomyStorageV2"));
  assert.ok(rowKeys.includes("livingEconomyMetaV2"));
  assert.ok(rowKeys.some((key) => key.startsWith("livingEconomyJobsV2")));
  assert.ok(rowKeys.some((key) => key.startsWith("livingEconomyDepositsV2")));
  assert.ok(rowKeys.some((key) => key.startsWith("livingEconomyProcurementOrdersV2")));
  const biggestRowBytes = Math.max(
    ...rows
      .filter((row) => row.key !== "livingEconomy")
      .map((row) => Buffer.byteLength(String(row.json), "utf8")),
  );

  // ---- 7. survives a restart ------------------------------------------
  closeStore();
  const reload = spawnSync(
    process.execPath,
    [__filename, "--reload", temporaryRoot],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(reload.status, 0, reload.stderr || reload.stdout);
  const reloadResult = JSON.parse(reload.stdout.trim().split(/\r?\n/).pop());
  assert.equal(reloadResult.ok, true);

  const summary = {
    ok: true,
    legacyRowBytes: legacyBytes,
    largestSplitRowBytes: biggestRowBytes,
    jobCount: JOB_COUNT,
    depositCount: DEPOSIT_COUNT,
    migrationStageMs: Math.round(migrationStageMs * 1_000) / 1_000,
    deltaStageMs: Math.round(deltaStageMs * 1_000) / 1_000,
    borrowedDeltaStageMs: Math.round(borrowedStageMs * 1_000) / 1_000,
    legacyPayloadBytes,
    deltaPayloadBytes,
    payloadReductionPercent:
      Math.round((1 - (deltaPayloadBytes / legacyPayloadBytes)) * 100_000) / 1_000,
    writesPerChangedJob: delta.stats.totalWrites,
    archivedJobRowBytesBefore: archiveBeforeBytes,
    archivedJobRowBytesAfter: archiveAfterBytes,
    archiveRowReductionPercent,
    legacyPreserved: true,
    reloadGeneration: reloadResult.generation,
  };
  sqliteStore.enqueuePersistenceOperation = originalEnqueue;
  // Windows keeps a handle on the sqlite file briefly after close, so removal
  // can lose a race with the OS. The verification has already passed at this
  // point; a leftover temp directory is not a failure.
  try {
    fs.rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    summary.temporaryRootRetained = temporaryRoot;
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (RELOAD_MODE) {
  runReloadVerification();
} else {
  try {
    runMainVerification();
  } catch (error) {
    closeStore();
    try {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
    } catch (_cleanupError) {
      // Preserve the original assertion.
    }
    throw error;
  }
}
