"use strict";
require("./helpers/testEnv")();
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const test = require("node:test");
const assert = require("node:assert/strict");
const { settleDeposit, purchase } = require("../src/_secondary/pirateEconomy");
const { createPirateMining } = require("../src/_secondary/pirateMining");

// internal-docs/DECISIONS-queue-20261002.md, owner 3 October 2026, #254/#264
// items 9 and 11: refine all mined ore; income requires real mineral market
// orders. Even ore above planning targets stays in finite custody without ISK.

function economyFixture() {
  const account = { cashISK: 0 }, receipts = new Set();
  let stock = 0, checkpoints = 0, refuse = false;
  const failures = [];
  const d = { reportFailure: (...row) => failures.push(row), employer: id => id === 10 ? { pirate: true, factionID: 20 } : null,
    account: () => account, good: () => ({ priceAnchor: 5 }), canRetain: () => true,
    checkpoint: () => { checkpoints++; }, available: () => stock,
    pendingAccounts: () => account.piratePurchase ? [account] : [],
    credit(receipt) {
      if (refuse) return { success: false };
      if (!receipts.has(receipt.token)) {
        receipts.add(receipt.token); stock += receipt.items[0].quantity;
      }
      return { success: true };
    } };
  return { account, d, failures, get stock() { return stock; }, get checkpoints() { return checkpoints; },
    refuse(value) { refuse = value; } };
}

test("pirate ore enters refining custody once without minting sale cash", () => {
  const f = economyFixture(), deposit = { depositID: "ore1", status: "pending", ore: [{ typeID: 1, quantity: 100 }] };
  assert.equal(settleDeposit(deposit, 10, 1, f.d), true);
  assert.equal(f.account.cashISK, 0);
  assert.equal(f.stock, 100);
  assert.deepEqual(deposit.pirateOreSettlement.soldItems, []);
  assert.deepEqual(deposit.outputs, []);
  settleDeposit(JSON.parse(JSON.stringify(deposit)), 10, 2, f.d);
  assert.equal(f.account.cashISK, 0);
  assert.equal(f.stock, 100);
  assert.equal(f.checkpoints, 2);
  assert.equal(settleDeposit({ ...deposit, status: "pending" }, 99, 3, f.d), false);
});

test("pirate cash alone cannot buy from an absent supplier", () => {
  const f = economyFixture();
  f.account.cashISK = 17;
  const target = { corporationID: 10, stationID: 100, typeID: 2, quantity: 100 };
  purchase([target], 1, f.d);
  assert.equal(f.stock, 0);
  assert.equal(f.account.cashISK, 17);
  assert.equal(f.account.spentISK || 0, 0);
  purchase([target], 2, f.d);
  assert.equal(f.stock, 0);
});

test("an absent supplier cannot refill a large pirate shortage", () => {
  const f = economyFixture();
  f.account.cashISK = 1e9;
  f.d.available = () => 0;
  purchase(Array.from({ length: 5000 }, (_, i) =>
    ({ corporationID: 10, stationID: 100, typeID: i + 1, quantity: 1 })), 1, f.d);
  assert.equal(f.checkpoints, 0);
  assert.equal(f.account.piratePurchaseSequence, undefined);
  assert.equal(f.stock, 0);
});

test("a paid purchase survives a failed delivery and replay without paying twice", () => {
  const f = economyFixture();
  f.account.cashISK = 20;
  const target = { corporationID: 10, stationID: 100, typeID: 2, quantity: 4 };
  f.account.cashISK = 0;
  f.account.spentISK = 20;
  f.account.piratePurchase = { ...target, token: "old-paid-order", items: [{ typeID: 2, quantity: 4 }] };
  f.refuse(true);
  purchase([target], 1, f.d);
  assert.match(f.failures[0][2].message, /CREDIT_FAILED/);
  assert.equal(f.account.cashISK, 0);
  const pending = JSON.parse(JSON.stringify(f.account.piratePurchase));
  f.refuse(false);
  f.d.credit(pending); // Crash after stock commit, before the receipt was cleared.
  purchase([target], 2, f.d);
  assert.equal(f.stock, 4);
  assert.equal(f.account.spentISK, 20);
  assert.equal(f.account.piratePurchase, undefined);
});

test("a failed cash checkpoint is retried before delivering the pending purchase", () => {
  const f = economyFixture();
  f.account.cashISK = 20;
  const save = f.d.checkpoint;
  f.account.cashISK = 0;
  f.account.spentISK = 20;
  f.account.piratePurchase = { corporationID: 10, stationID: 100,
    token: "old-paid-order", items: [{ typeID: 2, quantity: 4 }] };
  f.d.checkpoint = () => { throw new Error("disk unavailable"); };
  const target = { corporationID: 10, stationID: 100, typeID: 2, quantity: 4 };
  purchase([target], 1, f.d);
  purchase([target], 2, f.d);
  assert.equal(f.failures.length, 2);
  assert.ok(f.failures.every(row => row[2].message === "disk unavailable"));
  assert.equal(f.stock, 0);
  f.d.checkpoint = save;
  purchase([target], 3, f.d);
  assert.equal(f.stock, 4);
  assert.equal(f.account.cashISK, 0);
  assert.equal(f.account.spentISK, 20);
});

function miningFixture() {
  const flights = {};
  for (let i = 0; i < 4; i++) flights[`m${i}`] = { flightID: `m${i}`, family: "miner", rung: i % 2 + 3,
    homeCorporationID: 10, currentSystemID: 1, phase: "docked", operationalBaseStationID: 100,
    pirateMining: { resource: i === 3 ? "moon" : "ore" } };
  flights.escort = { flightID: "escort", family: "escort", pirateMiningEscort: true,
    homeCorporationID: 10, currentSystemID: 1, phase: "docked", operationalBaseStationID: 100 };
  let areas = 0, sites = 0;
  const d = { state: () => ({ flights }), mark() {}, holdUnits: () => 0, supplied: () => true,
    destinations(_miner, moon) { areas++; return (moon ? [5] : [2, 3, 4]).map(systemID => ({ systemID, systemIDs: [1, systemID] })); },
    site(systemID, _moon, _typeID, selection) {
      const site = { systemID, anchorID: systemID * 100 };
      if (!selection.pass.canUse(site, selection.miner)) { selection.reason = "occupied"; return null; }
      sites++; return site;
    },
    journeys: { assign(id, input) { flights[id].missionJourney = { ...input, status: "outbound" }; return { success: true }; } } };
  return { flights, d, dispatch: createPirateMining(d), get areas() { return areas; }, get sites() { return sites; } };
}

test("mining reserves separate sites and one quarter travels with an escort", () => {
  const f = miningFixture();
  for (let i = 0; i < 5000; i++) f.flights[`background${i}`] = {
    flightID: `background${i}`, family: "hauler", phase: "docked" };
  f.dispatch(1);
  const miners = Object.values(f.flights).filter(flight => flight.family === "miner");
  assert.deepEqual(miners.map(flight => flight.lowsecExpedition.site.systemID), [2, 3, 4, 5]);
  assert.equal(miners.filter(flight => flight.lowsecExpedition.escortFlightID).length, 1);
  assert.equal(f.flights.escort.missionJourney.ownerID, miners[3].missionJourney.ownerID);
  f.dispatch(16000);
  assert.equal(f.sites, 4);
  assert.equal(f.areas, 2, "one path tree per corporation and resource assignment");
});

