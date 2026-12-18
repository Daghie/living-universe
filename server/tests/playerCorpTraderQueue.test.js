"use strict";

require("./helpers/testEnv")();

// The trader on the work queue (work queue phase 2, P2-5, with the trader
// corrections C1-C3): sales wait as "wanted" lines in the /sales outbox; the
// producer "sales" publishes one `trade:<hub>` order per hub with a line a bid
// would buy; a trader or industrialist within Marketing range of the hub (in
// its region) sells from its base, else one flies into range on a work trip.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createSurplusSales, registerTradeWork, RETRY_MS, TRIP_COST: SALES_TRIP_COST } = require("../src/_secondary/playerCorporations/jobs/surplusSales");
const { TRIP_COST } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createTrader } = require("../src/_secondary/playerCorporations/market/trader");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createWorkRange } = require("../src/_secondary/playerCorporations/jobs/workRange");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");

const CORP = 98000001;
const CEO = 90000001;
const TRADER = 90000002;
const OTHER = 90000003;
const MARKETING = 16598;
const TRIT = 34;
const RIFTER = 587;
const T0 = 1_000_000_000;

// A line of 20 systems, one station in each (station 60000000 + n); systems
// 1 to 12 are region A, 13 to 20 region B.
const stationIn = (system) => 60000000 + system;
const systemOfStation = (stationID) => (stationID > 60000000 && stationID <= 60000020 ? stationID - 60000000 : 0);
const REGION_A = 10000001;
const REGION_B = 10000002;
const regionOfStation = (stationID) => (systemOfStation(stationID) ? (systemOfStation(stationID) <= 12 ? REGION_A : REGION_B) : 0);
const lineRange = () => createWorkRange({
  jumps: (from, to) => Math.abs(from - to),
  systemOf: systemOfStation,
  regionOf: regionOfStation,
  systemsWithin: (systemID, radius) => {
    const out = [];
    for (let n = 1; n <= 20; n += 1) if (n !== systemID && Math.abs(n - systemID) <= radius) out.push({ systemID: n, jumps: Math.abs(n - systemID) });
    return out;
  },
  stationsInSystem: (systemID) => (systemID >= 1 && systemID <= 20 ? [{ stationID: stationIn(systemID) }] : []),
});
const HQ = stationIn(1);
const HUB = stationIn(10);

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

