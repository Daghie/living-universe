"use strict";

// b29 T2 item D step 2. proof10k-nopoll (ATTRIB-10k-nopoll-over250-20261120.md) held the
// game thread 312-420 ms in factionFreightPlanning and 278-350 ms in stationTrading on
// every pulse, against a 4 ms work budget. Both stages build their targets with one
// walk over every actor and never yielded inside it. The walk now pauses between
// reserve bases, actors and request rows, and gives the event loop a turn when the
// slice is spent.
//
// Rows: the per-slice bound through the pulse's own stage wrapper (RED on base), the
// one-shot vs sliced characterization (same targets, same dependency calls in the same
// order), the sync form never yielding, an interleave row (actors removed, replaced and
// added, stock arriving between slices), and the checkpoint count.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createWorkBudget } = require("../src/space/npc/ambientTraffic/livingEconomyWorkBudget");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const freightStage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/24-factionFreightPlanning");
const tradingStage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry, defence] = EMPLOYERS;
const nowMs = 100 * 3600000;
const BUDGET_MS = 4, ACTOR_MS = 0.5;

// The pulse's own stage wrapper (livingEconomyRuntime runPulse): time the stage,
// checkpoint after it.
function pulseHost(budget) {
  return (name, operation) => budget.runStage(name, async () => {
    const result = await operation();
    await budget.checkpoint();
    return result;
  });
}

// Every pilot holds a current issue, so its cost is the manifest read (pool.getOperation).
function issuedActors(count, corporationID = defence.corporationID) {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => {
    const actorID = `pilot-${index}`;
    return [actorID, { actorID, corporationID, homeStationID: 30, shipTypeID: 1, doctrineID: "d",
      stockDrawn: true, stockReservationID: `${actorID}:0:d` }];
  }));
}

function freightFixture(clock) {
  const rows = new Map();
  const access = { active: () => true, stations: () => [],
    authorize: (employer, stationID) => employer.factionID === mining.factionID && [10, 20, 30, 40].includes(stationID),
    authorizeTransport: (employer, stationID) => employer.factionID === mining.factionID && [10, 20, 30, 40].includes(stationID) };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  pool.getOperation = () => { clock.ms += ACTOR_MS; return { status: "issued", shipTypeID: 1, items: [{ typeID: 1, quantity: 1 }] }; };
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 100,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, priceAnchor: 1, volume: 1, shipmentQuantity: 100 }) };
  const routePlanner = { buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
    endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
  getEstimatedTravelMinutes: () => 5, chooseForFlight: () => null, chooseRepositionForFlight: () => null };
  const state = { jobs: {}, metrics: {} };
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => true, markJob: () => {}, markFlight: () => {},
    getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false, completeJob: () => {},
    allocateJobID: () => "job", getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2, requirements: () => [] };
  return { pool, access, catalog, state, services };
}

test("RED: freight planning's longest unbroken slice is one budget plus one pilot, through the pulse host", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const f = freightFixture(clock);
  const livingState = { actors: issuedActors(2000), flights: {} };
  const budget = createWorkBudget({ budgetMs: BUDGET_MS });
  await pulseHost(budget)("factionFreightPlanning", () => freightStage.run({
    port: { factionLogistics: logistics.createFactionLogistics(f.services) }, pass: new Map(), livingState, nowMs, workBudget: budget }));
  const { stages, yields, checkpoints } = budget.finish();
  assert.equal(clock.ms, 2000 * ACTOR_MS, "every pilot was walked once");
  for (const name of ["factionFreightPlanning", "factionFreightPlanning.targets"]) {
    assert.ok(stages[name].maximumSliceMs <= BUDGET_MS + ACTOR_MS,
      `${name} held the thread ${stages[name].maximumSliceMs} ms in one slice (base: 1,000 ms)`);
  }
  // Bounded checkpoint cost: the walk asks due() at every pause and checkpoints only
  // when the slice is spent, so the count tracks the yields, not the 2,000 pilots.
  assert.ok(yields >= 2000 * ACTOR_MS / (BUDGET_MS + ACTOR_MS), `yields ${yields}`);
  assert.ok(checkpoints <= yields + 2, `checkpoints ${checkpoints} vs yields ${yields}`);
});