test("moon miners wait for escorts; occupied sites and pending deliveries cannot be reused", () => {
  const f = miningFixture();
  delete f.flights.escort;
  f.flights.busy = { family: "miner", currentSystemID: 2, phase: "mining",
    miningManifest: { systemID: 2, beltID: 200, resourceFamily: "ore" } };
  f.flights.m0.miningManifest = { depositStatus: "pending" };
  f.dispatch(1);
  assert.equal(f.flights.m0.missionJourney, undefined);
  assert.equal(f.flights.m3.missionJourney, undefined);
  assert.deepEqual([f.flights.m1, f.flights.m2].map(f => f.lowsecExpedition.site.systemID), [3, 4]);
});

test("settled pirate manifests release journey custody before a new mining claim", () => {
  for (const status of ["delivered", "credited", "empty", "lost"]) {
    const f = miningFixture(), miner = f.flights.m0;
    miner.actorIDs = ["real-miner"];
    miner.miningManifest = { depositStatus: status, depositID: "previous-receipt" };
    const assign = f.d.journeys.assign;
    f.d.journeys.assign = (id, spec) => {
      if (!require("../src/space/npc/ambientTraffic/livingFlightAssignments").unreserved(f.flights[id])) {
        return { success: false, errorMsg: "FLIGHT_RESERVED" };
      }
      return assign(id, spec);
    };
    f.dispatch(100);
    assert.ok(miner.missionJourney, status);
    assert.equal(miner.miningManifest, null);
    assert.equal(miner.pirateMining.lastError, null);
  }
});

test("a failed pirate journey claim preserves settled history and cargo still aboard stays reserved", () => {
  const f = miningFixture(), miner = f.flights.m0;
  const manifest = { depositStatus: "delivered", depositID: "previous-receipt" };
  miner.miningManifest = manifest;
  f.d.journeys.assign = () => ({ success: false, errorMsg: "FLIGHT_RESERVED" });
  f.dispatch(100);
  assert.equal(miner.miningManifest, manifest);
  assert.equal(miner.pirateMining.lastError, "FLIGHT_RESERVED");
  assert.equal(miner.lowsecExpedition, undefined);
  f.d.holdUnits = () => 1;
  f.d.journeys.assign = () => { throw new Error("held cargo lost custody"); };
  f.dispatch(200);
  assert.equal(miner.miningManifest, manifest);
});

test("a pirate journey claim that throws keeps the settled history and the error", () => {
  const f = miningFixture(), miner = f.flights.m0;
  const manifest = { depositStatus: "delivered", depositID: "previous-receipt" };
  miner.miningManifest = manifest;
  for (const id of ["m1", "m2", "m3", "escort"]) delete f.flights[id];
  f.d.journeys.assign = () => { throw new Error("journey store down"); };
  assert.throws(() => f.dispatch(100), /journey store down/);
  assert.equal(miner.miningManifest, manifest);
});

const { createMaterialAllocator } = require("../src/_secondary/pirateFactoryMaterials");
const refining = require("../src/space/npc/ambientTraffic/livingEconomyReprocessing");
const TRIT = 34, PYER = 35, ORE = 1230;

for (const typeID of [19, 17466, 17467]) {
  test(`Spodumain grade ${typeID} retains both below-target and excess arrivals for refining`, () => {
    const m = materialFixture({ requests: [] });
    const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
    const good = catalog.getGood(typeID);
    m.d.catalog = catalog; m.d.good = catalog.getGood; m.d.oreGoods = [good];
    m.d.stations = m.d.stations.map(station => ({ ...station, factionID: 500010, reprocessingEfficiency: 0.5 }));
    m.d.reprocessing = { getReprocessingProfile: id => id === typeID ? good.oreReserveYield : null,
      getTypeMaterials: id => id === typeID ? good.oreReserveYield.materials : [] };
    const target = catalog.getReserveTargetQuantity(m.d.stations[0], good);
    for (const station of m.d.stations) for (const mineral of catalog.PROCUREMENT_INPUT_GOODS.filter(catalog.isMineralGood)) {
      m.stocks.set(`${station.stationID}:${mineral.typeID}`, catalog.getReserveTargetQuantity(station, mineral));
    }
    m.stocks.set(`100:${typeID}`, target - 300); m.stocks.set(`200:${typeID}`, target);
    m.build();
    const deposit = { ...m.deposit("rare-below-floor", 200), ore: [{ typeID, quantity: 200 }] };
    settleDeposit(deposit, 10, 1, m.d);
    assert.equal(deposit.pirateOreSettlement.soldItems.length, 0);
    assert.equal(m.f.account.cashISK, 0);
    assert.equal(m.stocks.get(`100:${typeID}`), target - 100);
    m.build();
    const excess = { ...m.deposit("rare-excess", 300), ore: [{ typeID, quantity: 300 }] };
    settleDeposit(excess, 10, 2, m.d);
    assert.equal(m.stocks.get(`100:${typeID}`), target + 200);
    assert.equal(excess.pirateOreSettlement.keptItems[0].quantity, 300);
    assert.deepEqual(excess.pirateOreSettlement.soldItems, []);
    assert.equal(m.f.account.cashISK, 0);
    settleDeposit(structuredClone(excess), 10, 3, m.d);
    assert.equal(m.stocks.get(`100:${typeID}`), target + 200, "replay cannot duplicate retained ore");
    assert.equal(m.f.account.cashISK, 0, "replay cannot mint sale cash");
  });
}
function materialFixture(state = {}) {
  const f = economyFixture();
  const stocks = new Map(), operations = new Map();
  let reads = 0, requirementReads = 0;
  const stations = [100, 200].map(stationID => ({ stationID, corporationID: 10, factionResourceAccess: true }));
  const catalog = { CATEGORY: { ORE: "ore" }, PROCUREMENT_INPUT_GOODS: [],
    getGood: id => ({ typeID: id, name: String(id), priceAnchor: 5 }),
    isMineralGood: good => [TRIT, PYER].includes(good?.typeID), getTargetQuantity: () => 0 };
  const reprocessing = { getReprocessingProfile: id => id === ORE ? { portionSize: 100 } : null,
    getTypeMaterials: id => id === ORE ? [{ materialTypeID: TRIT, quantity: 400 }, { materialTypeID: PYER, quantity: 100 }] : [] };
  const request = { corporationID: 10, stationID: 200, typeID: TRIT, remainingQuantity: 800, demandKind: "production_input", demandClass: "stock" };
  const d = { ...f.d, catalog, reprocessing, efficiency: () => 0.5, stations, oreGoods: [{ typeID: ORE }],
    requirements: () => { requirementReads++; return state.requests || [request]; },
    available: (_faction, type, station) => { reads++; return stocks.get(`${station}:${type}`) || 0; },
    receipt: plan => { const op = operations.get(plan.token); return op ? { ...op, status: "credited" } : null; } };
  d.credit = receipt => {
    const previous = operations.get(receipt.token);
    if (previous) assert.deepEqual(previous, receipt);
    else {
      operations.set(receipt.token, structuredClone(receipt));
      for (const item of receipt.items) stocks.set(`${receipt.stationID}:${item.typeID}`, (stocks.get(`${receipt.stationID}:${item.typeID}`) || 0) + item.quantity);
    }
    return { success: true };
  };
  const build = () => d.keep = createMaterialAllocator(state, d);
  const deposit = (id, quantity = 1000) => ({ depositID: id, destinationStationID: 100, status: "pending", ore: [{ typeID: ORE, quantity }] });
  return { f, d, state, stocks, operations, request, build, deposit, get reads() { return reads; }, get requirementReads() { return requirementReads; } };
}

