"use strict";

// Port 261126.2 W1 / F2c'' (R31 29 Nov 02:31 conditions a-c): planetary.upsertLane (the planner's lane write, the G1-B9 2,062 ms head-of-line
// fence) stages its fence through the same 'stock.planetary' bounded stage as the lane accrual.
//   P1 staged: every lane upsert of a plan goes through the stage (RED while the upsert fences on its own)
//   P2 a pending/refused lane fence skips the faction plan: no failure count, no report; the plan is retried next pass (RED: counted failure)
//   P3 the retry goes to the SAME faction (cursor rewinds): no other faction is planned meanwhile, and a real error still counts a failure
//   P4 value-idempotent: replaying an upsert (staged one lost or refused) adds no second receipt / epoch; the lost-staged replay creates the lane once
//   P5 no class-S writes in the lane txn: only /factionPlanetary* rows change
//   P6 real ledger over a busy store: a plan stages (no synchronous flush, owed mark), the next lane is refused (pending, retried), the plan completes after the store lands;
//      rollback (stockCustodyBounded=false) keeps the synchronous fence
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlanetaryOperators } = require("../src/_secondary/planetaryOperators");
const runtime = require("../src/_secondary/planetaryOperators/runtime");
const { defaultCatalog } = require("../src/_secondary/planetaryOperators/catalog");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { refusedError } = require("../src/_secondary/persistencePending");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry] = EMPLOYERS;
const F = mining.factionID;
const catalog = defaultCatalog();
const MIN = 60_000;

function store(authorize = (employer, station) => employer.factionID === F && [10, 20, 30].includes(station)) {
  const cache = new Map(); let disk = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => { disk = new Map([...cache].map(([k, v]) => [k, copy(v)])); },
    authorize,
  };
  const h = { pool: createFactionResources(options), cache,
    restart() { cache.clear(); for (const [id, row] of disk) cache.set(id, copy(row)); h.pool = createFactionResources(options); return h.pool; } };
  return h;
}

// Three standalone shuttle packs, the industry network wing's shuttle, a miner.
function population({ hold = null } = {}) {
  const flights = {}, actors = {};
  for (const [id, key] of [["s0", "shuttle:0"], ["s1", "shuttle:1"], ["s2", "shuttle:2"], ["net", "shuttle:mixed:0"], ["mine", "miner:0"]]) {
    flights[id] = { flightID: id, homeFactionID: F, homeCorporationID: industry.corporationID,
      coverageRole: key.startsWith("miner") ? "miner" : "shuttle", coverage: { key: `allocation:${F}:${key}` }, actorIDs: [`${id}-pilot`] };
    actors[`${id}-pilot`] = { actorID: `${id}-pilot` };
  }
  if (hold) flights[hold].capsuleerTaskHold = { until: 1 };
  return { flights, actors };
}

// Territory 1-2, nearby 3 (one jump out); every planet type the needs require.
const PLANETS = [
  { planetID: 1, typeID: 11, systemID: 1, berthStationID: 77 }, { planetID: 2, typeID: 2016, systemID: 1, berthStationID: 77 },
  { planetID: 3, typeID: 12, systemID: 2, berthStationID: 78 }, { planetID: 4, typeID: 2063, systemID: 2, berthStationID: 78 },
  { planetID: 5, typeID: 13, systemID: 3, berthStationID: 79, outsideTerritory: true, jumps: 1 },
  { planetID: 6, typeID: 2017, systemID: 3, berthStationID: 79, outsideTerritory: true, jumps: 1 },
  { planetID: 7, typeID: 30889, systemID: 1, berthStationID: 77 },
  { planetID: 8, typeID: 2015, systemID: 3, berthStationID: 79, outsideTerritory: true, jumps: 1 },
];

function service(h, overrides = {}) {
  const calls = { upsert: 0, staged: 0 }, failures = [];
  const holdings = () => {
    const api = h.pool ? h.pool.planetary : h.planetary();
    return { ...api, upsertLane: (...args) => { calls.upsert++; return api.upsertLane(...args); } };
  };
  const svc = createPlanetaryOperators({ catalog, holdings, factions: () => [F],
    candidates: () => ({ planets: PLANETS, hubStationID: 20 }), staffing: runtime.staffing,
    employer: owners.getEmployer, reportFailure: (...args) => failures.push(args),
    boundedStage: run => { calls.staged++; return run(); }, ...overrides });
  return { svc, calls, failures };
}
const cacheKeys = h => new Set(h.cache.keys());