test("RED: station trading's longest unbroken slice is one budget plus one pilot, through the pulse host", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const owner = EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
  const station = { ...owner, stationID: 60003760, regionID: 10000002 };
  const pool = { listBalances: () => [], available: () => 0,
    getOperation: () => { clock.ms += ACTOR_MS; return { status: "issued", shipTypeID: 1, items: [] }; } };
  const access = { active: () => true, stations: () => [], authorize: () => true, authorizeTransport: () => true };
  const funds = { factionID: owner.factionID, cashISK: 1_000_000, escrowISK: 0 };
  const port = { runtimeState: { jobs: {} }, stationTradingEnabled: () => true,
    getStationExchange: () => ({ recover: async () => {}, list: () => [] }),
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }), computePrice: good => good.priceAnchor,
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: [], PROCUREMENT_INPUT_GOODS: [],
      getGood: () => null, isMineralGood: () => true, getTargetQuantity: () => 10,
      getFactionIndustryStation: row => ({ ...row, factionResourceAccess: true }) },
    reportFailure: (_stage, _id, error) => { throw error; }, listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] }, stationCollection: { reserve: () => null },
    commitFactionSource: () => {}, factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false,
    accountFor: () => funds,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource }) };
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async () => ({ buys: [], sells: [] });
  const budget = createWorkBudget({ budgetMs: BUDGET_MS });
  try {
    await pulseHost(budget)("stationTrading", () => tradingStage.run({ port,
      pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]),
      livingState: { actors: issuedActors(2000, owner.corporationID), flights: {} }, nowMs, workBudget: budget }));
  } finally { marketDaemonClient.call = original; }
  const { stages } = budget.finish();
  assert.equal(clock.ms, 2000 * ACTOR_MS, "every pilot was walked once");
  // Step 3 (c): the review loop and the eligible-target filter now have their own names (measure first).
  assert.ok(stages["stationTrading.eligible"] && stages["stationTrading.review"], "sub-step names recorded");
  for (const name of ["stationTrading", "stationTrading.targets"]) {
    assert.ok(stages[name].maximumSliceMs <= BUDGET_MS + ACTOR_MS,
      `${name} held the thread ${stages[name].maximumSliceMs} ms in one slice (base: 1,000 ms)`);
  }
});

// A mixed 1,200-pilot world: current issues with a reduced drone flight, grounded pilots,
// grounded haulers on a hauler flight, pilots of a corporation with no employer and pilots
// at a station transport is refused for; a reserve base and request rows. Every
// dependency call is logged in order and advances the clock by 1 ms.
function mixedWorld(clock, log) {
  const tick = (name, ...args) => { log.push(`${name}:${args.join(",")}`); clock.ms += 1; };
  const balances = [{ factionID: mining.factionID, stationID: 10, typeID: 2, available: 300 }];
  const stock = new Map([[`${mining.factionID}:1:30`, 3]]);
  const pool = {
    listBalances: () => { tick("listBalances"); return balances; },
    getOperation: (corporationID, id) => { tick("getOperation", corporationID, id);
      return { status: "issued", shipTypeID: 1, stationID: 30, items: [{ typeID: 1, quantity: 1 }, { typeID: 5, quantity: 1 }] }; },
    available: (factionID, typeID, stationID) => { tick("available", factionID, typeID, stationID);
      return stock.get(`${factionID}:${typeID}:${stationID}`) || 0; },
    stock,
  };
  const access = { stations: () => [{ corporationID: industry.corporationID, stationID: 20 }],
    authorizeTransport: (employer, stationID) => { tick("authorizeTransport", employer.factionID, stationID);
      return employer.factionID === mining.factionID && stationID !== 50; } };
  const goods = [{ typeID: 1, category: "mineral" }, { typeID: 2, category: "ore" }, { typeID: 3, category: "salvage" }];
  const catalog = { CATEGORY: { ORE: "ore", SALVAGE: "salvage" }, PROCUREMENT_INPUT_GOODS: [goods[0], goods[2]],
    getGood: typeID => goods.find(good => good.typeID === Number(typeID)) || { typeID: Number(typeID), category: "module" },
    getTargetQuantity: () => 100, getReserveTargetQuantity: () => 40,
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }) };
  const actors = {}, flights = { wing: { flightID: "wing", family: "hauler" } };
  for (let index = 0; index < 1200; index++) {
    const actorID = `a-${index}`, kind = index % 5;
    const homeStationID = kind === 4 ? 50 : index % 2 ? 30 : 40;
    actors[actorID] = kind === 0
      ? { actorID, corporationID: defence.corporationID, homeStationID, shipTypeID: 1, doctrineID: "d", stockDrawn: true,
        stockReservationID: `${actorID}:0:d`, droneBay: [{ typeID: 5, quantity: 3 }] }
      : kind === 3 ? { actorID, corporationID: 999, homeStationID, stockDrawn: true }
        : { actorID, corporationID: kind === 2 ? industry.corporationID : defence.corporationID, homeStationID,
          stockDrawn: false, role: kind === 2 ? "hauler" : "fighter", flightID: kind === 2 ? "wing" : undefined,
          stockGeneration: 1, awaitingStockSinceMs: nowMs - index,
          fitItems: [{ typeID: 1, quantity: 1 }, { typeID: 6 + (index % 3), quantity: 2 }] };
  }
  const requirements = Array.from({ length: 40 }, (_, index) => ({ corporationID: defence.corporationID,
    stationID: index % 2 ? 30 : 40, typeID: 9 + (index % 4), remainingQuantity: index + 1,
    demandClass: index % 3 ? "replacement" : "stock", demandKind: index % 5 ? undefined : "production_input" }));
  const state = { jobs: { j1: { factionLogistics: true, status: "in_transit", factionID: mining.factionID,
    destinationStationID: 30, typeID: 6, quantity: 7 } } };
  return { state, livingState: { actors, flights }, pool, access, catalog, requirements, nowMs,
    resolveFit: actor => { tick("resolveFit", actor.actorID); return actor.fitItems ? { items: actor.fitItems } : null; } };
}