test("pirate arrivals retain all ore before and after reserve and factory needs are covered", () => {
  const m = materialFixture({ requests: [] });
  m.d.catalog.PROCUREMENT_INPUT_GOODS = [{ typeID: TRIT }];
  m.d.catalog.getTargetQuantity = (station, good) => good.typeID === TRIT ? 400 : 0;
  m.build();
  settleDeposit(m.deposit("reserve-first", 300), 10, 1, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 300, "the two bases still need their 800-unit reserve");
  assert.equal(m.f.account.cashISK, 0);
  settleDeposit(m.deposit("reserve-excess", 200), 10, 2, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 500);
  assert.equal(m.f.account.cashISK, 0);
  m.state.requests = [m.request]; m.build();
  settleDeposit(m.deposit("reserve-plus-factory", 500), 10, 3, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 1000, "all three mined parcels remain at their landing dock");
  assert.equal(m.f.account.cashISK, 0);
});

test("raw ore and freight cover legacy planning shelves while excess arrivals remain in custody", () => {
  const m = materialFixture({ requests: [] });
  m.d.catalog.getGood = typeID => ({ typeID, category: typeID === ORE ? "ore" : "mineral" });
  m.d.catalog.getTargetQuantity = (_station, good) => good.typeID === ORE ? 2000 : 0;
  m.stocks.set(`100:${ORE}`, 4000);
  m.build();
  assert.deepEqual(m.d.keep.shortfalls(), []);
  settleDeposit(m.deposit("raw-shelf-excess"), 10, 1, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 5000);
  assert.equal(m.f.account.cashISK, 0);
  m.stocks.set(`100:${ORE}`, 2000);
  m.state.jobs = { haul: { factionLogistics: true, status: "in_transit",
    destinationStationID: 200, typeID: ORE, quantity: 2000 } };
  m.build();
  assert.deepEqual(m.d.keep.shortfalls(), [], "raw cargo in flight covers the shelf exactly once");
  m.state.jobs.haul.status = "lost";
  m.build();
  assert.deepEqual(m.d.keep.shortfalls(), [{ factionID: 20, oreTypeID: ORE, shortfall: 2000, factoryShortfall: 0 }],
    "lost cargo releases its promised coverage on the next pass");
});

test("a pirate stock shortage launches an escorted supply trip and leaves the moon share intact", () => {
  const f = miningFixture();
  f.flights.supplyEscort = { ...f.flights.escort, flightID: "supplyEscort", pirateMiningEscort: false };
  f.d.supplyTargets = () => new Map([[10, [{ systemID: 6, systemIDs: [1, 6], typeID: 19,
    requestedUnits: 100, proactive: true }]]]);
  f.d.site = (id, moon, typeID) => ({ systemID: id, anchorID: id * 100, typeID: typeID || 0 });
  f.dispatch(1);
  assert.equal(f.flights.m0.lowsecExpedition.site.systemID, 6);
  assert.equal(f.flights.m0.lowsecExpedition.typeID, 19);
  assert.equal(f.flights.m0.lowsecExpedition.escortFlightID, "supplyEscort");
  assert.equal(f.flights.m3.lowsecExpedition.escortFlightID, "escort");
  assert.equal(Object.values(f.flights).filter(row => row.family === "miner" && row.lowsecExpedition?.proactive).length, 1);
});

test("full pirate targets retain ore without automatic cash and launch no proactive supply expedition", () => {
  const m = materialFixture({ requests: [] });
  m.d.catalog.PROCUREMENT_INPUT_GOODS = [{ typeID: TRIT }];
  m.d.catalog.getTargetQuantity = () => 400;
  for (const station of [100, 200]) m.stocks.set(`${station}:${TRIT}`, 400);
  m.build();
  assert.deepEqual(m.d.keep.shortfalls(), []);
  settleDeposit(m.deposit("full-reserves"), 10, 1, m.d);
  // Owner decision #254/#264, 3 October 2026: refine all ore, no raw cash-out.
  assert.equal(m.f.account.cashISK, 0);
  assert.equal(m.stocks.get(`100:${ORE}`), 1000);
  const f = miningFixture(); f.d.supplyTargets = () => new Map();
  f.dispatch(1);
  assert.ok(Object.values(f.flights).every(row => !row.lowsecExpedition?.proactive));
});

// internal-docs/DECISIONS-queue-20261002.md, #254/#264 items 5, 6 and 9,
// owner 3 October 2026: factories can spend strategic minerals freely, current
// reserve views count refined minerals, and raw ore has no standing floor.
test("pirates share empire targets and factories can spend minerals below their reserve", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const lendable = require("../src/space/npc/ambientTraffic/livingLendableStock");
  const station = { corporationID: 1000127, factionResourceAccess: true,
    demand: { low_mineral: 0.1, high_mineral: 0.1, ore: 0.1, raw_ice: 0.1 } };
  const expected = new Map([[34, 200000], [35, 100000], [36, 40000], [37, 16000],
    [38, 4000], [39, 1600], [40, 800], [1230, 2000000], [1228, 1000000],
    [1224, 500000], [18, 400000], [1227, 250000], [20, 150000], [16265, 2000]]);
  for (const [typeID, quantity] of expected) {
    const good = catalog.getGood(typeID);
    assert.equal(catalog.getTargetQuantity(station, good), quantity * 0.1, good.name);
    assert.equal(lendable.keepTarget(station, typeID), quantity, good.name);
    assert.equal(lendable.keepTarget(station, typeID, catalog, lendable.REQUEST_CLASS.FACTORY),
      catalog.isMineralGood(good) ? 0 : Math.ceil(quantity / 4), "strategic minerals remain available to factories");
    assert.equal(lendable.keepTarget({ ...station, corporationID: 98190101 }, typeID), quantity);
  }
  for (const good of catalog.TRADE_GOODS.filter(g => catalog.isMiningResourceGood(g))) {
    assert.equal(catalog.getReserveTargetQuantity(station, good),
      Math.max(good.targetQuantity, catalog.getTargetQuantity(station, good)), good.name);
  }
  const trit = catalog.getGood(TRIT);
  assert.equal(catalog.getReserveTargetQuantity({ ...station, demand: { low_mineral: 2 } }, trit), 400000);
  const current = { ...station, mineralReserveRevision: 1, mineralReserveTargets: { [TRIT]: 12345 } };
  assert.equal(catalog.getReserveTargetQuantity(current, trit), 12345);
  assert.equal(lendable.keepTarget(current, TRIT, catalog, lendable.REQUEST_CLASS.FACTORY), 0);
  for (const good of catalog.TRADE_GOODS.filter(g => g.category === catalog.CATEGORY.ORE)) {
    assert.equal(catalog.getTargetQuantity(current, good), 0, good.name);
    assert.equal(lendable.keepTarget(current, good.typeID), 0, good.name);
  }
});

