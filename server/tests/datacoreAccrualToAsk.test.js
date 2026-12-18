"use strict";
require("./helpers/testEnv")();
// b25 (b24 R4 DC1, market verdict VERDICT-b24-R4-open-points-20261116 point 2, #275): the datacore rule end to end,
// from accrual to an ask. Accrual fills the faction's invention bills first; only the EXCESS goes to the sale pile.
// A datacore ask is listed only through reviewSale for a trading target of that type at the PILE station, and only
// the pile is listed (bill stock never). Test only: no product change.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const salePile = require("../src/_secondary/exoticMaterials/datacoreSalePile");
const { createExoticAccrual } = require("../src/_secondary/exoticMaterials/exoticAccrual");
const { chooseBills } = require("../src/_secondary/exoticMaterials/groundedResearch");
const markets = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");

const HOUR = 3_600_000;
const empire = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const NAMES = exoticCatalog.DATACORES;
const ID = name => 9000 + NAMES.indexOf("Datacore - " + name);
const resolveName = name => NAMES.includes(name) ? 9000 + NAMES.indexOf(name) : 0;
const catalog = exoticCatalog.createExoticCatalog({ resolveName,
  resolveType: typeID => ({ groupID: 333, volume: 0.1, basePrice: 100_000, name: String(typeID) }) });
const goods = exoticCatalog.createGoodLookup(() => catalog);
const QUANTUM = ID("Quantum Physics"), MECH = ID("Mechanical Engineering");
const PILE_STATION = 10, OTHER_STATION = 30;

// The accrual over a real faction-resources pool (same shape as exoticDatacoreSalePile.test.js): 1000 pilots = 2 units/hour.
function harness(bills) {
  const cache = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  const h = { bills, authorized: new Set([PILE_STATION]) };
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      if (id.lastIndexOf("/") > 0) return null;
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => {},
    authorize: (employer, station) => employer.corporationID === empire.corporationID && h.authorized.has(station),
  };
  h.pool = createFactionResources(options);
  const supply = (factionID, stationID) => ({
    bills: h.bills,
    choose: (units, _reserved, credited = []) => {
      const held = new Map();
      for (const bill of h.bills) for (const core of bill.datacores) held.set(core.typeID, salePile.billAvailable(h.pool, factionID, core.typeID, stationID));
      for (const item of credited) held.set(item.typeID, (held.get(item.typeID) || 0) + item.quantity);
      return chooseBills(units, h.bills, held);
    },
  });
  h.accrual = createExoticAccrual({ pool: h.pool, catalog,
    factions: () => [{ factionID: empire.factionID, pirate: false }], roster: () => 1000,
    demand: () => ({ weights: new Map([[MECH, 1]]), lotFloor: 1 }),
    sourceBase: () => ({ stationID: PILE_STATION, corporationID: empire.corporationID }),
    employerAt: (_f, stationID) => h.authorized.has(stationID) ? empire.corporationID : 0,
    priority: () => ({ bills: [], held: new Map() }),
    // The rows below pin the 6x rate they were written at (2 units/hour at 1,000 pilots); the
    // shipped default is 10x and datacoreSupplyMultiplier.test.js pins that separately.
    datacoreMultiplier: () => 6,
    ordinary: supply, salePileDays: () => 7 });
  h.hours = 0;
  h.accrual.review(0, 1_000_000); // starts the lane clock
  h.run = count => { for (let i = 0; i < count; i += 1) { h.hours += 1; h.accrual.review(h.hours * HOUR, 1_000_000 + h.hours * HOUR); } };
  h.pileAt = (typeID, stationID) => salePile.salePileOf(h.pool, empire.factionID, typeID, stationID);
  h.pileTotal = () => salePile.pileTotal(h.pool.readExoticSource(`${empire.factionID}:datacore`));
  h.stock = (typeID, stationID = PILE_STATION) => h.pool.available(empire.factionID, typeID, stationID);
  return h;
}