// members: { [id]: { base, marketing, sub } }; items: the hub office's stacks.
// shared: the state of an earlier world, for a restart.
function world({ members = {}, items: stacks = [], bids = {}, holdBelow = {}, balance = 1_000_000, floor = 0, trips = true, shared = null, windowTrader = 0 } = {}) {
  const state = shared || {
    repo: memRepo(),
    clock: { t: T0 },
    items: new Map(stacks.map((item) => [item.itemID, { ownerID: CORP, stationID: HUB, flagID: 119, ...item }])),
    wallet: { balance },
    bids: { ...bids },
    holdBelow: { ...holdBelow },
    rows: new Map(Object.entries(members).map(([id, spec]) => [Number(id), {
      memberID: Number(id), career: "industrialist", sub: spec.sub || null, base: spec.base,
      skills: { [MARKETING]: spec.marketing || 0 }, docked: true, stationID: spec.base, to: null,
    }])),
    answered: true,
  };
  const { repo, clock, items, wallet, rows } = state;
  const now = () => clock.t;
  const calls = { quotes: [], sells: [] };
  const trader = {
    ...(windowTrader ? { traderOf: () => ({ memberID: windowTrader }) } : {}),
    quote: async (request) => {
      calls.quotes.push(request);
      const bid = state.bids[`${request.typeID}@${request.stationID || HQ}`];
      // cannotSell: the members whose own quote fails (a higher tax) where the window's trader's does not.
      if (bid && (state.cannotSell || []).includes(request.traderID)) return { ok: false, reason: "HELD", bestNet: bid * 0.92, holdBelow: bid * 0.95 };
      if (!bid) return { ok: false, reason: "NO_BUYER" };
      const low = state.holdBelow[request.typeID] || 0;
      if (!request.urgent && bid < low) return { ok: false, reason: "HELD", bestNet: bid, holdBelow: low };
      return { ok: true, price: bid, quantity: request.quantity, value: bid * request.quantity, taxRate: 0, traderID: request.traderID || 90000009, stationID: request.stationID };
    },
    sell: async (request) => {
      calls.sells.push(request);
      // eve.js answering false and selling nothing (e.g. another region's book).
      if (state.sellsNothing) return { success: true, data: { answered: false } };
      const item = items.get(request.itemID);
      const sold = Math.min(item ? item.quantity : 0, request.quantity);
      if (item) item.quantity -= sold;
      if (item && !item.quantity) items.delete(request.itemID);
      wallet.balance += sold * request.price;
      return { success: true, data: { answered: state.answered && sold > 0 } };
    },
  };
  const ledger = createMemberLedger({ repo, now });
  const readMembers = () => [...rows.values()].map((row) => ({
    memberID: row.memberID, career: row.career, sub: row.sub, skills: row.skills, docked: row.docked, homeStationID: row.stationID,
  }));
  const queue = createWorkQueue({ repo, ledger, members: readMembers, now });
  const workRange = lineRange();
  const workTrips = trips ? createWorkTrips({
    repo, ledger, now,
    // A flight: undocked until land(); home is the base.
    startMove: (characterID, target) => {
      const row = rows.get(characterID);
      row.docked = false;
      row.to = target ? target.stationID : row.base;
      return { success: true };
    },
    whereIs: (characterID) => {
      const row = rows.get(characterID);
      return row ? { docked: row.docked, stationID: row.stationID } : null;
    },
    jumpsBetween: workRange.jumpsBetween,
    systemOf: systemOfStation,
  }) : null;
  const sales = createSurplusSales({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: HQ } : null),
    corpWallet: { getBalance: () => wallet.balance },
    trader,
    industryFlag: () => 115,
    tradeFlag: () => 119,
    regionName: () => "Region A",
    stationName: (stationID) => `Hub ${systemOfStation(stationID)}`,
    itemStore: () => ({ findItemById: (itemID) => items.get(itemID) || null }),
    listIndustryStacks: (corporationID, stationID = 0) => [...items.values()].filter((item) => item.stationID === (stationID || HQ)),
    getBoard: () => ({ jobs: [], minerals: [] }),
    isMineral: (typeID) => typeID === TRIT,
    tradeHubs: () => [{ stationID: HQ, isHQ: true }, { stationID: HUB, isHQ: false }],
    typeName: (typeID) => ({ [TRIT]: "Tritanium", [RIFTER]: "Rifter" }[typeID] || `type ${typeID}`),
    repo,
    now,
  });
  if (!shared) {
    sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
    if (floor) sales.setFloor({ corporationID: CORP, characterID: CEO, floor });
  }
  const tradeWork = registerTradeWork(queue, sales, {
    workRange, workTrips, ledger, baseStationOf: (corporationID, member) => (rows.get(member.memberID) || {}).base || 0,
  });
  // One corp pass, in the industry worker's order: finished orders close,
  // the producers (work trips, then sales) run, then one dispatch.
  const pass = async () => {
    queue.settle(CORP);
    if (workTrips) await workTrips.tick(CORP);
    await tradeWork.tick(CORP);
    return queue.dispatch(CORP);
  };
  const land = (id) => {
    const row = rows.get(id);
    row.docked = true;
    row.stationID = row.to;
    row.to = null;
  };
  const orders = () => queue.describe(CORP).orders.filter((order) => order.type === "trade");
  const salesOnHand = () => Object.entries(repo.rows).filter(([path]) => path.startsWith(`/sales/${CORP}/`)).map(([, sale]) => sale);
  const trip = (id) => repo.rows[`/workTrips/${CORP}/${id}`] || null;
  return {
    state, sales, queue, ledger, workTrips, calls, items, wallet, rows, repo, clock, pass, land, orders, salesOnHand, trip,
    restart: () => world({ shared: state, trips }),
  };
}

// A sale job's products at the hub, waiting for a trader.
const sellJob = (w, key, typeID, quantity) => w.sales.sellProducts({
  corporationID: CORP, key, typeID, quantity, stationID: HUB,
  stacks: [...w.items.values()].filter((item) => item.typeID === typeID).map((item) => ({ ...item })),
});

test("the trip cost is industry's: a member in range always beats a trip", () => {
  assert.equal(SALES_TRIP_COST, TRIP_COST);
});