const json = targets => JSON.stringify([...targets]);

for (const forPurchase of [false, true]) {
  test(`one-shot and sliced build the same targets with the same calls in the same order (forPurchase ${forPurchase})`, async (t) => {
    const clock = { ms: 0 };
    t.mock.method(performance, "now", () => clock.ms);
    const oneShotLog = [], slicedLog = [];
    const oneShot = logistics.buildTargets({ ...mixedWorld(clock, oneShotLog), forPurchase });
    const budget = createWorkBudget({ budgetMs: 0.5 });
    const sliced = await logistics.buildTargetsAsync({ ...mixedWorld(clock, slicedLog), forPurchase }, budget);
    const { yields } = budget.finish();
    // 960 of the 1,200 pilots cost a dependency call (the no-employer fifth costs none).
    assert.ok(yields >= 900, `the sliced build yielded between nearly every pilot (${yields})`);
    assert.ok(oneShot.size > 10, "the fixture builds real targets");
    assert.equal(json(sliced), json(oneShot), "targets, rows and key order are byte-identical");
    assert.deepEqual(slicedLog, oneShotLog, "the same dependency calls in the same order");
  });
}

test("the one-shot form never yields: it returns the targets synchronously", () => {
  const clock = { ms: 0 };
  let ran = false;
  setImmediate(() => { ran = true; });
  const targets = logistics.buildTargets(mixedWorld(clock, []));
  assert.ok(targets instanceof Map, "a Map, not a promise");
  assert.equal(ran, false, "no event-loop turn was taken during the build");
});

test("between slices: removed and replaced pilots are skipped, new ones wait, arrived stock is read at the end", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const world = mixedWorld(clock, []);
  const key = `${mining.factionID}:30:1`;            // target key: faction:station:type
  const stockKey = `${mining.factionID}:1:30`;       // fixture stock key: faction:type:station
  const before = logistics.buildTargets(mixedWorld({ ms: 0 }, []));
  assert.ok(before.get(key).shortfall > 0, "before the stock arrives, station 30 is short of type 1");
  let mutated = false;
  // Every unit costs 1 ms against a 0.5 ms budget, so every pause yields. Yield 500 falls
  // inside the actor walk (one reserve base, then a-0, a-1, ...): a-1001..a-1005 are not walked yet.
  const budget = createWorkBudget({ budgetMs: 0.5, onYield: ({ yields }) => {
    if (mutated || yields < 500) return;
    mutated = true;
    // Mid-walk, as an LU tick could: a not-yet-walked pilot retires, another is
    // replaced by a new object under the same ID, a new pilot is hired, and a
    // delivery lands enough type 1 at station 30 to cover every need there.
    delete world.livingState.actors["a-1001"];
    world.livingState.actors["a-1003"] = { ...world.livingState.actors["a-1003"] };
    world.livingState.actors["a-new"] = { ...world.livingState.actors["a-1005"], actorID: "a-new" };
    world.pool.stock.set(stockKey, 1e9);
  } });
  const sliced = await logistics.buildTargetsAsync(world, budget);
  assert.equal(mutated, true);
  // Expected: a one-shot build over the snapshot minus the removed and replaced pilots,
  // with the stock as it stands after the change.
  const expectedWorld = mixedWorld({ ms: 0 }, []);
  delete expectedWorld.livingState.actors["a-1001"];
  delete expectedWorld.livingState.actors["a-1003"];
  expectedWorld.pool.stock.set(stockKey, 1e9);
  assert.equal(json(sliced), json(logistics.buildTargets(expectedWorld)));
  assert.equal(sliced.get(key).shortfall, 0, "no haul or buy for stock that arrived during the walk");
  assert.deepEqual(logistics.buildOpportunities({ targets: new Map([[key, sliced.get(key)]]), pool: world.pool,
    access: { ...world.access, stations: () => [] }, catalog: world.catalog, routePlanner: {}, nowMs }), [],
  "and no freight opportunity is offered for it");
  // The next pulse walks the world as it is now, the new pilot included.
  assert.equal(json(await logistics.buildTargetsAsync(world, createWorkBudget({ budgetMs: 0.5 }))),
    json(logistics.buildTargets(world)));
});