for (const typeID of [ORE, 16265]) {
  test(`raw shelf ${typeID} adds open input demand without cashing out excess arrivals`, () => {
    const m = materialFixture({ requests: [] });
    const raw = { typeID, category: typeID === ORE ? "ore" : "raw_ice", targetQuantity: 2000 };
    m.d.catalog.TRADE_GOODS = [raw];
    m.d.catalog.PROCUREMENT_INPUT_GOODS = [raw];
    m.d.catalog.isMiningResourceGood = good => ["ore", "raw_ice"].includes(good.category);
    m.d.catalog.getGood = id => id === typeID ? raw : { typeID: id };
    m.d.catalog.getTargetQuantity = (_station, good) => good.typeID === typeID ? 2000 : 0;
    m.state.requests = [{ ...m.request, typeID, remainingQuantity: 300 }];
    m.stocks.set(`100:${typeID}`, 2000);
    m.stocks.set(`200:${typeID}`, 2000);
    m.build();
    const deposit = { ...m.deposit("raw-plus-input", 500), ore: [{ typeID, quantity: 500 }] };
    assert.deepEqual(m.d.keep(deposit, 10, 100), [{ typeID, quantity: 300 }], "planning consumes only the finite open input");
    settleDeposit(deposit, 10, 1, m.d);
    assert.equal(m.stocks.get(`100:${typeID}`), 2500, "planning limits do not destroy or sell the remaining mined ore");
    assert.equal(m.f.account.cashISK, 0);
    m.stocks.set(`200:${typeID}`, 0); m.state.requests = []; m.build();
    const next = { ...m.deposit("below-raw-floor", 500), ore: [{ typeID, quantity: 500 }] };
    settleDeposit(next, 10, 2, m.d);
    assert.equal(next.pirateOreSettlement.soldItems.length, 0);
  });
}

test("proactive ore selection uses only its faction's admitted corridor and shares one path tree", () => {
  const { createMiningSupply } = require("../src/_secondary/pirateMiningSupply");
  let pathTrees = 0, shortageReads = 0;
  const select = createMiningSupply({
    shortfalls: () => { shortageReads++; return [{ factionID: 500020, mineralTypeID: TRIT, shortfall: 800, factoryShortfall: 0 }]; },
    corridor: () => ({ homeSystemIDs: [1], admitted: [{ systemID: 6 }] }),
    ores: [{ typeID: 19, priceAnchor: 5 }], spawnable: () => true,
    hasSource: () => true,
    portion: () => ({ portionSize: 100, perPortion: new Map([[TRIT, 400]]) }),
    systems: () => [999, 6], // 999 is reachable, but unadmitted.
    paths: () => { pathTrees++; return new Map([[6, [1, 6]], [999, [1, 999]]]); },
  });
  const miners = Array.from({ length: 5000 }, () => ({ family: "hauler" }));
  for (let i = 0; i < 3; i++) miners.push({ pirateMining: { resource: "ore" },
    homeFactionID: 500020, homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100 });
  const targets = select(miners).get("10:1");
  assert.deepEqual(targets, [{ systemID: 6, systemIDs: [1, 6], typeID: 19, requestedUnits: 200,
    proactive: true, requiresEscort: true }]);
  assert.equal(pathTrees, 1); assert.equal(shortageReads, 1);
});

test("a supply pass reads the refining workforce once per station and shares ore intelligence across factions", () => {
  const { createMiningSupply } = require("../src/_secondary/pirateMiningSupply");
  let workforceReads = 0, portions = 0, intelligenceReads = 0;
  const select = createMiningSupply({
    shortfalls: () => [500010, 500020].flatMap(factionID => [TRIT, PYER].map(mineralTypeID => ({ factionID, mineralTypeID, shortfall: 800, factoryShortfall: 0 }))),
    corridor: () => ({ homeSystemIDs: [1], admitted: [{ systemID: 6 }] }),
    ores: [{ typeID: 19, priceAnchor: 5 }], spawnable: () => true,
    hasSource: () => true,
    efficiency: () => { workforceReads += 5000; return 0.5; },
    portion: (_id, _station, yieldRate) => { portions++; return { portionSize: 100, perPortion: new Map([[TRIT, 400 * yieldRate], [PYER, 100 * yieldRate]]) }; },
    systems: () => { intelligenceReads++; return [6]; }, paths: () => new Map([[6, [1, 6]]]),
  });
  const miners = [500010, 500020].map((homeFactionID, index) => ({ pirateMining: { resource: "ore" },
    homeFactionID, homeCorporationID: index + 10, currentSystemID: 1, operationalBaseStationID: index + 100 }));
  assert.equal(select(miners).size, 2);
  assert.equal(workforceReads, 10000); assert.equal(portions, 2); assert.equal(intelligenceReads, 1);
  select(miners);
  assert.equal(workforceReads, 20000, "the next operation observes current workforce and yield");
});

test("unreachable large raw targets produce no trips and do not hide a reachable mineral source", () => {
  const { createMiningSupply } = require("../src/_secondary/pirateMiningSupply");
  let pathTrees = 0, lookups = 0;
  const select = createMiningSupply({
    shortfalls: () => [{ factionID: 20, oreTypeID: ORE, shortfall: 2000000, factoryShortfall: 0 },
      { factionID: 20, mineralTypeID: TRIT, shortfall: 200000, factoryShortfall: 0 }],
    corridor: () => ({ homeSystemIDs: [1], admitted: [{ systemID: 6 }] }),
    ores: [{ typeID: ORE, priceAnchor: 10 }, { typeID: 19, priceAnchor: 100 }], spawnable: () => true,
    hasSource: () => true,
    portion: () => ({ portionSize: 100, perPortion: new Map([[TRIT, 400]]) }),
    systems: typeID => { lookups++; return typeID === ORE ? [999] : [6]; },
    paths: () => { pathTrees++; return new Map([[6, [1, 6]]]); },
  });
  const miners = [{ pirateMining: { resource: "ore" }, homeFactionID: 20,
    homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100 }];
  for (let pulse = 0; pulse < 100; pulse++) {
    const targets = select(miners, pulse * 60000).get("10:1");
    assert.equal(targets.length, 1); assert.equal(targets[0].typeID, 19);
  }
  assert.equal(pathTrees, 100); assert.equal(lookups, 200);
});

test("empty supply passes read no world stock, and the origin budget rotates behind factory demand", () => {
  const { createMiningSupply, MAX_ORIGINS_PER_PASS } = require("../src/_secondary/pirateMiningSupply");
  let reads = 0, paths = 0;
  const select = createMiningSupply({
    shortfalls: () => { reads++; return [20, 21].map(factionID => ({ factionID, mineralTypeID: TRIT,
      shortfall: 800, factoryShortfall: factionID === 21 ? 800 : 0 })); },
    corridor: () => ({ homeSystemIDs: [1], admitted: [{ systemID: 6 }] }),
    ores: [{ typeID: 19 }], spawnable: () => true,
    hasSource: () => true,
    portion: () => ({ portionSize: 100, perPortion: new Map([[TRIT, 400]]) }),
    systems: () => [6], paths: () => { paths++; return new Map([[6, [1, 6]]]); },
  });
  assert.equal(select([]).size, 0); assert.equal(reads, 0);
  const miners = Array.from({ length: 40 }, (_, i) => ({ pirateMining: { resource: "ore" },
    homeFactionID: 20, homeCorporationID: 10, currentSystemID: i + 1, operationalBaseStationID: 100 }));
  miners.push({ ...miners[0], homeFactionID: 21, homeCorporationID: 11 });
  const first = select(miners, 0);
  assert.equal(first.size, MAX_ORIGINS_PER_PASS); assert.equal(paths, MAX_ORIGINS_PER_PASS);
  assert.ok(first.has("11:1"), "factory demand stays ahead of rotating proactive origins");
  const later = select(miners, 30 * 60_000);
  assert.ok(later.has("10:40")); assert.ok(later.has("11:1"));
});

