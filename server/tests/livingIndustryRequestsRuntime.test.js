"use strict";

// The Requests view against the real economy runtime: the stock-class input rows
// live in memory beside runtimeState, and the cached Industry projection has to
// notice when they change without being rebuilt when they do not.

require("./helpers/testEnv")({ livingEconomy: true });
const world = require("./helpers/referenceData").linkWorldData();

const test = require("node:test");
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";

test("the runtime hands the stock-class input rows to the projection, and refreshes when they change",
  { skip: world.available ? false : world.reason }, (t) => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
  });
  const nowMs = 1_800_000_000_000;
  const summary = runtime.getIndustryProjection({ nowMs });
  const faction = summary.factions.find(row => (row.corporations || []).length > 0);
  if (!faction) return t.skip("the test world attributes no station to a corporation");
  const corporationID = faction.corporations[0].corporationID;
  const station = catalog.STATIONS.find(row => Number(row.corporationID) === Number(corporationID));
  if (!station) return t.skip("the test world has no catalog station for that corporation");

  const opened = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs });
  assert.ok(opened.detail.requests, "the runtime's detail carries the request block");
  assert.equal(opened.detail.requests.kinds.production_input.state, "available",
    "the runtime supplies the stock-class rows, so that half is not 'unavailable'");
  assert.equal(opened.detail.requests.rows.filter(row => row.requestClass === "stock").length, 0);
  const revisionBefore = runtime.getIndustrySourceRevision(nowMs).economy;

  const row = {
    demandID: `stock:${station.stationID}:587:34`, parentDemandID: `stock:${station.stationID}:587`,
    corporationID, stationID: station.stationID, systemID: station.systemID, typeID: 34,
    remainingQuantity: 500, missingQuantity: 500, inboundQuantity: 0, routableQuantity: 0,
    demandKind: "production_input", demandClass: "stock", outputTypeID: 587,
    demandCreatedAtMs: nowMs - 60_000, supplyStatus: "blocked_inputs",
    blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED", blockedInputsSinceMs: nowMs - 30_000,
  };
  runtime._testing.applyStockInputPlan({ rows: [row], stats: {} });
  assert.ok(runtime.getIndustrySourceRevision(nowMs).economy > revisionBefore,
    "a changed plan makes the cached projection stale");
  const seen = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs });
  const stock = seen.detail.requests.rows.filter(entry => entry.requestClass === "stock");
  assert.equal(stock.length, 1);
  assert.equal(stock[0].status, "blocked_inputs");
  assert.equal(stock[0].remainingQuantity, 500);
  assert.equal(stock[0].destinationStationID, station.stationID);
  assert.equal(stock[0].assignment.state, "unassigned");
  assert.equal(stock[0].assignment.reason, "PRODUCTION_INPUT_STOCK_EXHAUSTED");

  // The same plan again is not a change: the index is kept.
  const revisionSeen = runtime.getIndustrySourceRevision(nowMs).economy;
  runtime._testing.applyStockInputPlan({ rows: [{ ...row }], stats: {} });
  assert.equal(runtime.getIndustrySourceRevision(nowMs).economy, revisionSeen);

  // A row that resolves (nothing missing any more) leaves the list.
  runtime._testing.applyStockInputPlan({ rows: [{ ...row, missingQuantity: 0 }], stats: {} });
  const after = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs });
  assert.equal(after.detail.requests.rows.filter(entry => entry.requestClass === "stock").length, 0);

  const pirateSupply = { available: true, revision: 1, recordedAtMs: nowMs, factions: [{
    factionID: 500020, total: 1, attempts: [], rows: [{ ownerID: "real-runtime-trip", flightID: "miner-1",
      corporationID: 1000157, factionID: 500020, mode: "supply", status: "outbound", typeID: 1230,
      requestedQuantity: 1000, deliveredQuantity: 0, destinationStationID: 60013993, sourceSystemID: 30004694 }],
  }] };
  const pirateOptions = { factionID: 500020, nowMs, requestSources: { pirateSupply } };
  const supplied = runtime.getIndustryProjection(pirateOptions).detail.requests.pirateSupply;
  assert.equal(supplied.available, true);
  assert.equal(supplied.rows[0].status, "outbound");
  pirateSupply.revision++;
  pirateSupply.factions[0].rows[0].status = "returning";
  assert.equal(runtime.getIndustryProjection(pirateOptions).detail.requests.pirateSupply.rows[0].status, "returning",
    "a new dispatch revision refreshes the economy's cached index without an economy mutation");
  assert.equal(supplied.rows[0].status, "outbound", "earlier selections are detached from the next capture");
});
