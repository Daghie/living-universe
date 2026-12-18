"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { createFactionDeliveryQueue } = require("../src/_secondary/factionDeliveryQueue");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { fixture: factoryFixture, employer, NOW } = require("./helpers/factoryFreight");
const factions = [...new Set(owners.EMPLOYERS.map(row => row.factionID))];

function fixture() {
  const targets = new Map(), balances = new Map();
  const pool = { listBalances: () => [...balances.values()], recentLosses: () => 0 };
  const catalog = { getStation: stationID => ({ stationID, systemID: stationID }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, volume: 1, priceAnchor: 1 }) };
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 1,
  };
  function add(factionID, stationID, typeID, extra = {}) {
    const corporationID = owners.EMPLOYERS.find(row => row.factionID === factionID).corporationID;
    const row = { factionID, corporationID, stationID, typeID, quantity: 2, shortfall: 2,
      hasReplacement: true, reserveQuantity: 0, ...extra };
    targets.set(`${factionID}:${stationID}:${typeID}`, row);
    balances.set(`${factionID}:${typeID}`, { factionID, stationID: 10, typeID, available: 100000000 });
  }
  const reserve = (factionID, stationID, typeID = 34) => add(factionID, stationID, typeID,
    { quantity: 1000000, shortfall: 1000000, hasReplacement: false, reserveQuantity: 1000000 });
  const build = extra => logistics.buildOpportunities({ targets, pool, catalog, routePlanner,
    access: { authorizeTransport: () => true }, nowMs: NOW, ...extra });
  return { targets, balances, pool, catalog, routePlanner, add, reserve, build };
}

test("a small faction keeps all its offers beside thousands of mineral top-ups, without wasted rows", () => {
  const f = fixture();
  for (let i = 0; i < 2000; i++) f.reserve(factions[0], 1000 + i);
  for (let i = 0; i < 3; i++) f.add(factions[1], 5000 + i, 200 + i);
  const rows = f.build();
  assert.equal(rows.length, 256);
  assert.equal(rows.filter(row => row.factionID === factions[1]).length, 3);
  assert.equal(rows.filter(row => row.factionID === factions[0]).length, 253);
});

test("equal parts are filled in class order inside each faction before global leftovers", () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) f.add(factions[0], 1000 + i, 200);
  for (let i = 0; i < 100; i++) f.reserve(factions[1], 2000 + i);
  f.add(factions[1], 3000, 300);
  const rows = f.build({ limit: 9 });
  assert.equal(rows.filter(row => row.factionID === factions[0]).length, 5);
  assert.equal(rows.filter(row => row.factionID === factions[1]).length, 4);
  assert.deepEqual(rows.filter(row => row.factionID === factions[1]).map(row => row.deliveryClass),
    ["resupply", "reserve", "reserve", "reserve"]);
});

test("ordinary resupply enters the list ahead of a larger, more urgent reserve top-up", () => {
  const f = fixture();
  f.reserve(factions[0], 20);
  f.add(factions[0], 30, 200, { quantity: 100, shortfall: 1 });
  const rows = f.build({ limit: 1 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].good.typeID, 200);
  assert.equal(rows[0].deliveryClass, "resupply");
});

test("equipment and headquarters shelves enter each faction's list before working mineral refills", () => {
  const f = fixture();
  for (const id of factions.slice(0, 2)) {
    for (let i = 0; i < 100; i++) f.reserve(id, 1000 + i);
    for (let i = 0; i < 100; i++) f.add(id, 2000 + i, 34,
      { hasReplacement: false, reserveQuantity: 2, workingReserve: true });
    f.add(id, 3000, 200, { quantity: 100, shortfall: 1 });
    f.add(id, 3001, 34, { hasReplacement: false, reserveQuantity: 2, workingReserve: true, headquartersShelfNeed: 2 });
  }
  const rows = f.build({ limit: 6 });
  assert.equal(rows.length, 6);
  for (const id of factions.slice(0, 2)) {
    const own = rows.filter(row => row.factionID === id);
    assert.equal(own.length, 3, "equal faction parts survive the class split");
    assert.deepEqual(own.map(row => row.deliveryClass), ["resupply", "resupply", "working"]);
    assert.deepEqual(own.slice(0, 2).map(row => row.destinationStation.stationID), [3001, 3000]);
  }
});

test("grounded haulers, grounded pilots, factories and headquarters retain their precedence before resupply", () => {
  const f = fixture();
  f.reserve(factions[0], 20);
  f.add(factions[0], 21, 201);
  f.add(factions[0], 22, 202, { factoryNeed: 2 });
  f.add(factions[0], 23, 203, { hasGrounded: true });
  f.add(factions[0], 24, 204, { hasGrounded: true, hasGroundedCapacity: true });
  f.add(factions[0], 25, 205, { headquartersShelfNeed: 2 });
  assert.deepEqual(f.build().map(row => row.good.typeID), [204, 203, 202, 205, 201, 34]);
});