test("supply dispatch uses existing escorts without trip caps, with factory demand first", () => {
  const f = miningFixture();
  delete f.flights.m3; delete f.flights.escort;
  const demand = { ...f.flights.m0, flightID: "demand", homeFactionID: 21, homeCorporationID: 11 };
  const third = { ...f.flights.m0, flightID: "third", homeFactionID: 22, homeCorporationID: 12 };
  Object.values(f.flights).forEach(row => { row.homeFactionID = 20; });
  f.flights.demand = demand; f.flights.third = third;
  for (const factionID of [20, 21, 22]) f.flights[`escort-${factionID}`] = {
    ...f.flights.m0, flightID: `escort-${factionID}`, family: "escort", pirateMining: undefined, homeFactionID: factionID };
  f.d.supplyTargets = () => new Map([
    [10, [6, 7, 8].map(systemID => ({ systemID, systemIDs: [1, systemID], typeID: 19, proactive: true }))],
    [11, [{ systemID: 9, systemIDs: [1, 9], typeID: 19, proactive: false }]],
    [12, [{ systemID: 10, systemIDs: [1, 10], typeID: 19, proactive: true }]],
  ]);
  f.dispatch(1);
  assert.ok(demand.lowsecExpedition?.supply, "factory demand uses the first dispatch slot");
  const operations = Object.values(f.flights).filter(row => row.family === "miner").map(row => row.lowsecExpedition);
  // Owner decision, 14 Oct 2026: no trip caps; each of the three available escorts may leave.
  assert.equal(operations.filter(op => op?.supply).length, 3, "one trip per existing supplied escort");
  assert.equal(operations.filter(op => op?.proactive && op.factionID === 20).length, 1);
  // Owner decision, 14 Oct 2026: no two-start cap; the third faction's eligible crew also leaves.
  assert.ok(third.lowsecExpedition?.supply, "the third faction has its own escort and free site");
  const saved = JSON.parse(JSON.stringify(f.flights));
  saved.spare = { ...saved.m0, flightID: "spare", phase: "docked", lowsecExpedition: undefined, missionJourney: undefined };
  saved.extraEscort = { ...saved["escort-20"], flightID: "extraEscort", phase: "docked", lowsecExpedition: undefined, missionJourney: undefined };
  const restarted = createPirateMining({ ...f.d, state: () => ({ flights: saved }),
    journeys: { assign(id, input) { saved[id].missionJourney = { ...input, status: "outbound" }; return { success: true }; } } });
  restarted(60_001);
  // Owner decision, 14 October 2026: no trip caps; restart still requires the existing spare escort.
  assert.equal(Object.values(saved).filter(row => row.family === "miner" && row.lowsecExpedition?.proactive && row.homeFactionID === 20).length, 2);
});

test("reserve input planning is bounded, rotates docks, and leaves empire stations out", () => {
  const { addReserveInputs, MAX_STATIONS_PER_PULSE } = require("../src/_secondary/pirateReserveInputs");
  const m = materialFixture({ requests: [] });
  m.d.catalog.PROCUREMENT_INPUT_GOODS = [m.d.catalog.getGood(TRIT)];
  m.d.catalog.getTargetQuantity = () => 400;
  const stations = Array.from({ length: 20 }, (_, i) => ({ stationID: i + 100, corporationID: 10, factionResourceAccess: true }));
  stations.push({ stationID: 1000, corporationID: 99, factionResourceAccess: true });
  const d = { stations, employer: m.d.employer, catalog: m.d.catalog, requirements: [],
    available: m.d.available, nowMs: 0 };
  const first = addReserveInputs({ rows: [] }, {}, d);
  assert.equal(first.rows.length, MAX_STATIONS_PER_PULSE);
  assert.equal(m.reads, MAX_STATIONS_PER_PULSE, "one stock read per selected dock and mineral");
  const next = addReserveInputs({ rows: [] }, {}, { ...d, nowMs: 4 * 60_000 });
  assert.ok(next.rows.some(row => row.stationID === 119), "rotation reaches docks outside the first budget");
  assert.ok(next.rows.every(row => row.corporationID === 10));
  const net = addReserveInputs({ rows: [] }, { jobs: { arriving: { factionLogistics: true, status: "in_transit",
    destinationStationID: 100, typeID: TRIT, quantity: 100 } } }, { ...d, stations: stations.slice(0, 1),
    requirements: [{ stationID: 100, typeID: TRIT, remainingQuantity: 100 }], available: () => 300 });
  assert.equal(net.rows[0].missingQuantity, 100, "inbound and local stock cover the job before the reserve");
});

test("factory planning spends its finite budget once while settlement retains the whole landing parcel", () => {
  const m = materialFixture(); m.build();
  const deposit = m.deposit("factory");
  assert.deepEqual(m.d.keep(deposit, 10, 100), [{ typeID: ORE, quantity: 400 }]);
  assert.deepEqual(m.d.keep(m.deposit("extra-plan"), 10, 100), [], "the same factory need cannot be allocated twice");
  settleDeposit(deposit, 10, 10, m.d);
  assert.deepEqual(deposit.pirateOreSettlement.keptItems, [{ typeID: ORE, quantity: 1000 }]);
  assert.equal(m.stocks.get(`100:${ORE}`), 1000);
  assert.equal(m.stocks.get(`200:${ORE}`), undefined, "no teleport to the factory");
  assert.equal(m.f.account.cashISK, 0);
  settleDeposit(m.deposit("extra"), 10, 11, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 2000);
  assert.equal(m.f.account.cashISK, 0);
});

// The hold-and-haul and independent retry rules are documented in
// docs/LIVING-ECONOMY-PERSISTENCE.md (Pirate factory inputs).
test("a verified non-base arrival holds all ore for haul without sale or ordinary stock", () => {
  const m = materialFixture(); m.build();
  const deposit = { ...m.deposit("dropoff"), arrivalStationID: 100 };
  const held = new Map();
  m.d.canRetain = () => false;
  m.d.keep = () => { throw new Error("non-base arrival consumed the factory budget"); };
  m.d.credit = () => { throw new Error("ordinary base authorization was bypassed"); };
  m.d.hold = receipt => { held.set(receipt.token, structuredClone(receipt)); return { success: true }; };
  settleDeposit(deposit, 10, 10, m.d);
  assert.equal(deposit.status, "delivered");
  assert.equal(deposit.settlement, "pirate-ore-held-for-haul");
  assert.deepEqual(deposit.pirateOreSettlement.keptItems, [{ typeID: ORE, quantity: 1000 }]);
  assert.equal(held.size, 1);
  assert.equal(m.f.account.cashISK, 0);
  assert.equal(m.stocks.size, 0);
  settleDeposit(structuredClone(deposit), 10, 11, m.d);
  assert.equal(held.size, 1);
  assert.equal(m.f.account.cashISK, 0);
});

test("an unverified non-base berth stays pending and never sells its ore", () => {
  const m = materialFixture(); m.build();
  m.d.canRetain = () => false;
  m.d.hold = () => { throw new Error("unverified ore entered custody"); };
  const deposit = m.deposit("unknown-berth");
  assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /BERTH_UNVERIFIED/);
  assert.equal(deposit.status, "pending");
  assert.equal(m.f.account.cashISK, 0);
  assert.equal(m.stocks.size, 0);
});

