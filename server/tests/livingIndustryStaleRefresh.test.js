"use strict";

// #578 (TickGap): a caller that allows it (the Monitor) is served the previous industry index, labelled, while the next one is built
// in time slices; a caller that does not (everything else) still gets a fresh index at once. Needs the world data (a real runtime).

require("./helpers/testEnv")({ livingEconomy: true });
const world = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";
const settle = async (until, turns = 400) => { for (let i = 0; i < turns && !until(); i += 1) await new Promise(resolve => setImmediate(resolve)); };

test("allowStale: the previous index is served and labelled while a sliced rebuild runs, then the fresh one lands; others never see stale",
  { skip: world.available ? false : world.reason }, async (t) => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const nowMs = 1_800_000_000_000;
  const first = runtime.getIndustryProjection({ nowMs });
  assert.ok(!("indexRefreshing" in first), "the first read builds at once");
  const faction = first.factions.find(row => (row.corporations || []).length > 0);
  if (!faction) return t.skip("the test world attributes no station to a corporation");
  const corporationID = faction.corporations[0].corporationID;
  const station = catalog.STATIONS.find(row => Number(row.corporationID) === Number(corporationID));
  if (!station) return t.skip("the test world has no catalog station for that corporation");
  const stockRows = answer => answer.detail.requests.rows.filter(row => row.requestClass === "stock");
  runtime.getIndustryProjection({ factionID: faction.factionID, nowMs, allowStale: true });   // nothing changed: a hit

  const row = { demandID: `stock:${station.stationID}:587:34`, parentDemandID: `stock:${station.stationID}:587`,
    corporationID, stationID: station.stationID, systemID: station.systemID, typeID: 34, remainingQuantity: 500, missingQuantity: 500,
    inboundQuantity: 0, routableQuantity: 0, demandKind: "production_input", demandClass: "stock", outputTypeID: 587,
    demandCreatedAtMs: nowMs - 60_000, supplyStatus: "blocked_inputs", blockingReason: "PRODUCTION_INPUT_STOCK_EXHAUSTED",
    blockedInputsSinceMs: nowMs - 30_000 };
  runtime._testing.applyStockInputPlan({ rows: [row], stats: {} });

  const stale = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs, allowStale: true });
  assert.equal(stale.indexRefreshing, true, "served from the previous index, and says so");
  assert.ok(Number.isFinite(stale.indexAgeMs));
  assert.equal(stockRows(stale).length, 0, "the stale index does not have the new row yet");

  let landed = null;
  await settle(() => {
    landed = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs, allowStale: true });
    return landed.indexRefreshing !== true;
  });
  assert.ok(!("indexRefreshing" in landed), "the sliced build landed");
  assert.equal(stockRows(landed).length, 1, "and the fresh index has the new row");

  // A caller that does not allow stale data gets the fresh index at once, after any change.
  runtime._testing.applyStockInputPlan({ rows: [{ ...row, missingQuantity: 0 }], stats: {} });
  const started = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs, allowStale: true });
  assert.equal(started.indexRefreshing, true, "a sliced rebuild is now running");
  const strict = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs });
  assert.ok(!("indexRefreshing" in strict));
  assert.equal(stockRows(strict).length, 0);

  // The rebuild that started BEFORE that sync read must not overwrite the newer index when it lands.
  await settle(() => false, 200);
  const after = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs, allowStale: true });
  assert.ok(!("indexRefreshing" in after), "the newer sync index is still the cached one (an older sliced build did not replace it)");
  assert.equal(stockRows(after).length, 0);

  // An index older than the stale cap (60 s) is not shown and not rebuilt in one piece for the Monitor either: the warming answer, then the sliced index.
  const realNow = Date.now;
  try {
    const later = realNow() + 120_000;
    Date.now = () => later;
    runtime._testing.applyStockInputPlan({ rows: [row], stats: {} });                  // a revision change, so the cached index is not current
    const old = runtime.getIndustryProjection({ factionID: faction.factionID, nowMs, allowStale: true });
    assert.equal(old.warming, true, "older than 60 s: warming, never a one-piece build for the Monitor");
    assert.equal(old.running, false);
  } finally { Date.now = realNow; }
});