test("equal urgency uses stable station/item order, not raw units across goods", () => {
  const f = fixture();
  f.add(factions[0], 20, 200);
  f.add(factions[0], 20, 34, { quantity: 1000000, shortfall: 1000000 });
  f.add(factions[0], 19, 300);
  assert.deepEqual(f.build({ limit: 2 }).map(row => row.good.typeID), [300, 34]);
  // Existing type-ID ordering is deliberate, so a lower-ID mineral can still
  // win an exact tie at the same station; its million units give no advantage.
  assert.equal(f.build({ limit: 1 })[0].good.typeID, 300);
});

test("urgency and recent-loss scoring still decide within a class before deterministic ties", () => {
  const f = fixture();
  f.add(factions[0], 20, 200);
  f.add(factions[0], 30, 201, { quantity: 100, shortfall: 1 });
  f.pool.recentLosses = (_factionID, stationID) => stationID === 30 ? 4800 : 0;
  assert.equal(f.build({ limit: 1 })[0].destinationStation.stationID, 30);
});

test("a faction without a legal offer consumes no guaranteed part", () => {
  const f = fixture();
  for (const id of factions.slice(0, 3)) for (let i = 0; i < 10; i++) f.reserve(id, 1000 + i);
  const rows = f.build({ limit: 8, canHaulRoute: (_route, id) => id !== factions[2] });
  assert.equal(rows.length, 8);
  for (const id of factions.slice(0, 2)) assert.equal(rows.filter(row => row.factionID === id).length, 4);
  assert.equal(rows.filter(row => row.factionID === factions[2]).length, 0);
});

test("the independent factory-stock lane retains its cap and has equal faction parts", () => {
  const f = fixture();
  for (const id of factions.slice(0, 2)) for (let i = 0; i < 200; i++) {
    f.reserve(id, 1000 + i);
    f.add(id, (id === factions[0] ? 3000 : 5000) + i, 200,
      { hasReplacement: false, hasStock: true, stockOnly: true, factoryNeed: 2 });
  }
  const rows = f.build();
  assert.equal(rows.length, 256 + 32);
  assert.equal(rows.slice(0, 256).some(row => row.stockOnly), false);
  for (const id of factions.slice(0, 2)) {
    const stock = rows.filter(row => row.stockOnly && row.factionID === id);
    assert.equal(stock.length, 16);
    assert.ok(stock.every(row => row.factoryInputNeeded === 2 && row.deliveryClass === "factory"));
  }
});

test("source order stays nearest legal first and input iteration cannot change the selected list", () => {
  const f = fixture();
  for (const id of factions) for (let i = 0; i < 50; i++) f.reserve(id, 1000 + i);
  const before = f.build();
  const reversed = new Map([...f.targets].reverse());
  const after = f.build({ targets: reversed });
  assert.deepEqual(after, before);
  const single = fixture(); single.add(factions[0], 30, 200);
  single.balances.set("other", { factionID: factions[0], stationID: 11, typeID: 200, available: 200000000 });
  single.routePlanner.buildRouteSpec = (source, destination) => ({ systemIDs: source.stationID === 10
    ? [source.systemID, destination.systemID] : [source.systemID, 99, destination.systemID] });
  assert.deepEqual(single.build().map(row => row.sourceStation.stationID), [10, 11]);
});

test("queue selection retains only the bound plus one next offer per active faction", () => {
  let generated = 0;
  function* rows(id, count) {
    for (let i = 0; i < count; i++) { generated++; yield { id, order: id * 100000 + i }; }
  }
  const select = createFactionDeliveryQueue({ compare: (a, b) => a.order - b.order });
  const result = select(new Map([[0, rows(0, 1000000)], [1, rows(1, 3)]]), 256);
  assert.equal(result.length, 256);
  assert.equal(result.filter(row => row.id === 1).length, 3);
  assert.equal(generated, 257, "256 selected plus the unexhausted faction's one buffered offer");
  assert.deepEqual(select(new Map([[0, rows(0, 10)]]), 0), []);
});

test("saving and rebuilding the ledger/targets leaves queue decisions and saved data unchanged", () => {
  const f = factoryFixture(); f.credit(10, 34, 1000000); f.credit(10, 35, 10);
  f.livingState.actors.resupplied = { actorID: "resupplied", corporationID: employer.corporationID,
    homeStationID: 20, stockDrawn: true, fitItems: [{ typeID: 35, quantity: 2 }] };
  const requirements = [f.request(30, 34, 20)];
  function build() {
    const targets = logistics.buildTargets({ ...f, requirements, resolveFit: actor => actor.fitItems && { items: actor.fitItems } });
    return logistics.buildOpportunities({ ...f, targets, requirements, nowMs: NOW });
  }
  const saved = JSON.stringify({ rows: [...f.rows], state: f.state, population: f.livingState, requirements });
  const before = build();
  assert.equal(JSON.stringify({ rows: [...f.rows], state: f.state, population: f.livingState, requirements }), saved);
  const reloaded = JSON.parse(saved);
  f.rows.clear(); for (const [id, value] of reloaded.rows) f.rows.set(id, value);
  Object.assign(f.state, reloaded.state); Object.assign(f.livingState, reloaded.population);
  assert.deepEqual(build(), before);
  assert.equal(JSON.stringify({ rows: [...f.rows], state: f.state, population: f.livingState, requirements }), saved);
});
