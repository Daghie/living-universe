"use strict";

// LU JOB M5 (21 Nov 2026, R14 FINAL 10k read of M4): the blocks the Monitor still held in one piece at 10k now run in parts.
// (a) the faction stock copy behind the industry index rebuild ('projectionDeps') and the coverage audit (/industry, /territory);
// (b) the replacement-needs custody walk and the Requests sources read before it (one 587 ms turn).
// Each row: the parts give the plain answer, and no single part reads more than one pause's worth of rows.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const ambient = path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic");
const world = require("./helpers/livingWorld");

// Runs a generator to the end and returns { value, turns }: turns[i] = what `counter()` grew by between two pauses.
function runCounting(steps, counter) {
  const turns = [];
  let last = counter();
  for (let step = steps.next(); ; step = steps.next()) {
    const now = counter();
    turns.push({ rows: now - last, at: step.done ? "end" : step.value });
    last = now;
    if (step.done) return { value: step.value, turns };
  }
}

// --- (a) faction stock copy -------------------------------------------------------------------------------------------------------

function stockFixture() {
  const { ROLLUP_GROUP } = require("../src/_secondary/factionCustodyRollup");
  let rowReads = 0;
  // A row whose every serialisation is counted: JSON.stringify reads an enumerable getter.
  const counted = (row) => Object.defineProperty({ ...row }, "counted", { enumerable: true, get: () => (rowReads += 1, 1) });
  const group = (prefix, count, make) => Object.fromEntries(Array.from({ length: count }, (_v, i) => [`${prefix}${i}`, counted(make(i))]));
  const store = {
    "/factionBalancesByID": group("b", 450, i => ({ factionID: 500001, stationID: i % 10 === 0 ? 0 : 60000000 + i, typeID: 34, available: i })),
    "/factionCustodyByID": group("c", 1000, i => ({ corporationID: 1000001, token: `t${i}`, status: "issued", items: [{ typeID: 34, quantity: 1 }] })),
    [ROLLUP_GROUP]: group("r", 30, i => ({ typeID: i, quantity: 1 })),
    "/factionHullCustodyByID": group("h", 250, i => ({ corporationID: 1000001, shipTypeID: 600 + i })),
    "/factionReceiptsByID": group("x", 520, i => ({ receiptID: `x${i}`, factionID: 500001, serial: i })),
    "/factionBaseLossesByID": group("l", 3, i => ({ factionID: 500001, stationID: i })),
    "/factionMarketIntakesByID": group("m", 5, i => ({ token: `m${i}` })),
    "/factionExoticSourcesByID": group("e", 2, i => ({ id: i })),
    "/factionUsageByID": group("u", 210, i => ({ id: i, used: i })),
    "/factionUsageClock": { onlineMs: 5 },
    "/factionUsageBootstrap": { revision: 2 },
  };
  const read = (id, fallback = null) => (store[id] !== undefined ? store[id] : fallback);
  const pool = require(path.join(ambient, "livingFactionResources")).createFactionResources({
    read, write: () => true, remove: () => true, flush: () => {}, authorize: () => true,
  });
  return { pool, store, reads: () => rowReads };
}

test("LU JOB M5a: the faction stock copy runs in parts, no part copies more than one pause of rows, drained it equals snapshot()", () => {
  const { SNAPSHOT_PAUSE_ROWS } = require(path.join(ambient, "livingFactionResources"));
  const { pool, reads } = stockFixture();
  assert.equal(typeof pool.snapshotSteps, "function", "the copy exists as steps");
  const plain = JSON.parse(JSON.stringify(pool.snapshot()));
  const { value, turns } = runCounting(pool.snapshotSteps(), reads);
  const largest = Math.max(...turns.map(turn => turn.rows));
  assert.ok(largest <= SNAPSHOT_PAUSE_ROWS, `largest part copied ${largest} rows (limit ${SNAPSHOT_PAUSE_ROWS}; one piece copies all 2,470)`);
  assert.ok(turns.length >= Math.floor(2470 / SNAPSHOT_PAUSE_ROWS), `${turns.length} parts`);
  for (const name of ["balances", "custody", "receipts", "usage"]) {
    assert.ok(turns.some(turn => turn.at === `projectionDeps:stock:${name}`), `a pause names the ${name} copy`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(value)), plain, "parts == one piece");
});

test("LU JOB M5a: a stock row removed during a pause is skipped, one changed is copied as it is after the pause", () => {
  const { pool, store } = stockFixture();
  assert.equal(typeof pool.snapshotSteps, "function", "the copy exists as steps");
  const steps = pool.snapshotSteps();
  let step = steps.next();
  while (!step.done && step.value !== "projectionDeps:stock:custody") step = steps.next();
  assert.ok(!step.done, "the custody copy pauses");
  // The first pause inside custody: rows c0.. are copied; change one not yet copied and remove another.
  store["/factionCustodyByID"] = { ...store["/factionCustodyByID"], c999: { corporationID: 1000001, token: "t999", status: "lost", items: [] } };
  delete store["/factionCustodyByID"].c998;
  while (!step.done) step = steps.next();
  const custody = step.value.custody;
  assert.equal(custody.length, 999, "the removed row is skipped, nothing is invented");
  assert.equal(custody.find(row => row.token === "t999").status, "lost", "the changed row as it is after the pause");
  assert.ok(!custody.some(row => row.token === "t998"));
});