test("a frozen refining parcel preserves credited custody or holds its uncredited portion after base revocation", () => {
  for (const committed of [false, true]) {
    const m = materialFixture(); m.build();
    const deposit = { ...m.deposit(`old-${committed}`), arrivalStationID: 100 };
    const save = m.d.checkpoint;
    let fences = 0, held = 0;
    m.d.checkpoint = () => { if (++fences === (committed ? 2 : 1)) throw new Error("disk failed"); };
    assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /disk failed/);
    m.d.checkpoint = save;
    m.d.canRetain = () => false;
    m.d.credit = () => { throw new Error("FACTION_BASE_UNAUTHORIZED"); };
    m.d.hold = receipt => { held += receipt.items[0].quantity; return { success: true }; };
    settleDeposit(deposit, 10, 11, m.d);
    assert.equal(deposit.status, "delivered");
    assert.equal(m.f.account.cashISK, 0);
    assert.equal(m.stocks.get(`100:${ORE}`) || 0, committed ? 1000 : 0);
    assert.equal(held, committed ? 0 : 1000);
    settleDeposit(structuredClone(deposit), 10, 12, m.d);
    assert.equal(m.f.account.cashISK, 0);
    assert.equal(held, committed ? 0 : 1000, "replay cannot duplicate held custody");
  }
});

test("a conflicting custody receipt never permits a replacement sale", () => {
  const m = materialFixture(); m.build();
  const deposit = m.deposit("collision");
  m.d.checkpoint = () => { throw new Error("disk failed"); };
  assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /disk failed/);
  m.d.canRetain = () => false;
  m.d.receipt = plan => ({ ...plan, status: "credited", items: [{ typeID: ORE, quantity: 1 }] });
  assert.throws(() => settleDeposit(deposit, 10, 11, m.d), /FACTION_TOKEN_COLLISION/);
  assert.equal(m.f.account.cashISK, 0);
});

test("zero targets and foreign factory requests cannot cash out ore; empire deposits keep their own path", () => {
  for (const requests of [[], [{ corporationID: 99, stationID: 200, typeID: TRIT, remainingQuantity: 800, demandKind: "production_input" }]]) {
    const m = materialFixture({ requests }); m.build();
    settleDeposit(m.deposit("none"), 10, 10, m.d);
    assert.equal(m.stocks.get(`100:${ORE}`), 1000); assert.equal(m.f.account.cashISK, 0);
    assert.equal(settleDeposit(m.deposit("empire"), 99, 11, m.d), false);
    assert.equal(m.f.account.cashISK, 0);
    assert.equal(m.stocks.get(`100:${ORE}`), 1000);
  }
});

test("in-flight cargo, dock earmarks, pending refining and existing raw ore are counted once", () => {
  const m = materialFixture({ jobs: { J: { status: "in_transit", factionLogistics: true, destinationStationID: 200, typeID: TRIT, quantity: 200 } },
    refineEarmarks: { M: { dockStationID: 100, destStationID: 200, typeID: TRIT, quantity: 200 } },
    reprocessingRuns: { R: { status: "pending", corporationID: 10, stationID: 100, oreTypeID: ORE, oreUnits: 100, outputs: [{ typeID: TRIT, quantity: 200 }], creditedTypeIDs: [] } } });
  m.stocks.set(`100:${TRIT}`, 200);
  // A full reserve holds these back; the earmark opens exactly 200, not twice.
  m.d.catalog.PROCUREMENT_INPUT_GOODS = [{ typeID: TRIT }]; m.d.catalog.getTargetQuantity = () => 10000;
  m.stocks.set(`100:${TRIT}`, 10200);
  m.stocks.set(`200:${TRIT}`, 10000);
  m.stocks.set(`100:${ORE}`, 200); // 100 reserved by R, 100 still available
  m.build();
  assert.deepEqual(m.d.keep(m.deposit("covered-plan"), 10, 100), [], "finite promised inputs already cover demand");
  const identity = require("../src/_secondary/refineryIdentity");
  identity.hold(m.state.reprocessingRuns.R, new Set([TRIT])); m.build();
  assert.notDeepEqual(m.d.keep(m.deposit("covered-plan"), 10, 100), [], "a held mineral does not cover demand");
  identity.hold(m.state.reprocessingRuns.R, new Set()); m.build();
  settleDeposit(m.deposit("covered"), 10, 10, m.d);
  assert.equal(m.operations.size, 1); assert.equal(m.f.account.cashISK, 0);
  assert.equal(m.stocks.get(`100:${ORE}`), 1200, "new raw custody is separate from already promised inputs");
});

test("partial portions accumulate to the finite need, and coproducts cover their own request", () => {
  const m = materialFixture();
  m.state.requests = [m.request, { ...m.request, typeID: PYER, remainingQuantity: 200 }];
  m.build();
  let planned = 0;
  for (let i = 0; i < 6; i++) {
    const deposit = m.deposit(`partial${i}`, 75);
    planned += m.d.keep(deposit, 10, 100).reduce((sum, row) => sum + row.quantity, 0);
    settleDeposit(deposit, 10, i + 1, m.d);
  }
  assert.equal(planned, 400, "the two coproduct requests share one finite ore budget");
  assert.equal(m.stocks.get(`100:${ORE}`), 450);
  assert.equal(m.operations.size, 6);
  assert.equal(m.f.account.cashISK, 0, "all 450 mined units are kept without invented payment");
});

test("restart after custody credit and failure of the delivered checkpoint conserves ore without cash", () => {
  const m = materialFixture(); m.build();
  let deposit = m.deposit("restart");
  const save = m.d.checkpoint;
  let durable;
  m.d.checkpoint = () => { durable = structuredClone(deposit); };
  m.d.credit = (() => { const credit = m.d.credit; return receipt => { credit(receipt); throw new Error("crash after credit"); }; })();
  assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /crash after credit/);
  assert.equal(m.f.account.cashISK, 0);
  deposit = structuredClone(durable);
  m.d.credit = receipt => { assert.deepEqual(m.operations.get(receipt.token), receipt); return { success: true }; };
  let count = 0;
  m.d.checkpoint = () => { if (++count === 2) throw new Error("cash save failed"); };
  assert.throws(() => settleDeposit(deposit, 10, 11, m.d), /cash save failed/);
  assert.equal(deposit.status, "pending"); assert.equal(m.f.account.cashISK, 0);
  m.d.checkpoint = save;
  settleDeposit(deposit, 10, 12, m.d);
  settleDeposit(structuredClone(deposit), 10, 13, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 1000); assert.equal(m.f.account.cashISK, 0);
  assert.equal(m.operations.size, 1);
});

test("failed fencing prevents credit; frozen plans survive new requests and reserve their uncredited ore", () => {
  const m = materialFixture(); m.build();
  const deposit = m.deposit("fenced");
  m.d.checkpoint = () => { throw new Error("disk failed"); };
  assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /disk failed/);
  assert.equal(m.stocks.size, 0); assert.equal(m.f.account.cashISK, 0);
  m.state.miningDeposits = { fenced: structuredClone(deposit) };
  m.build(); m.d.checkpoint = () => {};
  settleDeposit(m.deposit("next"), 10, 11, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 1000, "every new mined parcel retains its own custody");
  m.state.requests = []; m.build();
  settleDeposit(m.state.miningDeposits.fenced, 10, 12, m.d);
  assert.equal(m.stocks.get(`100:${ORE}`), 2000, "retry keeps the original frozen parcel once");
  assert.equal(m.operations.size, 2);
  assert.equal(m.f.account.cashISK, 0);
});