test("a floor sale is urgent; the corp's trader in range sells it from its base, and its hold goes", async () => {
  const w = world({
    members: { [TRADER]: { base: stationIn(8), marketing: 2, sub: "trader" } },
    items: [{ itemID: 11, typeID: TRIT, quantity: 5000 }],
    bids: { [`${TRIT}@${HUB}`]: 5 },
    balance: 0,
    floor: 10_000,
  });
  // The producer alone: the order, and nothing sold yet.
  await w.sales.tradeOrders(CORP).then((orders) => {
    assert.equal(orders.length, 1);
    assert.equal(orders[0].orderID, `trade:${HUB}`);
    assert.equal(orders[0].priority, "urgent");
    assert.equal(orders[0].reason, "sell 1 line at Hub 10: 2,000 Tritanium");
  });
  assert.equal(w.calls.sells.length, 0);
  assert.equal(w.salesOnHand()[0].lines[0].stage, "wanted");
  await w.pass();
  assert.equal(w.calls.sells.length, 1);
  const sell = w.calls.sells[0];
  assert.equal(sell.traderID, TRADER);
  assert.equal(sell.standAt, stationIn(8), "it stands at its base, 2 jumps away (Marketing 2)");
  assert.equal(sell.stationID, HUB, "and sells the hub's stack");
  assert.equal(sell.quantity, 2000);
  assert.equal(w.wallet.balance, 10_000);
  assert.equal(w.ledger.holder(CORP, TRADER), null, "instant: the hold went with the sale");
  assert.deepEqual(w.salesOnHand(), []);
  assert.equal(w.sales.recentSales(CORP)[0].lines[0].quantity, 2000);
  await w.pass();
  assert.deepEqual(w.orders(), [], "at the floor: no order");
  assert.equal(w.calls.sells.length, 1);
});

test("a sale job's sale is normal and waits for the queue; without a queue nothing changes", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  assert.equal(await sellJob(w, "job:1", RIFTER, 40), null, "nothing sold on delivery");
  assert.equal(w.calls.sells.length, 0);
  const orders = await w.sales.tradeOrders(CORP);
  assert.equal(orders[0].priority, "normal");
  assert.equal(orders[0].reason, "sell 1 line at Hub 10: 40 Rifter");
  await w.pass();
  assert.equal(w.calls.sells.length, 1);
  assert.equal(w.calls.sells[0].standAt, HUB, "Marketing 0 at the hub itself");
  assert.equal(w.items.has(21), false);
});