// --- (a) coverage audit -------------------------------------------------------------------------------------------------------

function coverageFixture(count) {
  let actorReads = 0;
  const audited = [];
  const economy = {
    getStatus: () => ({ enabled: true }),
    shouldHoldReplacementFlight: () => false,
    auditReplacementActor: () => null,
    foldReplacementCoverage: () => ({}),
    auditReplacementCoverage: (actors) => ({ actorsAudited: actors.length }),
    // One pause per actor: the runtime's own parts are what is under test here.
    *auditReplacementCoverageSteps(actors) {
      for (const actor of actors) { audited.push(actor.actorID); actorReads += 1; yield "coverage:audit"; }
      return { actorsAudited: actors.length };
    },
  };
  const { createLivingUniverseRuntime } = require(path.join(ambient, "livingUniverseRuntime"));
  const runtime = createLivingUniverseRuntime({
    config: { livingUniverseEnabled: true, livingUniverseCorporationStockEnabled: true },
    npcData: { getNpcProfile: () => null, getNpcLoadout: () => null },
    livingEconomyRuntime: economy,
  });
  // Every read of a pilot's corporation is counted: the revision hash and the grouping each read it once per pilot.
  const actors = Array.from({ length: count }, (_v, i) => {
    const row = world.actor(`pilot-${String(i).padStart(5, "0")}`, { factionID: 500001 + (i % 3), corporationName: `Corp ${i % 7}` });
    const corporationID = 1000001 + (i % 7);
    Object.defineProperty(row, "corporationID", { enumerable: true, get: () => (actorReads += 1, corporationID) });
    return row;
  });
  world.installUniverse({ runtime, actors, flights: [world.flight("flight-0", actors.slice(0, 1))] });
  return { runtime, actors, reads: () => actorReads, audited };
}

test("LU JOB M5a: the per-corporation coverage audit runs in parts (revision, grouping, each corporation), plain == drained", () => {
  const { runtime, reads } = coverageFixture(1500);
  const inspect = runtime.inspect;
  assert.equal(typeof inspect.getReplacementCoverageByCorporationSteps, "function", "the coverage audit exists as steps");
  const { value, turns } = runCounting(inspect.getReplacementCoverageByCorporationSteps(1_000), reads);
  const largest = Math.max(...turns.map(turn => turn.rows));
  assert.ok(turns.reduce((sum, turn) => sum + turn.rows, 0) >= 3 * 1500, "the counted reads reach the pilots (revision, grouping, audit)");
  assert.ok(largest <= 200, `largest part read ${largest} pilots (limit 200; one piece reads all 1,500 three times)`);
  for (const name of ["coverage:revision", "coverage:group", "coverage:corporation"]) {
    assert.ok(turns.some(turn => turn.at === name), `pause point ${name}`);
  }
  assert.equal(value.actorCount, 1500);
  assert.equal(value.corporations.length, 7);
  assert.equal(value.corporations.reduce((sum, row) => sum + row.actorsAudited, 0), 1500, "every pilot audited once");
  // The plain read, past the 60 s reuse so it audits again, gives the same rows.
  const plain = inspect.getReplacementCoverageByCorporation(1_000 + 60_000);
  const rows = answer => JSON.parse(JSON.stringify(answer.corporations));
  assert.deepEqual(rows(plain), rows(value), "plain == drained");
  assert.equal(plain.sourceRevision, value.sourceRevision, "the same revision hash");
  assert.equal(inspect.getReplacementCoverageRevision(), value.sourceRevision, "the revision reader agrees");
});

test("LU JOB M5a: a coverage audit whose world is replaced during a pause throws and writes no cache", () => {
  const { runtime, actors } = coverageFixture(600);
  assert.equal(typeof runtime.inspect.getReplacementCoverageByCorporationSteps, "function", "the coverage audit exists as steps");
  const steps = runtime.inspect.getReplacementCoverageByCorporationSteps(1_000);
  steps.next();
  steps.next();
  world.installUniverse({ runtime, actors: actors.slice(0, 10), flights: [world.flight("flight-0", actors.slice(0, 1))] });
  assert.throws(() => { for (let step = steps.next(); !step.done; step = steps.next()); }, /LIVING_UNIVERSE_STATE_REPLACED/);
  const fresh = runtime.inspect.getReplacementCoverageByCorporation(1_001);
  assert.equal(fresh.actorCount, 10, "the new world is audited, not a cache from the old one");
});