// The station market, as the station-trading stage drives it: one reviewSale per trading target, the target's sale
// pile read with salePileOf at the target's own station (21-stationTrading.js).
function market() {
  const calls = [];
  const account = { factionID: empire.factionID, cashISK: 1e12, escrowISK: 0 };
  const stations = [PILE_STATION, OTHER_STATION].map(stationID => ({ stationID, regionID: 10000002, factionID: empire.factionID }));
  const exchange = { list: () => calls.filter(row => row.kind === "sell"),
    sell: async (input, onCreated) => {
      const row = { ...input, kind: "sell", status: "open", orderID: "o" + calls.length, brokerFeeISK: 100 };
      calls.push(row); onCreated?.(row); return row;
    },
    cancel: async orderID => { calls.push({ cancel: orderID }); return true; } };
  const m = markets.createFactionMarkets({ state: {}, exchange, employers, nowMs: 10 * policy.DAY_MS,
    catalog: { CATEGORY: { ORE: "ore" }, getGood: id => goods.getGood(id), isMineralGood: () => false },
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, surplusCategories: ["datacore"], balances: [], stations,
    readBook: async () => ({ sells: [], buys: [] }) });
  const reviewTarget = (h, typeID, stationID) => {
    const good = goods.getGood(typeID);
    return m.reviewSale({ target: { factionID: empire.factionID, corporationID: empire.corporationID, stationID, typeID, quantity: 10 },
      station: stations.find(row => row.stationID === stationID), good, valuation: good.priceAnchor,
      available: h.stock(typeID, stationID), ready: 0, localFloor: 0, salePile: h.pileAt(typeID, stationID) });
  };
  return { calls, reviewTarget, asks: () => calls.filter(row => row.kind === "sell") };
}

test("#275 datacore rule: accrual fills the invention bills first, only the excess goes to the sale pile, and only the pile is listed - at the pile station only", async () => {
  // Bills lack 4 Mechanical + 2 Quantum = 6 units = the first 3 online hours.
  const h = harness([{ productTypeID: 1, datacores: [{ typeID: MECH, quantity: 4 }, { typeID: QUANTUM, quantity: 2 }] }]);
  h.run(3);
  assert.equal(h.stock(MECH), 4, "the bill got its Mechanical cores");
  assert.equal(h.stock(QUANTUM), 2, "the bill got its Quantum cores");
  assert.equal(h.pileTotal(), 0, "no pile unit while a bill lacked cores");
  const before = market();
  for (const typeID of [MECH, QUANTUM]) {
    const outcome = await before.reviewTarget(h, typeID, PILE_STATION);
    assert.equal(outcome.handled, false, "bill stock is never listed: " + typeID);
  }
  assert.deepEqual(before.asks(), [], "no ask while all accrual went to bills");

  // The bills are full: the next units are excess and go to the pile (Quantum and Hydromagnetic weigh 3).
  h.run(3);
  assert.equal(h.pileTotal(), 6, "all 6 later units are pile");
  const pileQuantum = h.pileAt(QUANTUM, PILE_STATION);
  assert.ok(pileQuantum > 0, "Quantum has pile units");
  assert.equal(h.stock(QUANTUM), 2 + pileQuantum, "stock = bill stock + pile");

  const after = market();
  await after.reviewTarget(h, QUANTUM, PILE_STATION);
  assert.equal(after.asks().length, 1, "a trading target at the pile station lists one ask");
  assert.equal(after.asks()[0].typeID, QUANTUM);
  assert.equal(after.asks()[0].stationID, PILE_STATION);
  assert.equal(after.asks()[0].quantity, pileQuantum, "exactly the pile");
  assert.equal(after.asks()[0].protectedQuantity, 2, "the 2 bill cores stay protected");
  assert.equal(await after.reviewTarget(h, MECH, PILE_STATION).then(o => o.handled), h.pileAt(MECH, PILE_STATION) > 0,
    "Mechanical lists only if the pile holds Mechanical");

  // The same faction holds Quantum at another station (not its pile station): a target there lists nothing.
  h.authorized.add(OTHER_STATION);
  assert.equal(h.pool.credit({ corporationID: empire.corporationID, stationID: OTHER_STATION, token: "other:quantum",
    items: [{ typeID: QUANTUM, quantity: 50 }] }).success, true);
  assert.equal(h.pileAt(QUANTUM, OTHER_STATION), 0, "no pile at the other station");
  const other = market();
  const outcome = await other.reviewTarget(h, QUANTUM, OTHER_STATION);
  assert.equal(outcome.handled, false);
  assert.deepEqual(other.asks(), [], "50 cores away from the pile station: no ask");
});

test("#275 datacore rule: a faction with no open bills sends every unit to the pile, and a target at the pile station lists it", async () => {
  const h = harness([]);
  h.run(5);
  assert.equal(h.pileTotal(), 10, "10 units, all pile");
  const pileQuantum = h.pileAt(QUANTUM, PILE_STATION);
  assert.ok(pileQuantum > 0);
  const m = market();
  await m.reviewTarget(h, QUANTUM, PILE_STATION);
  assert.equal(m.asks().length, 1);
  assert.equal(m.asks()[0].quantity, pileQuantum);
  assert.equal(m.asks()[0].protectedQuantity, 0);
});