test("a batch of deposits does not rebuild the world index", () => {
  const m = materialFixture();
  let visits = 0;
  m.state.jobs = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [i,
    { factionLogistics: true, get status() { visits++; return "delivered"; } }]));
  m.build(); const reads = m.reads;
  assert.equal(visits, 5000);
  for (let i = 0; i < 100; i++) settleDeposit(m.deposit(`bounded${i}`), 10, i + 1, m.d);
  assert.equal(m.reads, reads); assert.equal(m.requirementReads, 1); assert.equal(visits, 5000);
});


test("two factories cannot double-count one dock's mineral surplus", () => {
  const m = materialFixture();
  m.d.stations.push({ stationID: 300, corporationID: 10, factionResourceAccess: true });
  m.state.requests = [m.request, { ...m.request, stationID: 300 }];
  m.stocks.set(`100:${TRIT}`, 200);
  m.build(); const deposit = m.deposit("two-factories");
  assert.equal(m.d.keep(deposit, 10, 100)[0].quantity, 700, "1600 required - 200 finite minerals = 1400, from 700 ore");
  assert.deepEqual(m.d.keep(m.deposit("no-double-plan"), 10, 100), []);
  settleDeposit(deposit, 10, 10, m.d);
  assert.equal(deposit.pirateOreSettlement.keptItems[0].quantity, 1000);
  assert.equal(m.f.account.cashISK, 0);
});


test("process restart after a durable ore credit conserves stock and ISK, including base revocation", () => {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { DatabaseSync } = require("node:sqlite");
  const { spawnSync } = require("node:child_process");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pirate-settlement-restart-"));
  const file = path.join(scratch, "settlement.sqlite");
  // Both economy checkpoint rows and the resource ledger use the same durable
  // database; each flush is transactional. A child exits after custody commit.
  const harness = `
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(${JSON.stringify(file)});
    db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY,json TEXT)');
    const staged=new Map();
    const read=id=>{const row=db.prepare('SELECT json FROM kv WHERE key=?').get(id);return row?JSON.parse(row.json):null;};
    const save=rows=>{db.exec('BEGIN');try{for(const [id,row] of rows){if(row===null)db.prepare('DELETE FROM kv WHERE key=?').run(id);else db.prepare('INSERT OR REPLACE INTO kv VALUES (?,?)').run(id,JSON.stringify(row));}db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}};
    const pool=require(${JSON.stringify(require.resolve("../src/space/npc/ambientTraffic/livingFactionResources"))}).createFactionResources({
      read:id=>staged.has(id)?staged.get(id):read(id),write:(id,row)=>{staged.set(id,row);return true;},remove:id=>{staged.set(id,null);return true;},
      flush:()=>{save(staged);staged.clear();},authorize:()=>true});
    const deposit=read('deposit')||{depositID:'durable-restart',status:'pending',destinationStationID:100,ore:[{typeID:1230,quantity:1000}]};
    const account=read('account')||{cashISK:0};
    const d={employer:()=>({pirate:true}),account:()=>account,good:()=>({priceAnchor:5}),canRetain:()=>!read('revoked'),
      receipt:p=>pool.getOperation(p.corporationID,p.token),keep:()=>[{typeID:1230,quantity:400}],
      checkpoint:()=>save([['deposit',deposit],['account',account]]),credit:receipt=>{const result=pool.credit(receipt);if(process.argv[1]==='crash')process.exit(23);return result;}};
    require(${JSON.stringify(require.resolve("../src/_secondary/pirateEconomy"))}).settleDeposit(deposit,1000134,10,d);
    console.log(JSON.stringify({cash:account.cashISK,stock:pool.available(500012,1230,100),status:deposit.status}));db.close();
  `;
  try {
    const crash = spawnSync(process.execPath, ["--max-old-space-size=128", "-e", harness, "crash"], { encoding: "utf8" });
    assert.equal(crash.status, 23, crash.stderr);
    const db = new DatabaseSync(file);
    assert.equal(JSON.parse(db.prepare("SELECT json FROM kv WHERE key='deposit'").get().json).status, "pending");
    assert.equal(JSON.parse(db.prepare("SELECT json FROM kv WHERE key='account'").get().json).cashISK, 0);
    db.prepare("INSERT INTO kv VALUES ('revoked','true')").run(); db.close();
    for (let i = 0; i < 2; i++) {
      const resume = spawnSync(process.execPath, ["--max-old-space-size=128", "-e", harness, "resume"], { encoding: "utf8" });
      assert.equal(resume.status, 0, resume.stderr);
      assert.deepEqual(JSON.parse(resume.stdout), { cash: 0, stock: 1000, status: "delivered" });
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test("native custody rows conserve non-base ore through process exits after hold and haul reservation", (t) => {
  require("./helpers/isolatedGameStore");
  const reference=require("./helpers/referenceData").linkReferenceData();
  if(!reference.available){t.skip(reference.reason);return;}
  const {spawnSync}=require("node:child_process"), path=require("node:path");
  const root=path.resolve(__dirname,"../src/space/npc/ambientTraffic");
  const harness=`
    const root=${JSON.stringify(root)}, mode=process.argv[1];
    const store=require(root+'/livingEconomyState');
    const pool=require(root+'/livingCorporationStock').createCorporationStockLedger({
      authorizeFactionBase:(_employer,stationID)=>Number(stationID)===60013993}).factionResources;
    let state=store.readState()||store.buildDefaultState();state.createdAtMs=42;
    state.procurement.factions||={};state.procurement.factions[500020]||={cashISK:0};
    const deposit=state.miningDeposits['persist-dropoff']||={depositID:'persist-dropoff',status:'pending',
      destinationStationID:60012247,arrivalStationID:60012247,ore:[{typeID:1230,quantity:100}]};
    const d={employer:require(root+'/factionProductionOwners').getEmployer,
      account:()=>state.procurement.factions[500020],good:()=>({priceAnchor:5}),canRetain:pool.canCreditAt,
      receipt:p=>pool.getOperation(p.corporationID,p.token),checkpoint:()=>{
        if(!store.writeState(state,{force:true,fullRewrite:true}).success||!store.flushDurably().success)throw Error('checkpoint');
      },hold:details=>{const result=pool.holdMiningOre(details);if(mode==='hold-exit')process.exit(23);return result;}};
    require(root+'/../../../_secondary/pirateEconomy').settleDeposit(deposit,1000157,100,d);
    const trip={corporationID:1000157,dropoffCorporationID:1000157,stationID:60012247,
      destinationStationID:60013993,token:'persist-dropoff-haul',items:[{typeID:1230,quantity:100}]};
    pool.haulMiningOre(trip);if(mode==='haul-exit')process.exit(24);
    pool.settleTransfer({...trip,delivered:true});pool.settleTransfer({...trip,delivered:true});
    console.log(JSON.stringify({held:pool.listMiningDropoffs().length,
      stock:pool.available(500020,1230,60013993),cash:state.procurement.factions[500020].cashISK,
      status:deposit.status,receipt:pool.getOperation(1000157,trip.token).status}));
    require(root+'/../../../gameStore')._closeSqliteForTests();
  `;
  const run=mode=>spawnSync(process.execPath,["--max-old-space-size=512","-e",harness,mode],{
    encoding:"utf8",timeout:CHILD_TIMEOUT_MS,env:{...process.env,EVEJS_GAMESTORE_OWNER_ROLE:"standalone"}});
  for(const [mode,expected]of [["hold-exit",23],["haul-exit",24]]){
    const result=run(mode);assert.equal(result.status,expected,`${result.error||""}\n${result.stdout}\n${result.stderr}`);
  }
  for(let i=0;i<2;i++){
    const result=run("arrive");assert.equal(result.status,0,`${result.error||""}\n${result.stdout}\n${result.stderr}`);
    const row=JSON.parse(result.stdout.trim().split("\n").find(line=>line.startsWith('{"held"')));
    assert.deepEqual(row,{held:0,stock:100,cash:0,status:"delivered",receipt:"delivered"});
  }
});

// b31 save-fence token piece (R18 M3.2): the stock table can hold the committed receipt while the
// deposit row came back without its frozen plan (separate tables, separate saves). The replay must
// look the receipt up by token BEFORE it builds a new payload, or credit/hold throws
// FACTION_TOKEN_COLLISION on every pass (owner log: STALLED stage=miningSettlement, repeating).
for (const mode of ["base", "hold-and-haul"]) {
  test(`b31 token: a deposit without its plan adopts the committed ${mode} receipt instead of colliding`, () => {
    const m = materialFixture(); m.build();
    const deposit = { ...m.deposit("orphan-" + mode, 1000), arrivalStationID: 100 };
    const status = mode === "base" ? "credited" : "held-for-haul";
    const committed = { token: `pirate-ore:orphan-${mode}`, corporationID: 10, stationID: 100, status,
      items: [{ typeID: ORE, quantity: 400 }] };
    m.d.receipt = plan => plan.token === committed.token ? structuredClone(committed) : null;
    m.d.canRetain = () => mode === "base";
    let wrote = 0;
    m.d.credit = () => { wrote++; throw new Error("FACTION_TOKEN_COLLISION"); };
    m.d.hold = () => { wrote++; throw new Error("FACTION_TOKEN_COLLISION"); };
    settleDeposit(deposit, 10, 10, m.d);
    assert.equal(wrote, 0, "the committed receipt is the truth: no second credit or hold");
    assert.equal(deposit.status, "delivered");
    assert.deepEqual(deposit.pirateOreSettlement.keptItems, [{ typeID: ORE, quantity: 400 }]);
    assert.equal(deposit.settlement, mode === "base" ? "pirate-ore-for-refining" : "pirate-ore-held-for-haul");
    assert.equal(m.f.account.cashISK, 0);
    assert.equal(settleDeposit(deposit, 10, 11, m.d), true, "a later pass is a no-op: the deposit left the queue");
    assert.equal(wrote, 0);
  });
}

test("b31 token: a receipt of another corporation or berth under the token is still a collision", () => {
  for (const wrong of [{ corporationID: 11 }, { stationID: 200 }, { status: "in-transit" }]) {
    const m = materialFixture(); m.build();
    const deposit = m.deposit("foreign", 1000);
    m.d.receipt = plan => ({ token: plan.token, corporationID: 10, stationID: 100, status: "credited",
      items: [{ typeID: ORE, quantity: 400 }], ...wrong });
    assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /FACTION_TOKEN_COLLISION/, JSON.stringify(wrong));
    assert.equal(deposit.status, "pending");
    assert.equal(m.f.account.cashISK, 0);
  }
});

// b31 token diagnostic (coord decision 23 Nov): the owner's stuck deposit
// (LEM-living_flight_0056:mining:...:000137, FACTION_TOKEN_COLLISION every boot) cannot be read from the world
// DB, so the collision names WHICH check failed and both payloads. The error itself is unchanged (message
// FACTION_TOKEN_COLLISION, same throw, no skip/quarantine: money path).
const collisionApi = require("../src/_secondary/pirateEconomy");
function collisionFixture(extra = {}) {
  const m = materialFixture(); m.build();
  const seen = [];
  m.d.reportCollision = info => seen.push(info);
  return { m, seen, ...extra };
}
const basePlan = (over = {}) => ({ corporationID: 10, stationID: 100, token: "pirate-ore:diag", keptItems: [{ typeID: ORE, quantity: 1000 }],
  soldItems: [], policyRevision: 1, custodyMode: "base", ...over });

test("b31 diag: custody receipt that differs from the frozen plan reports check=custody with both payloads", () => {
  const { m, seen } = collisionFixture();
  const deposit = { ...m.deposit("diag", 1000), pirateOreSettlement: basePlan() };
  m.d.receipt = () => ({ token: "pirate-ore:diag", corporationID: 10, stationID: 100, status: "credited", items: [{ typeID: ORE, quantity: 400 }] });
  assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /^Error: FACTION_TOKEN_COLLISION$/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].check, "custody");
  assert.equal(seen[0].depositID, "diag");
  assert.deepEqual(seen[0].plan.keptItems, [{ typeID: ORE, quantity: 1000 }]);
  assert.deepEqual(seen[0].receipt.items, [{ typeID: ORE, quantity: 400 }]);
  assert.equal(deposit.status, "pending", "no skip, no quarantine");
});

test("b31 diag: surplus receipt that differs reports check=surplus", () => {
  const { m, seen } = collisionFixture();
  const deposit = { ...m.deposit("diag2", 1000), pirateOreSettlement: basePlan({ token: "pirate-ore:diag2", keptItems: [],
    retainedSurplusItems: [{ typeID: ORE, quantity: 50 }], retainedSurplusToken: "pirate-ore:diag2:refine-surplus:v1", refineOnlyRevision: 1 }) };
  m.d.receipt = plan => plan.token.endsWith("refine-surplus:v1")
    ? { token: plan.token, corporationID: 10, stationID: 100, status: "credited", items: [{ typeID: ORE, quantity: 7 }] } : null;
  assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /FACTION_TOKEN_COLLISION/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].check, "surplus");
  assert.deepEqual(seen[0].receipt.items, [{ typeID: ORE, quantity: 7 }]);
});