test("two lines at one hub make one order and one trip, which sells both on arrival and flies home", async () => {
  const w = world({
    members: { [TRADER]: { base: HQ, marketing: 2, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }, { itemID: 22, typeID: TRIT, quantity: 12000 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000, [`${TRIT}@${HUB}`]: 5 },
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await sellJob(w, "job:2", TRIT, 12000);
  await w.pass();
  const orders = w.orders();
  assert.equal(orders.length, 1, "one order for the hub");
  assert.equal(orders[0].reason, "sell 2 lines at Hub 10: 40 Rifter, 12,000 Tritanium");
  assert.equal(orders[0].state, "assigned");
  assert.equal(w.calls.sells.length, 0, "9 jumps with Marketing 2: not at once");
  // Marketing 2 (5 jumps) reaches the hub (system 10) from system 5: 4 jumps out, not 9.
  assert.equal(w.trip(TRADER).toStationID, stationIn(5));
  assert.equal(w.ledger.holder(CORP, TRADER).kind, "travel");
  await w.pass();
  assert.equal(w.calls.sells.length, 0, "not before it lands");
  w.land(TRADER);
  await w.pass();
  assert.equal(w.calls.sells.length, 2, "both lines on one stop");
  assert.deepEqual(w.calls.sells.map((sell) => [sell.itemID, sell.standAt, sell.stationID]), [[21, stationIn(5), HUB], [22, stationIn(5), HUB]]);
  assert.equal(w.trip(TRADER).stage, "home");
  w.land(TRADER);
  await w.pass();
  assert.equal(w.trip(TRADER), null);
  assert.equal(w.ledger.holder(CORP, TRADER), null);
  await w.pass();
  assert.deepEqual(w.orders(), []);
  assert.deepEqual(w.salesOnHand(), []);
});

test("a Trader out of range does not take the sale at once, and the order says why", async () => {
  const w = world({
    members: { [TRADER]: { base: HQ, marketing: 2, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
    trips: false,
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.equal(w.calls.sells.length, 0);
  const [order] = w.orders();
  assert.equal(order.state, "open");
  assert.equal(order.blockedBy, "no free trader is within Marketing range of Hub 10");
});

test("a Trader in range beats an industrialist in range, and a member in range beats a trip", async () => {
  const w = world({
    members: {
      [OTHER]: { base: HUB, marketing: 0 },
      [TRADER]: { base: stationIn(8), marketing: 2, sub: "trader" },
    },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.equal(w.calls.sells[0].traderID, TRADER, "the Trader, though the industrialist stands at the hub");

  const v = world({
    members: {
      [TRADER]: { base: HQ, marketing: 2, sub: "trader" },
      [OTHER]: { base: HUB, marketing: 0 },
    },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  await sellJob(v, "job:1", RIFTER, 40);
  await v.pass();
  assert.equal(v.calls.sells[0].traderID, OTHER, "an industrialist in range before a Trader's trip");
  assert.equal(v.trip(TRADER), null);
});

test("a Trader on a haul trip is held: it sells nothing until the haul is done, then sells at once", async () => {
  const w = world({
    members: { [TRADER]: { base: stationIn(8), marketing: 2, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  // Its haul trip holds it in the ledger (the queue's free members are the ledger's free ones).
  assert.equal(w.ledger.claim(CORP, TRADER, { kind: "haul", ref: "haul:90000101", label: "Haul" }).success, true);
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.equal(w.calls.sells.length, 0, "no instant work while it holds a haul");
  const [order] = w.orders();
  assert.equal(order.state, "open");
  assert.equal(order.blockedBy, "no free trader or industrialist can take it");
  assert.equal(w.ledger.holder(CORP, TRADER).ref, "haul:90000101", "the haul is not interrupted");
  w.ledger.release(CORP, TRADER, "haul:90000101");
  await w.pass();
  assert.equal(w.calls.sells.length, 1, "home and free: it sells from its base");
  assert.equal(w.calls.sells[0].standAt, stationIn(8));
  assert.equal(w.trip(TRADER), null, "in range: no trip");
});

test("a held line makes no order; it shows in Surplus sales and sells once a bid clears the hold line", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 200000 },
    holdBelow: { [RIFTER]: 250000 },
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.deepEqual(w.orders(), [], "nobody is sent for nothing");
  assert.equal(w.calls.sells.length, 0);
  assert.equal(w.sales.blockedOf(CORP)[0].reason, "HELD");
  assert.equal(w.salesOnHand()[0].lines[0].stage, "wanted", "the line waits");
  w.state.bids[`${RIFTER}@${HUB}`] = 260000;
  await w.pass();
  assert.equal(w.calls.sells.length, 1);
  assert.deepEqual(w.sales.blockedOf(CORP), []);
});

test("bids gone on arrival: the trip ends with nothing sold, the lines wait, and no order until a bid is back", async () => {
  const w = world({
    members: { [TRADER]: { base: HQ, marketing: 2, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }, { itemID: 22, typeID: TRIT, quantity: 12000 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000, [`${TRIT}@${HUB}`]: 5 },
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await sellJob(w, "job:2", TRIT, 12000);
  await w.pass();
  assert.equal(w.trip(TRADER).stage, "out");
  delete w.state.bids[`${RIFTER}@${HUB}`];
  delete w.state.bids[`${TRIT}@${HUB}`];
  w.land(TRADER);
  await w.pass();
  assert.equal(w.calls.sells.length, 0, "nothing to sell into");
  assert.equal(w.trip(TRADER).stage, "home", "it flies home");
  assert.deepEqual(w.salesOnHand().flatMap((sale) => sale.lines.map((line) => [line.itemID, line.stage])).sort(), [[21, "wanted"], [22, "wanted"]]);
  w.land(TRADER);
  await w.pass();
  await w.pass();
  assert.equal(w.trip(TRADER), null);
  assert.deepEqual(w.orders(), [], "no order while no bid buys");
  assert.equal(w.trip(TRADER), null, "no second trip");
  assert.ok(w.salesOnHand().flatMap((sale) => sale.lines).every((line) => line.retryAtMs === undefined), "nor a pause: nobody would have sold them");
  w.state.bids[`${TRIT}@${HUB}`] = 5;
  await w.pass();
  assert.equal(w.orders()[0].reason, "sell 1 line at Hub 10: 12,000 Tritanium", "back once a pass quotes it well");
});

test("a trader across a region border is not used at once; its trip stops in the hub's region", async () => {
  // Base in system 13 (region B), 3 jumps from the hub in region A, Marketing 3 (10 jumps).
  const w = world({
    members: { [TRADER]: { base: stationIn(13), marketing: 3, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
    trips: false,
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.equal(w.calls.sells.length, 0, "eve.js would read region B's book and sell nothing");
  assert.equal(w.orders()[0].blockedBy, "no free trader is within Marketing range of Hub 10");

  const v = world({
    members: { [TRADER]: { base: stationIn(13), marketing: 3, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  await sellJob(v, "job:1", RIFTER, 40);
  await v.pass();
  assert.equal(v.trip(TRADER).toStationID, stationIn(12), "one jump, into region A");
  v.land(TRADER);
  await v.pass();
  assert.equal(v.calls.sells[0].standAt, stationIn(12));
});

test("restart with a line wanted: it sells once, after the restart", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  await sellJob(w, "job:1", RIFTER, 40);
  const r = w.restart();
  await r.pass();
  await r.pass();
  assert.equal(r.calls.sells.length, 1);
  assert.equal(r.items.has(21), false);
  assert.deepEqual(r.salesOnHand(), []);
  // The job is not sold twice when its delivery is settled again.
  await sellJob(r, "job:1", RIFTER, 40);
  await r.pass();
  assert.equal(r.calls.sells.length, 1);
});

test("restart with a line sending: the stack's drop is read once and it is never sent again", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 25 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  // Saved "sending" with 40 before eve.js's call; it sold 15, then the server stopped.
  const key = "dcsell:98000001:job:1";
  w.repo.rows[`/sales/${CORP}/${encodeURIComponent(key)}`] = {
    key, why: "sale job", urgent: false, startedAtMs: T0,
    lines: [{ itemID: 21, typeID: RIFTER, quantity: 15, wanted: 40, price: 300000, value: 4_500_000, traderID: TRADER, flagID: 115, stationID: HUB, stage: "sending", before: 40 }],
  };
  const r = w.restart();
  await r.pass();
  // What the stack lost was sold (15, no second call for it); the 25 the
  // partly sold sale job still wants waited again and sold once, in the same pass.
  assert.deepEqual(r.sales.recentSales(CORP).map((entry) => entry.lines[0].quantity), [25, 15]);
  assert.equal(r.calls.sells.length, 1);
  assert.equal(r.calls.sells[0].quantity, 25);
  await r.pass();
  await r.pass();
  assert.equal(r.calls.sells.length, 1);
  assert.deepEqual(r.salesOnHand(), []);
});

test("restart with a line planned: no call was made, so it waits and sells once", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  const key = "dcsell:98000001:job:1";
  w.repo.rows[`/sales/${CORP}/${encodeURIComponent(key)}`] = {
    key, why: "sale job", urgent: false, startedAtMs: T0,
    lines: [{ itemID: 21, typeID: RIFTER, quantity: 40, wanted: 40, price: 300000, value: 12_000_000, traderID: TRADER, flagID: 115, stationID: HUB, stage: "planned" }],
  };
  const r = w.restart();
  await r.pass();
  await r.pass();
  assert.equal(r.calls.sells.length, 1);
  assert.equal(r.items.has(21), false);
});

test("eve.js answering false counts as nothing sold, whatever the stack says; what the stack lost is never wanted again", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  w.state.answered = false;
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.equal(w.calls.sells.length, 1);
  assert.deepEqual(w.sales.recentSales(CORP), [], "no sale logged");
  assert.deepEqual(w.salesOnHand(), [], "the stack lost all 40: nothing is left to want");
});

test("eve.js answering false with nothing sold: a sale job's line is not lost; it waits out a pause, then sells once", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  w.state.sellsNothing = true;
  await sellJob(w, "job:1", RIFTER, 40);
  await w.pass();
  assert.equal(w.calls.sells.length, 1);
  assert.deepEqual(w.sales.recentSales(CORP), []);
  const [line] = w.salesOnHand()[0].lines;
  assert.equal(line.stage, "wanted", "the line waits again");
  assert.equal(line.quantity, 40);
  assert.equal(line.retryAtMs, T0 + RETRY_MS);
  // No retry storm: no order, no call, while the pause lasts.
  await w.pass();
  await w.pass();
  assert.deepEqual(w.orders(), []);
  assert.equal(w.calls.sells.length, 1);
  w.state.sellsNothing = false;
  w.clock.t += RETRY_MS;
  await w.pass();
  assert.equal(w.calls.sells.length, 2);
  assert.equal(w.items.has(21), false);
  assert.deepEqual(w.salesOnHand(), []);
  assert.equal(w.sales.recentSales(CORP)[0].lines[0].quantity, 40);
});

test("eve.js answering false on a floor sale: the re-plan keeps the pause, then it sells", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 11, typeID: TRIT, quantity: 5000 }],
    bids: { [`${TRIT}@${HUB}`]: 5 },
    balance: 0,
    floor: 10_000,
  });
  w.state.sellsNothing = true;
  await w.pass();
  assert.equal(w.calls.sells.length, 1);
  await w.pass();
  await w.pass();
  assert.equal(w.calls.sells.length, 1, "the floor sale is planned again each pass, but waits out the pause");
  assert.deepEqual(w.orders(), []);
  assert.equal(w.salesOnHand()[0].lines[0].retryAtMs, T0 + RETRY_MS);
  w.state.sellsNothing = false;
  w.clock.t += RETRY_MS;
  await w.pass();
  assert.equal(w.calls.sells.length, 2);
  assert.equal(w.wallet.balance, 10_000);
});

test("restart with a line sending: read back before another line sells from the same stack", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    // eve.js sold 5 of the 15 sent (40 -> 35) before the server stopped.
    items: [{ itemID: 21, typeID: RIFTER, quantity: 35 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  // Another sale wants 10 of the same stack, and is read first.
  const other = "dcsell:98000001:job:0";
  w.repo.rows[`/sales/${CORP}/${encodeURIComponent(other)}`] = {
    key: other, why: "sale job", urgent: false, startedAtMs: T0,
    lines: [{ itemID: 21, typeID: RIFTER, quantity: 10, flagID: 115, stationID: HUB, stage: "wanted", wantedAtMs: T0 }],
  };
  const key = "dcsell:98000001:job:1";
  w.repo.rows[`/sales/${CORP}/${encodeURIComponent(key)}`] = {
    key, why: "sale job", urgent: false, startedAtMs: T0,
    lines: [{ itemID: 21, typeID: RIFTER, quantity: 15, wanted: 15, price: 300000, value: 4_500_000, traderID: TRADER, flagID: 115, stationID: HUB, stage: "sending", before: 40 }],
  };
  const r = w.restart();
  // A trader at the hub (a trip resumed on arrival, before the producer's pass).
  await r.sales.tradeStart(CORP, { orderID: `trade:${HUB}`, payload: { stationID: HUB } }, { memberID: TRADER }, { standAt: HUB });
  const logged = r.sales.recentSales(CORP).map((entry) => entry.lines[0].quantity).sort((a, b) => a - b);
  // The cut-off call sold 5 (not 15: the other sale's 10 is not counted as
  // its own); then the other sale's 10 and the 10 it still wants sell once each.
  assert.deepEqual(logged, [5, 10, 10]);
  assert.equal(r.calls.sells.length, 2);
  assert.equal(r.items.get(21).quantity, 15);
});

test("trader.sell: on the queue the session stands at standAt; without it, at the sale's station as before", async () => {
  const sessions = [];
  const trader = createTrader({
    realMarket: { bidsFor: async () => [{ price: 10, quantity: 100, minVolume: 1 }], historyLow: async () => 0 },
    standIn: {
      rolesFor: () => 1n,
      sessionFor: (characterID, options) => {
        sessions.push([characterID, options.stationID]);
        return { success: true, data: { session: { characterID, stationID: options.stationID } } };
      },
    },
    marketProxy: { Handle_PlaceMultiSellOrder: async () => true },
    taxRateFor: (traderID) => (traderID === TRADER ? 0.02 : 0.08),
    pickTrader: () => ({ memberID: OTHER }),
    getCorporationRecord: () => ({ stationID: HQ }),
    traderRole: 2n,
  });
  await trader.sell({ corporationID: CORP, traderID: TRADER, itemID: 1, typeID: TRIT, quantity: 5, price: 10, flagID: 115, stationID: HUB, standAt: stationIn(8) });
  await trader.sell({ corporationID: CORP, traderID: TRADER, itemID: 1, typeID: TRIT, quantity: 5, price: 10, flagID: 115, stationID: HUB });
  await trader.sell({ corporationID: CORP, traderID: TRADER, itemID: 1, typeID: TRIT, quantity: 5, price: 10, flagID: 115 });
  assert.deepEqual(sessions, [[TRADER, stationIn(8)], [TRADER, HUB], [TRADER, undefined]]);
  // A quote for the chosen member uses its sales tax; without one, the window's trader.
  assert.equal((await trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 10, urgent: true, traderID: TRADER })).taxRate, 0.02);
  assert.equal((await trader.quote({ corporationID: CORP, typeID: TRIT, quantity: 10, urgent: true })).traderID, OTHER);
});

test("lines waiting at a trade hub are reported for sale there, so the planner keeps them at the hub", async () => {
  const w = world({
    members: {},
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }, { itemID: 22, typeID: TRIT, quantity: 12000 }],
    bids: {},
  });
  await sellJob(w, "job:1", RIFTER, 30);
  await w.pass();
  assert.equal(w.salesOnHand()[0].lines[0].stage, "wanted", "no buyer: it waits");
  assert.deepEqual([...w.sales.wantedAt(CORP, HUB)], [[21, 30]], "only the 30 a sale wants; the Tritanium is not");
  assert.equal(w.sales.wantedAt(CORP, HQ).size, 0, "another station's lines are not this one's");
});

// ---- pauses (a trade visit leaves what it does not sell as it is) ----

const MIN = 60_000;
const lineOf = (w, itemID) => w.salesOnHand().flatMap((sale) => sale.lines).find((line) => line.itemID === itemID) || null;

test("trade visits less than 30 minutes apart never extend a pause: the line is tried again when it is over", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: TRIT, quantity: 100 }],
    bids: { [`${TRIT}@${HUB}`]: 5, [`${RIFTER}@${HUB}`]: 300000 },
  });
  await sellJob(w, "job:1", TRIT, 100);
  w.state.sellsNothing = true;
  await w.pass();
  w.state.sellsNothing = false;
  const pausedUntil = T0 + RETRY_MS;
  assert.equal(lineOf(w, 21).retryAtMs, pausedUntil, "a failed sale pauses it");
  // Nobody buys Tritanium meanwhile; a Rifter sells at the hub every ten minutes.
  delete w.state.bids[`${TRIT}@${HUB}`];
  for (let visit = 1; visit <= 2; visit += 1) {
    w.clock.t = T0 + visit * 10 * MIN;
    const itemID = 30 + visit;
    w.items.set(itemID, { itemID, typeID: RIFTER, quantity: 1, ownerID: CORP, stationID: HUB, flagID: 119 });
    const sold = w.calls.sells.length;
    await sellJob(w, `job:r${visit}`, RIFTER, 1);
    await w.pass();
    assert.equal(w.calls.sells.length, sold + 1, "a trade visit");
    assert.equal(lineOf(w, 21).retryAtMs, pausedUntil, "the pause is not renewed");
  }
  w.state.bids[`${TRIT}@${HUB}`] = 5;
  w.clock.t = pausedUntil;
  await w.pass();
  assert.equal(lineOf(w, 21), null, "sold as soon as its pause is over");
});

test("a trade visit leaves a line whose bid is under its stop as it is: no pause, its sale runs kept", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: TRIT, quantity: 100 }, { itemID: 22, typeID: RIFTER, quantity: 1 }],
    bids: { [`${TRIT}@${HUB}`]: 5, [`${RIFTER}@${HUB}`]: 300000 },
    holdBelow: { [TRIT]: 9 },
  });
  await sellJob(w, "job:1", TRIT, 100);
  await sellJob(w, "job:2", RIFTER, 1);
  const { key } = w.salesOnHand().find((sale) => sale.lines[0].itemID === 21);
  // A sale run took 40 of it.
  assert.equal(w.sales.handOff(CORP, key, 21, 40, "run-1"), true);
  const before = { ...lineOf(w, 21) };
  assert.deepEqual([before.quantity, before.runs], [60, ["run-1"]]);
  await w.pass();
  assert.equal(w.calls.sells.length, 1, "the Rifter sold");
  assert.deepEqual(lineOf(w, 21), before);
  w.sales.handOff(CORP, key, 21, 40, "run-1");
  assert.equal(lineOf(w, 21).quantity, 60, "the run's hand-off again, after a restart, takes nothing more");
});

test("a line the chosen trader cannot sell but the window's trader would pauses, so nobody is sent for it again at once", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  w.state.cannotSell = [TRADER];
  await sellJob(w, "job:1", RIFTER, 40);
  const { key } = w.salesOnHand()[0];
  w.sales.handOff(CORP, key, 21, 10, "run-1");
  await w.pass();
  assert.equal(w.calls.sells.length, 0);
  assert.equal(lineOf(w, 21).retryAtMs, T0 + RETRY_MS);
  assert.deepEqual(lineOf(w, 21).runs, ["run-1"], "the rewrite keeps its sale runs");
  w.clock.t += MIN;
  await w.pass();
  assert.deepEqual(w.orders().filter((order) => order.state === "open"), [], "no order while it pauses");
});