// --- (b) the custody walk and the Requests sources read --------------------------------------------------------------------------

test("LU JOB M5b: the replacement join's actor map, custody map and boarded lists pause every 200 rows; paused == plain", () => {
  const { buildReplacementNeeds, buildReplacementNeedsSteps, PAUSE_EVERY_ROWS } = require("../src/_secondary/replacementNeedsProjection");
  const N = 1200;
  let reads = 0;
  // Every read of an actor's ID or a custody row's token or status is counted: the actor map (ID), the custody map (token) and the
  // boarded lists (status) each read one per row.
  const actors = Array.from({ length: N }, (_v, i) => {
    const row = { factionID: 500001, corporationID: 1000001, shipTypeID: 600, retiredAtMs: 1 };
    Object.defineProperty(row, "actorID", { enumerable: true, get: () => (reads += 1, `p${i}`) });
    return row;
  });
  const custody = Array.from({ length: N }, (_v, i) => {
    const row = { corporationID: 1000001, actorID: `p${i}`, shipTypeID: 600, createdAtMs: 10 + i,
      items: [{ typeID: 600, quantity: 1 }] };
    Object.defineProperty(row, "status", { enumerable: true, get: () => (reads += 1, "issued") });
    Object.defineProperty(row, "token", { enumerable: true, get: () => (reads += 1, `p${i}:1`) });
    return row;
  });
  const input = () => ({ actors, demands: [], custody, catalog: { getGood: () => null }, getEmployer: () => null, nowMs: 1_000 });
  const plain = JSON.parse(JSON.stringify(buildReplacementNeeds(input()).history));
  reads = 0;
  const steps = buildReplacementNeedsSteps(input());
  const turns = [];
  let step = steps.next(), last = 0;
  for (;;) {
    turns.push({ rows: reads - last, at: step.done ? "end" : step.value });
    last = reads;
    if (step.done) break;
    step = steps.next();
  }
  // The LAST 'custody' pause (the one after the boarded lists): the boarded loop itself pauses under the same name (M5AB run fix).
  const upToCustody = turns.slice(0, turns.findLastIndex(turn => turn.at === "replacement-needs:custody") + 1);
  const largest = Math.max(...turns.map(turn => turn.rows));
  assert.ok(largest <= PAUSE_EVERY_ROWS, `largest part read ${largest} rows (limit ${PAUSE_EVERY_ROWS}; the walk to 'custody' read all ${3 * N} in one piece)`);
  assert.ok(upToCustody.length >= Math.floor((3 * N) / PAUSE_EVERY_ROWS), `${upToCustody.length} parts before the history`);
  for (const name of ["replacement-needs:actors", "replacement-needs:custody-map", "replacement-needs:custody"]) {
    assert.ok(turns.some(turn => turn.at === name), `pause point ${name}`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(step.value.history)), plain);
});

test("LU JOB M5b: the Requests sources read pauses every 200 rows and drained returns what readSources does", () => {
  const requests = require(path.join(ambient, "livingFactionIndustryRequests"));
  assert.equal(typeof requests.readSourcesSteps, "function", "the read exists as steps");
  const many = (count, make) => Object.fromEntries(Array.from({ length: count }, (_v, i) => [`k${i}`, make(i)]));
  const state = {
    campaignDemands: many(300, i => ({ status: i % 2 ? "pending" : "done", corporationID: 1000001 })),
    miningDemands: many(450, i => ({ status: i % 3 ? "open" : "closed", closeReason: "complete", closedAtMs: 5,
      corporationID: 1000002, stationID: 60000001 })),
    miningDeposits: many(500, i => ({ custodyMode: "mission-destination", corporationID: 1000002, destinationStationID: 60000001,
      requestedTypeID: 1230, ore: [{ typeID: 1230, quantity: i }], createdAtMs: i })),
    procurement: { orders: many(250, () => ({ state: "open", remainingQuantity: 3, corporationID: 1000003 })) },
    jobs: many(400, i => ({ status: i % 2 ? "loading" : "done", corporationID: 1000004 })),
  };
  const deps = { requestSources: { stockInputRows: Array.from({ length: 300 }, () => ({ corporationID: 1000005 })) } };
  const plain = requests.readSources(state, deps, {});
  const work = {};
  const counter = () => (work.requestSourceReads || 0) + (work.requestDeliverySourceReads || 0);
  const { value, turns } = runCounting(requests.readSourcesSteps(state, deps, work), counter);
  const largest = Math.max(...turns.map(turn => turn.rows));
  assert.ok(largest <= 200, `largest part read ${largest} rows (limit 200; one piece reads all 2,200)`);
  const shown = answer => JSON.parse(JSON.stringify({ ...answer, miningDeliveries: [...answer.miningDeliveries],
    corporationIDs: [...answer.corporationIDs] }));
  assert.deepEqual(shown(value), shown(plain), "drained == readSources");
});