// Cold measure (c): the first read of a server life does not wait for a one-piece build either.
test("allowStale on the very first read: a warming answer at once, the sliced build lands, the next read has the index; a strict first read still builds at once",
  { skip: world.available ? false : world.reason }, async () => {
  const mk = () => {
    const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
    const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
    const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
    ledger.factionAccess.configure(population);
    return require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  };
  const nowMs = 1_800_000_000_000;
  const runtime = mk();
  const cold = runtime.getIndustryProjection({ nowMs, allowStale: true });
  assert.equal(cold.running, false);
  assert.equal(cold.warming, true, "no one-piece build: the answer says the index is being built");
  assert.ok(Array.isArray(cold.factions) && cold.factions.length === 9 && cold.factions.every(row => row.state === "warming"));
  assert.equal(cold.detail, null);
  let landed = null;
  await settle(() => {
    landed = runtime.getIndustryProjection({ nowMs, allowStale: true });
    return landed.running === true;
  });
  assert.equal(landed.running, true, "the sliced build landed and the next read has the index");
  assert.ok(!("warming" in landed));
  // A caller that does not allow stale data still gets its index in the same call.
  const strict = mk().getIndustryProjection({ nowMs });
  assert.equal(strict.running, true);
});

// LU JOB M5a (R14 FINAL 10k read: 'projectionDeps' 260-288 ms on the Monitor's request at every poll): the read that starts a sliced
// rebuild captures no sources itself; the capture is the rebuild's first turns, the stock copy in parts.
test("allowStale: the read that starts a sliced rebuild copies no faction stock on the request; the rebuild copies it in parts",
  { skip: world.available ? false : world.reason }, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  assert.equal(typeof ledger.getIndustrySnapshotSteps, "function", "the stock copy exists as steps");
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const nowMs = 1_800_000_000_000;
  runtime.getIndustryProjection({ nowMs });                                                     // an index to serve while refreshing
  const copies = { plain: 0, parts: 0 };
  const plainCopy = ledger.getIndustrySnapshot, partsCopy = ledger.getIndustrySnapshotSteps;
  ledger.getIndustrySnapshot = (...args) => { copies.plain += 1; return plainCopy(...args); };
  ledger.getIndustrySnapshotSteps = function* (...args) { copies.parts += 1; return yield* partsCopy(...args); };
  // A new stock-input row moves the revision (as in the first case), so the cached index is not current.
  runtime._testing.applyStockInputPlan({ rows: [{ demandID: "stock:m5a:587:34", parentDemandID: "stock:m5a:587", typeID: 34,
    remainingQuantity: 1, missingQuantity: 1, inboundQuantity: 0, routableQuantity: 0, demandKind: "production_input",
    demandClass: "stock", outputTypeID: 587, supplyStatus: "blocked_inputs" }], stats: {} });
  const stale = runtime.getIndustryProjection({ nowMs, allowStale: true });
  assert.equal(stale.indexRefreshing, true, "served from the previous index while the rebuild starts");
  assert.deepEqual(copies, { plain: 0, parts: 0 }, "nothing was copied on the request (it was the whole capture, in one piece)");
  await settle(() => copies.parts > 0 && runtime.getIndustryProjection({ nowMs, allowStale: true }).indexRefreshing !== true);
  assert.equal(copies.plain, 0, "the rebuild never copies in one piece");
  assert.equal(copies.parts, 1, "it copies in parts");
  // Drained with nothing written in between, the parts copy equals the one-piece copy.
  const drained = (() => { const steps = partsCopy(); for (let s = steps.next(); ; s = steps.next()) if (s.done) return s.value; })();
  assert.deepEqual(JSON.parse(JSON.stringify(drained)), JSON.parse(JSON.stringify(plainCopy())));
});