test("a line's sale runs survive a restart's read-back, a failed sale and the floor sale's re-plan", async () => {
  const made = () => world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
  });
  const cut = made();
  cut.repo.rows[`/sales/${CORP}/s1`] = { key: "s1", why: "sale job", urgent: false, startedAtMs: T0, lines: [{ itemID: 21, typeID: RIFTER, quantity: 30, wanted: 30, flagID: 119, stationID: HUB, stage: "planned", wantedAtMs: T0, runs: ["run-1"] }] };
  await cut.sales.tradeOrders(CORP);
  assert.deepEqual([lineOf(cut, 21).stage, lineOf(cut, 21).runs], ["wanted", ["run-1"]]);
  cut.state.sellsNothing = true;
  await cut.pass();
  assert.deepEqual([lineOf(cut, 21).retryAtMs > 0, lineOf(cut, 21).runs], [true, ["run-1"]]);

  const floor = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 31, typeID: TRIT, quantity: 1000 }],
    bids: { [`${TRIT}@${HUB}`]: 5 }, balance: 0, floor: 2_000,
  });
  await floor.sales.tradeOrders(CORP);
  const [sale] = floor.salesOnHand();
  floor.sales.handOff(CORP, sale.key, 31, 100, "run-2");
  await floor.sales.tradeOrders(CORP);
  assert.deepEqual(lineOf(floor, 31).runs, ["run-2"]);
});