test("W1 P1: every lane upsert of a plan goes through the bounded stage", () => {
  const h = store(), { svc, calls } = service(h);
  svc.pass({ livingState: population(), nowMs: 0 });
  assert.ok(calls.upsert > 0);
  assert.ok(calls.staged >= calls.upsert, `staged ${calls.staged} calls for ${calls.upsert} upserts`);
});

test("W1 P2: a pending/refused lane write is not a planning failure - no count, no report, planned again next pass", () => {
  const h = store();
  let refuse = 1;
  const { svc, failures } = service(h, { holdings: () => {
    const api = h.pool.planetary;
    return { ...api, upsertLane: (...args) => { if (refuse-- > 0) throw refusedError(); return api.upsertLane(...args); } };
  } });
  const first = svc.pass({ livingState: population(), nowMs: 0 });
  assert.equal(first.plannedFactionID, null, "the plan did not complete");
  assert.equal(svc.report(F).work.failures, 0);
  assert.equal(svc.report(F).work.planRetries, 1);
  assert.equal(failures.length, 0, "nothing reported");
  const second = svc.pass({ livingState: population(), nowMs: MIN });
  assert.equal(second.plannedFactionID, F);
  assert.ok(h.pool.planetary.listLanes().length > 0);
  assert.equal(svc.report(F).work.failures, 0);
});

test("W1 P3: the retry replans the SAME faction; a real error still counts as a failure", () => {
  const h = store();
  let refuse = 1;
  const planned = [];
  const { svc } = service(h, {
    factions: () => [F, F + 1],
    flightView: undefined,
    holdings: () => { const api = h.pool.planetary;
      return { ...api, upsertLane: (...args) => { if (refuse-- > 0) throw refusedError(); return api.upsertLane(...args); } }; },
  });
  const living = population();
  planned.push(svc.pass({ livingState: living, nowMs: 0 }).plannedFactionID);
  planned.push(svc.pass({ livingState: living, nowMs: MIN }).plannedFactionID);
  assert.deepEqual(planned, [null, F], "faction F is retried before F+1 is planned");
  const h2 = store(), { svc: bad, failures } = service(h2, { holdings: () => ({ ...h2.pool.planetary,
    upsertLane: () => { throw new Error("PI_REAL_FAILURE"); } }) });
  bad.pass({ livingState: population(), nowMs: 0 });
  assert.equal(bad.report(F).work.failures, 1);
  assert.equal(failures.length, 1);
});

test("W1 P4: upsertLane is value-idempotent - a replay adds no second receipt and no second epoch", () => {
  const spec = { factionID: F, planetID: 1, lane: 0, planetTypeID: 11, systemID: 1, berthStationID: 77,
    typeID: catalog.byName("Water").typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 500 };
  const h = store(), planetary = h.pool.planetary;
  planetary.upsertLane(spec, 1000);
  planetary.upsertLane(spec, 1000); // the first replay only normalises pendingTypeID absent -> null; from then on a replay is the same value
  const once = JSON.stringify([planetary.getLane(`${F}:1:0`), planetary.listReceipts(F)]);
  planetary.upsertLane(spec, 1000);
  planetary.upsertLane(spec, 1000);
  assert.equal(JSON.stringify([planetary.getLane(`${F}:1:0`), planetary.listReceipts(F)]), once);
  assert.equal(planetary.listReceipts(F).length, 1, "one activation receipt");
  assert.equal(planetary.getLane(`${F}:1:0`).epoch, 1);
  // Re-point an empty lane, then replay the same spec: the epoch moved once.
  const other = { ...spec, typeID: catalog.byName("Nanites").typeID };
  planetary.upsertLane(other, 2000);
  const epoch = planetary.getLane(`${F}:1:0`).epoch;
  planetary.upsertLane(other, 2000);
  assert.equal(planetary.getLane(`${F}:1:0`).epoch, epoch);
  assert.equal(epoch, 2);
});

test("W1 P5: the lane txn writes only planetary rows (no class-S rows: balances, custody, serials of other owners)", () => {
  const h = store(), { svc } = service(h);
  const before = cacheKeys(h);
  svc.pass({ livingState: population(), nowMs: 0 });
  const added = [...cacheKeys(h)].filter(key => !before.has(key));
  assert.ok(added.length > 0);
  assert.ok(added.every(key => key.startsWith("/factionPlanetary")), `unexpected rows: ${added.filter(key => !key.startsWith("/factionPlanetary")).join(", ")}`);
});