for (const [name, canRetain] of [["credit", true], ["hold", false]]) {
  test(`b31 diag: a ${name} that throws FACTION_TOKEN_COLLISION reports check=${name} with the plan and the stored receipt`, () => {
    const { m, seen } = collisionFixture();
    const deposit = { ...m.deposit("diag3", 1000), arrivalStationID: 100 };
    m.d.canRetain = () => canRetain;
    let looked = 0;
    // the committed row only becomes visible to the second lookup (the diagnostic's), as after a lost reply
    m.d.receipt = plan => (++looked > 1 ? { token: plan.token, corporationID: 10, stationID: 100, status: "credited",
      items: [{ typeID: ORE, quantity: 400 }] } : null);
    m.d[name] = () => { throw new Error("FACTION_TOKEN_COLLISION"); };
    assert.throws(() => settleDeposit(deposit, 10, 10, m.d), /^Error: FACTION_TOKEN_COLLISION$/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].check, name);
    assert.equal(seen[0].plan.token, "pirate-ore:diag3");
    assert.deepEqual(seen[0].receipt.items, [{ typeID: ORE, quantity: 400 }]);
  });
}

test("b31 diag: describeCollision is one trimmed line naming check, deposit, token and both payloads", () => {
  assert.equal(typeof collisionApi.describeCollision, "function");
  const big = Array.from({ length: 200 }, (_, i) => ({ typeID: 1000 + i, quantity: 1 }));
  const line = collisionApi.describeCollision({ check: "custody", depositID: "LEM-x", plan: basePlan({ keptItems: big }),
    receipt: { status: "credited", stationID: 100, corporationID: 10, items: big } });
  assert.ok(!line.includes("\n"));
  assert.ok(line.length <= 700, `length ${line.length}`);
  for (const part of ["check=custody", "LEM-x", "pirate-ore:diag", "plan=", "receipt="]) assert.ok(line.includes(part), part);
});