test("the window's quote is read only for a line another trader's stop holds, once for stacks alike", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }, { itemID: 22, typeID: RIFTER, quantity: 40 }, { itemID: 23, typeID: TRIT, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000, [`${TRIT}@${HUB}`]: 5 },
  });
  await sellJob(w, "job:1", RIFTER, 80);
  await sellJob(w, "job:2", TRIT, 40);
  const visit = async (memberID) => {
    w.calls.quotes.length = 0;
    await w.sales.tradeStart(CORP, { orderID: `trade:${HUB}`, payload: { stationID: HUB } }, { memberID });
    return w.calls.quotes.filter((request) => request.traderID === undefined).map((request) => request.typeID);
  };
  delete w.state.bids[`${TRIT}@${HUB}`]; // gone for anybody
  w.state.cannotSell = [TRADER];
  assert.deepEqual(await visit(TRADER), [RIFTER], "two stacks of 40, one read; Tritanium has no buyer, none");
  assert.ok(lineOf(w, 21).retryAtMs && lineOf(w, 22).retryAtMs && !lineOf(w, 23).retryAtMs);
});

test("the window's own trader is never asked against itself: what it cannot sell is left as it is", async () => {
  const w = world({
    members: { [TRADER]: { base: HUB, marketing: 0, sub: "trader" } },
    items: [{ itemID: 21, typeID: RIFTER, quantity: 40 }],
    bids: { [`${RIFTER}@${HUB}`]: 300000 },
    holdBelow: { [RIFTER]: 400000 },
    windowTrader: TRADER,
  });
  await sellJob(w, "job:1", RIFTER, 40);
  await w.sales.tradeStart(CORP, { orderID: `trade:${HUB}`, payload: { stationID: HUB } }, { memberID: TRADER });
  assert.deepEqual(w.calls.quotes.map((request) => request.traderID), [TRADER]);
  assert.equal(lineOf(w, 21).retryAtMs, undefined);
});