function fakeRepo(seed) {
  const rows = new Map(seed || []); let durable = new Map(rows), epoch = 0, busy = false;
  const stats = { syncFlushes: 0 };
  const land = () => { durable = new Map(rows); epoch += 1; };
  return {
    stats, durableRows: () => new Map(durable), allRows: () => new Map(rows),
    ensureTable: () => ({ success: true }),
    read: (_t, p) => rows.has(p) ? { success: true, data: structuredClone(rows.get(p)) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_t, p, v) => { rows.set(p, structuredClone(v)); return { success: true }; },
    remove: (_t, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { stats.syncFlushes += 1; land(); busy = false; return { success: true }; },
    getTableJournalEpoch: () => epoch, isDurableFenceQueueEnabled: () => true,
    flushTableAsync() { if (busy) return { success: true, blocked: true, flushed: false }; land(); return { success: true, flushed: true, handedOff: true }; },
    setBusy(v) { busy = v; },
  };
}
function ledgerWorld(options = {}, seed) {
  const repo = fakeRepo(seed), clock = { now: 1000 };
  const ledger = createCorporationStockLedger({ repo, now: () => clock.now, logger: { info() {}, warn() {}, error() {} }, ...options });
  return { repo, ledger, clock };
}
function ledgerService(w, overrides = {}) {
  return service({ planetary: () => w.ledger.factionResources.planetary }, { boundedStage: run => w.ledger.boundedStage("stock.planetary", run), ...overrides });
}
const SPEC = { factionID: F, planetID: 1, lane: 0, planetTypeID: 11, systemID: 1, berthStationID: 77,
  typeID: catalog.byName("Water").typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 500 };

test("W1 P6a: real ledger, busy store - the lane write stages (no synchronous flush, owed mark); the next stacking write is refused at start", () => {
  const w = ledgerWorld();
  w.ledger.factionResources.planetary.upsertLane(SPEC, 1000); // warm: nothing in flight
  w.repo.setBusy(true);
  const stage = run => w.ledger.boundedStage("stock.planetary", run);
  const before = w.repo.stats.syncFlushes;
  stage(() => w.ledger.factionResources.planetary.upsertLane({ ...SPEC, planetID: 2 }, 2000));
  assert.equal(w.repo.stats.syncFlushes, before, "no synchronous fence while the worker holds a batch");
  assert.ok(w.ledger.stockOwedMark(), "owed mark taken");
  assert.throws(() => stage(() => w.ledger.factionResources.planetary.upsertLane({ ...SPEC, planetID: 3 }, 2000)), error => error.pending === true && error.notStaged === true);
  assert.equal(w.ledger.factionResources.planetary.getLane(`${F}:3:0`), null, "nothing staged for the refused one");
});

test("W1 P6b: lost staged upsert + replay = one lane, one activation receipt", () => {
  const a = ledgerWorld();
  a.ledger.factionResources.planetary.upsertLane(SPEC, 1000);
  a.repo.setBusy(true);
  a.ledger.boundedStage("stock.planetary", () => a.ledger.factionResources.planetary.upsertLane({ ...SPEC, planetID: 2 }, 2000)); // staged, process dies
  const b = ledgerWorld({}, a.repo.durableRows());
  assert.equal(b.ledger.factionResources.planetary.getLane(`${F}:2:0`), null, "the staged upsert is gone after the restart");
  const p = b.ledger.factionResources.planetary;
  p.upsertLane({ ...SPEC, planetID: 2 }, 2000); p.upsertLane({ ...SPEC, planetID: 2 }, 2000);
  assert.equal(p.getLane(`${F}:2:0`).epoch, 1);
  const receipts = [...b.repo.allRows()].filter(([key, row]) => key.startsWith("/factionPlanetaryReceiptsByID/") && row.kind === "planetary-lane-activated" && row.planetID === 2);
  assert.equal(receipts.length, 1, "one activation receipt for the lane");
});

test("W1 P6c: rollback (stockCustodyBounded=false) keeps the synchronous fence", () => {
  const w = ledgerWorld({ stockCustodyBounded: false });
  w.ledger.factionResources.planetary.upsertLane(SPEC, 1000);
  w.repo.setBusy(true);
  const before = w.repo.stats.syncFlushes;
  w.ledger.boundedStage("stock.planetary", () => w.ledger.factionResources.planetary.upsertLane({ ...SPEC, planetID: 2 }, 2000));
  assert.equal(w.repo.stats.syncFlushes > before, true);
  assert.equal(w.ledger.stockOwedMark(), null);
});
