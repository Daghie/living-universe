"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMarketSight } = require("../src/_secondary/playerCorporations/market/marketSight");
const { createPriceBoard } = require("../src/_secondary/playerCorporations/market/priceBoard");
const { DEFAULT_RESERVE, MAX_FLOOR, createSurplusSales, reserveOf, surplusStacks } = require("../src/_secondary/playerCorporations/jobs/surplusSales");

const CORP = 98000001;
const CEO = 1;
const VELD = 1230;
const TRIT = 34;
const PYE = 35;
const isMineral = (typeID) => typeID === TRIT || typeID === PYE;
// The test stacks sit in the trade division unless they say otherwise (V-4:
// only its stacks are listed as unsold); industryFlag is 115.
const TRADE_FLAG = 119;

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

function setup({ balance = 100, stacks, board, bids, useLastWeek, extra = {}, regionName } = {}) {
  const repo = memRepo();
  const items = new Map((stacks || [
    { itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000 },
    { itemID: 12, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 5000 },
  ]).map((item) => [item.itemID, { flagID: TRADE_FLAG, ...item }]));
  const wallet = { balance };
  const corpWallet = { getBalance: () => wallet.balance };
  // Raw's sell window, as the trader drives it: the stack shrinks and the
  // master wallet is paid at the bid.
  const price = bids || { [VELD]: 10, [TRIT]: 5 };
  const calls = { quotes: [], sells: [] };
  const trader = {
    quote: async (request) => {
      calls.quotes.push(request);
      if (!price[request.typeID]) return { ok: false, reason: "NO_BUYER" };
      return { ok: true, price: price[request.typeID], quantity: request.quantity, value: price[request.typeID] * request.quantity, taxRate: 0, traderID: 2129000109 };
    },
    sell: async (request) => {
      calls.sells.push(request);
      const item = items.get(request.itemID);
      const sold = Math.min(item ? item.quantity : 0, request.quantity);
      if (item) item.quantity -= sold;
      if (item && !item.quantity) items.delete(request.itemID);
      wallet.balance += sold * request.price;
      return { success: true, data: { answered: sold > 0 } };
    },
  };
  let nowMs = 5000;
  const make = () => createSurplusSales({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 60003760 } : null),
    corpWallet,
    trader,
    industryFlag: () => 115,
    tradeFlag: () => TRADE_FLAG,
    regionName: regionName || (() => "The Forge"),
    itemStore: () => ({ findItemById: (itemID) => items.get(itemID) || null }),
    listIndustryStacks: () => [...items.values()],
    getBoard: () => board || { jobs: [{ inputs: [{ typeID: TRIT, quantity: 2000 }] }], minerals: [] },
    isMineral,
    isOre: (typeID) => typeID === VELD,
    useLastWeek: useLastWeek ? (corporationID, stationID) => (typeof useLastWeek === "function" ? useLastWeek(stationID) : useLastWeek) : undefined,
    typeName: (typeID) => ({ [VELD]: "Veldspar", [TRIT]: "Tritanium" }[typeID] || `type ${typeID}`),
    repo,
    now: () => nowMs,
    ...extra,
  });
  return { sales: make(), make, items, wallet, calls, repo, setNow: (value) => { nowMs = value; } };
}

test("surplus: ore only while no minerals are short, minerals above what the board's batches use", () => {
  const stacks = [
    { itemID: 12, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 5000 },
    { itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000 },
    { itemID: 13, typeID: PYE, categoryID: 4, ownerID: CORP, quantity: 100 },
    { itemID: 14, typeID: 600, categoryID: 6, ownerID: CORP, quantity: 1, singleton: 1 },
  ];
  const board = { jobs: [{ inputs: [{ typeID: TRIT, quantity: 2000 }, { typeID: PYE, quantity: 100 }] }], minerals: [] };
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, corporationID: CORP }), [
    { itemID: 11, typeID: VELD, quantity: 1000 },
    { itemID: 12, typeID: TRIT, quantity: 3000 },
  ]);
  const short = { ...board, minerals: [{ typeID: 36, short: 10 }] };
  assert.deepEqual(surplusStacks({ stacks, board: short, isMineral, corporationID: CORP }), [{ itemID: 12, typeID: TRIT, quantity: 3000 }]);
});

test("surplus: the floor sale keeps what the sale material goals brought in (V-9)", () => {
  const stacks = [{ itemID: 12, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 5000 }];
  const board = { jobs: [{ inputs: [{ typeID: TRIT, quantity: 2000 }] }], minerals: [], saleHeld: { [TRIT]: 1200 } };
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, corporationID: CORP }), [{ itemID: 12, typeID: TRIT, quantity: 1800 }]);
});

test("only the CEO sets the floor; 0 sells nothing", async () => {
  const { sales, make, items } = setup();
  assert.equal(sales.setFloor({ corporationID: CORP, characterID: 2, floor: 10 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(sales.setFloor({ corporationID: CORP, characterID: CEO, floor: -5 }).errorMsg, "PLAYER_CORP_FLOOR_INVALID");
  assert.equal(await sales.tick(CORP), null);
  assert.equal(items.get(11).quantity, 1000);
  assert.deepEqual(sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 6000 }), { success: true, data: { floor: 6000 } });
  assert.equal(make().floorOf(CORP), 6000);
});

test("the floor takes hundreds of billions; no 2 billion or 100 billion cap", () => {
  const { sales, make } = setup();
  assert.deepEqual(sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 500_000_000_000 }), { success: true, data: { floor: 500_000_000_000 } });
  assert.equal(make().floorOf(CORP), 500_000_000_000);
  assert.equal(sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1.5 }).errorMsg, "PLAYER_CORP_FLOOR_INVALID");
  assert.equal(sales.setFloor({ corporationID: CORP, characterID: CEO, floor: MAX_FLOOR }).success, true);
  assert.equal(sales.setFloor({ corporationID: CORP, characterID: CEO, floor: MAX_FLOOR + 1 }).errorMsg, "PLAYER_CORP_FLOOR_INVALID");
});

// b32 (order 57, R19 W4): the Trade division may share the Industry division. A stack there is listed and sold once:
// the same sale as with a separate trade division, never a second pass over the same stack.
test("Industry and Trade on one division: each stack is sold once, just enough to reach the floor", async () => {
  const stacks = [
    { itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000, flagID: 115 },
    { itemID: 12, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 5000, flagID: 115 },
  ];
  const { sales, items, wallet, calls } = setup({ balance: 100, stacks, extra: { tradeFlag: () => 115 } });
  sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 12100 });
  assert.deepEqual(await sales.tick(CORP), { sold: 12000 });
  assert.equal(items.has(11), false);
  assert.equal(items.get(12).quantity, 4600, "400 Tritanium once, not twice");
  assert.equal(wallet.balance, 12100);
  assert.deepEqual(calls.sells.map((sell) => [sell.itemID, sell.quantity]), [[11, 1000], [12, 400]]);
  assert.equal(await sales.tick(CORP), null, "at the floor: nothing more");
});

test("below the floor the trader sells ore first, then minerals, into any bid, just enough to reach it", async () => {
  const { sales, items, wallet, calls } = setup({ balance: 100 });
  sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 12100 });
  // Gap 12,000: all 1,000 Veldspar (10,000), then 400 Tritanium (2,000).
  assert.deepEqual(await sales.tick(CORP), { sold: 12000 });
  assert.equal(items.has(11), false);
  assert.equal(items.get(12).quantity, 4600);
  assert.equal(wallet.balance, 12100);
  assert.equal(calls.quotes.every((quote) => quote.urgent === true), true, "below the floor: any bid");
  assert.deepEqual(calls.sells.map((sell) => [sell.itemID, sell.quantity, sell.price, sell.flagID, sell.traderID]),
    [[11, 1000, 10, 115, 2129000109], [12, 400, 5, 115, 2129000109]]);
  assert.deepEqual(sales.recentSales(CORP)[0].lines, [
    { typeID: VELD, name: "Veldspar", quantity: 1000 }, { typeID: TRIT, name: "Tritanium", quantity: 400 },
  ]);
  // At the floor: nothing more.
  assert.equal(await sales.tick(CORP), null);
});

test("a restart mid-sale reads the stack: what it lost was sold, and a call that never ran sold nothing", async () => {
  const { make, items, repo } = setup({ balance: 0 });
  // Saved before raw's call; raw sold 600 of the 1,000 Veldspar, then the server stopped.
  repo.rows[`/sales/${CORP}/dcsale%3A1`] = { key: "dcsale:1", why: "below the wallet floor", startedAtMs: 4000, lines: [
    { itemID: 11, typeID: VELD, quantity: 1000, price: 10, value: 10000, traderID: 2129000109, flagID: 115, stage: "sending", before: 1000 },
    { itemID: 12, typeID: TRIT, quantity: 100, price: 5, value: 500, traderID: 2129000109, flagID: 115, stage: "sending", before: 5000 },
  ] };
  items.get(11).quantity = 400;
  const sales = make();
  await sales.tick(CORP);
  assert.equal(repo.rows[`/sales/${CORP}/dcsale%3A1`], undefined, "settled");
  assert.deepEqual(sales.recentSales(CORP)[0], { atMs: 4000, value: 6000, lines: [{ typeID: VELD, name: "Veldspar", quantity: 600 }] });
  assert.equal(items.get(12).quantity, 5000, "the Tritanium line was never sent again");
});

test("no buyer: nothing is sold and the Programs page says why", async () => {
  const { sales, items, calls } = setup({ balance: 0, bids: { [TRIT]: 5 } });
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1000 });
  await sales.tick(CORP);
  assert.equal(items.get(11).quantity, 1000);
  assert.deepEqual(sales.blockedOf(CORP), [{ typeID: VELD, name: "Veldspar", reason: "NO_BUYER", text: "No buyer for Veldspar in The Forge", atMs: 5000, items: [{ itemID: 11, quantity: 750 }] }], "the stack it would have sold: 1,000 less the 25% kept");
  assert.deepEqual(calls.sells.map((sell) => sell.itemID), [12], "Tritanium still sells");
});

test("a sale job's products are sold at once, whatever the wallet holds, holding below the 30-day low", async () => {
  const { sales, items, wallet, calls } = setup({ balance: 1e9, stacks: [{ itemID: 31, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 300 }] });
  const sold = await sales.sellProducts({ corporationID: CORP, key: "job:900", typeID: TRIT, quantity: 200, stacks: [...items.values()] });
  assert.equal(sold, 1000);
  assert.equal(items.get(31).quantity, 100);
  assert.equal(wallet.balance, 1e9 + 1000);
  assert.equal(calls.quotes[0].urgent, false);
});

test("stock kept back: ore and gas keep the share, minerals the board plus the larger of the share and 7 days of use", () => {
  const GAS = 25268;
  const stacks = [
    { itemID: 21, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 600 },
    { itemID: 22, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 400 },
    { itemID: 23, typeID: GAS, categoryID: 4, ownerID: CORP, quantity: 100 },
    { itemID: 24, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 6000 },
    { itemID: 25, typeID: PYE, categoryID: 4, ownerID: CORP, quantity: 1000 },
  ];
  const board = { jobs: [{ inputs: [{ typeID: TRIT, quantity: 2000 }] }], minerals: [] };
  const isGas = (typeID) => typeID === GAS;
  // 25%: Veldspar keeps 250 from item 21 first; gas keeps 25; Tritanium keeps
  // 2,000 for the board + max(1,000, 500 used); Pyerite max(250, 600 used).
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, isGas, corporationID: CORP, reservePercent: 25, useLastWeek: { [TRIT]: 500, [PYE]: 600 } }), [
    { itemID: 21, typeID: VELD, quantity: 350 },
    { itemID: 22, typeID: VELD, quantity: 400 },
    { itemID: 23, typeID: GAS, quantity: 75 },
    { itemID: 24, typeID: TRIT, quantity: 3000 },
    { itemID: 25, typeID: PYE, quantity: 400 },
  ]);
  // 100% keeps everything; 0% is the old rule.
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, isGas, corporationID: CORP, reservePercent: 100 }), []);
  assert.equal(surplusStacks({ stacks, board, isMineral, isGas, corporationID: CORP, reservePercent: 0 }).length, 5);
  // 0% keeps nothing back, not even 7 days of use.
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, isGas, corporationID: CORP, reservePercent: 0, useLastWeek: { [TRIT]: 500, [PYE]: 600 } })
    .map((line) => line.quantity), [600, 400, 100, 4000, 1000]);
  assert.deepEqual(reserveOf({ stock: { [TRIT]: 6000 }, board, percent: 0, useLastWeek: { [TRIT]: 1500 }, isMineral }), {});
  assert.deepEqual(reserveOf({ stock: { [VELD]: 1000, [TRIT]: 6000, 999: 50 }, board, percent: 25, useLastWeek: { [TRIT]: 1500 }, isMineral, isOre: (typeID) => typeID === VELD }),
    { [VELD]: 250, [TRIT]: 1500 });
});

test("the CEO sets the share kept back, 0 to 100, 25 by default; a tick keeps it", async () => {
  const { sales, make, items } = setup({ balance: 0, useLastWeek: { [TRIT]: 100 } });
  assert.equal(sales.reservePercentOf(CORP), DEFAULT_RESERVE);
  assert.equal(sales.setReserve({ corporationID: CORP, characterID: 2, percent: 10 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  for (const bad of [-1, 101, 2.5, "x"]) assert.equal(sales.setReserve({ corporationID: CORP, characterID: CEO, percent: bad }).errorMsg, "PLAYER_CORP_RESERVE_INVALID");
  assert.deepEqual(sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 50 }), { success: true, data: { percent: 50 } });
  assert.equal(make().reservePercentOf(CORP), 50);
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 10_000_000 });
  await sales.tick(CORP);
  // 1,000 Veldspar keeps 500; 5,000 Tritanium keeps 2,000 (board) + 1,500 (half the rest).
  assert.equal(items.get(11).quantity, 500);
  assert.equal(items.get(12).quantity, 3500);
  assert.deepEqual(sales.reserveByType(CORP, { [VELD]: 1000, [TRIT]: 5000 }, { jobs: [{ inputs: [{ typeID: TRIT, quantity: 2000 }] }] }), { [VELD]: 500, [TRIT]: 1500 });
});

test("an office keeps its own 7 days of use, not the whole corp's", () => {
  const { sales } = setup({ balance: 0, useLastWeek: (stationID) => (stationID === 60015227 ? { [TRIT]: 4000 } : { [TRIT]: 9000 }) });
  sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 1 });
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1000 });
  const stacks = [{ itemID: 31, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 7000 }];
  // Board keeps 2,000; this office used 4,000: 1,000 for the trade hub.
  assert.deepEqual(sales.surplusAt(CORP, stacks, 60015227), [{ itemID: 31, typeID: TRIT, quantity: 1000 }]);
  assert.deepEqual(sales.surplusAt(CORP, stacks), []);
});

test("PI goods are surplus only above the planner's stock target; a PI good with no target is kept", () => {
  const ROBOTICS = 9848;
  const NODE = 2867;
  const isPi = (typeID) => typeID === ROBOTICS || typeID === NODE;
  const stacks = [
    { itemID: 31, typeID: ROBOTICS, categoryID: 17, ownerID: CORP, quantity: 70 },
    { itemID: 32, typeID: ROBOTICS, categoryID: 17, ownerID: CORP, quantity: 50 },
    { itemID: 33, typeID: NODE, categoryID: 17, ownerID: CORP, quantity: 9 },
  ];
  const board = { minerals: [], iceProducts: [] };
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, corporationID: CORP, isPi, piTargets: { [ROBOTICS]: 100 } }),
    [{ itemID: 32, typeID: ROBOTICS, quantity: 20 }], "the first stack is kept whole, the target eats into the second");
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, corporationID: CORP, isPi, piTargets: { [ROBOTICS]: 500 } }), []);
  assert.deepEqual(surplusStacks({ stacks, board, isMineral, corporationID: CORP, isPi }), [], "no targets known: nothing sold");
});

// ---- selling outside the HQ region: seen regions and the price board (S-2) ----

const HQ_REGION = 10000001;
const REGION_B = 10000002;
const REGION_C = 10000003;
const SIGHT_T0 = 1_000_000_000;

// A corp that has seen some regions; the daemon's books are `books`.
function regional({ seen = [HQ_REGION], books = {}, bids, extra = {}, stacks } = {}) {
  const clock = { t: SIGHT_T0 };
  const marketSight = createMarketSight({ now: () => clock.t });
  const asked = [];
  const priceBoard = createPriceBoard({
    now: () => clock.t,
    sight: marketSight,
    realMarket: {
      regionBids: async (typeID, regionID) => {
        asked.push([regionID, typeID]);
        return books[`${regionID}:${typeID}`] || [];
      },
    },
  });
  for (const regionID of seen) marketSight.see(CORP, regionID);
  const regionNames = { 60003760: "The Forge", 60000011: "Region B", 60000021: "Region C" };
  const world = setup({
    balance: 0,
    ...(stacks ? { stacks } : {}),
    bids: bids || { [TRIT]: 5 },
    regionName: (stationID) => regionNames[stationID] || "The Forge",
    extra: {
      marketSight,
      priceBoard,
      regionOf: (stationID) => ({ 60003760: HQ_REGION, 60003761: HQ_REGION, 60000011: REGION_B, 60000021: REGION_C }[stationID] || 0),
      regionNameByID: (regionID) => ({ [HQ_REGION]: "The Forge", [REGION_B]: "Region B", [REGION_C]: "Region C" }[regionID] || null),
      ...extra,
    },
  });
  world.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 10_000_000 });
  const veldQuotes = () => world.calls.quotes.filter((quote) => quote.typeID === VELD).length;
  const veldText = () => world.sales.blockedOf(CORP).find((line) => line.typeID === VELD).text;
  return { ...world, clock, marketSight, priceBoard, asked, veldQuotes, veldText };
}

test("a type nobody buys at home but another seen region does: the Programs page says where and for how much", async () => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    books: { [`${REGION_B}:${VELD}`]: [{ price: 1234567, quantity: 50, stationID: 60000011 }] },
  });
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in The Forge", "the board has not read yet: the old words");
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in The Forge; Region B pays 1,234,567 ISK");
  assert.equal(w.calls.sells.some((sell) => sell.typeID === VELD), false, "nothing is sold outside the HQ region yet");
});

test("another region's bid is named by its region, even at a station nobody knows", async () => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    books: { [`${REGION_B}:${VELD}`]: [{ price: 50, quantity: 5, stationID: 1040000001, solarSystemID: 30000002 }] },
  });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in The Forge; Region B pays 50 ISK");
});

test("a bid in the line's own region but out of its reach is not named as that region paying", async () => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    books: {
      [`${HQ_REGION}:${VELD}`]: [{ price: 9, quantity: 5, stationID: 60003761 }],
      [`${REGION_B}:${VELD}`]: [{ price: 7, quantity: 5, stationID: 60000011 }],
    },
  });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in reach of station 60003760; elsewhere in The Forge pays 9 ISK");
});

test("a held type's bids are read on the board too: another region may pay above the hold line", async () => {
  const quote = async (request) => {
    if (request.typeID === VELD) return { ok: false, reason: "HELD", bestNet: 4, holdBelow: 6 };
    return { ok: true, price: 5, quantity: request.quantity, value: 5 * request.quantity, taxRate: 0, traderID: 2129000109 };
  };
  const held = regional({ seen: [HQ_REGION, REGION_B], extra: { trader: { quote, sell: async () => ({ success: true, data: { answered: true } }) } } });
  await held.sales.tick(CORP);
  await held.priceBoard.refresh(CORP, [TRIT]); // settles any refresh the pass started
  assert.deepEqual(held.asked.filter(([, typeID]) => typeID === VELD).map(([regionID]) => regionID).sort(), [HQ_REGION, REGION_B]);
  assert.match(held.veldText(), /^Holding Veldspar/, "a held line's text names no other region");
});

test("a type nobody buys in any seen region says how many were looked at", async () => {
  const w = regional({ seen: [HQ_REGION, REGION_B, REGION_C] });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in the 3 regions seen in the last day");
});

test("the unsold surplus for scout trips: types no seen region buys, or held, by what their stacks still hold", async () => {
  const w = regional({ seen: [HQ_REGION, REGION_B] });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]); // settles the read the pass started
  assert.deepEqual(w.sales.unsoldLines(CORP), [{ typeID: VELD, quantity: 750, minPrice: 0 }]);
  w.items.get(11).quantity = 300;
  assert.deepEqual(w.sales.unsoldLines(CORP), [{ typeID: VELD, quantity: 300, minPrice: 0 }], "capped by what the stack holds now");
  w.marketSight.see(CORP, REGION_C);
  assert.deepEqual(w.sales.unsoldLines(CORP), [], "a region seen but not read yet may buy it");
  await w.priceBoard.refresh(CORP, [VELD]);
  assert.equal(w.sales.unsoldLines(CORP).length, 1);
  w.setNow(5000 + 2 * 60 * 60 * 1000); // the sales' clock
  assert.deepEqual(w.sales.unsoldLines(CORP), [], "a line no pass noted for two hours: nothing tries to sell it any more");

  const bought = regional({ seen: [HQ_REGION, REGION_B], books: { [`${REGION_B}:${VELD}`]: [{ price: 50, quantity: 5, stationID: 60000011 }] } });
  await bought.sales.tick(CORP);
  await bought.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual(bought.sales.unsoldLines(CORP), [], "Region B buys it: not unsold");

  const quote = async (request) => {
    if (request.typeID === VELD) return { ok: false, reason: "HELD", bestNet: 4, holdBelow: 6 };
    return { ok: true, price: 5, quantity: request.quantity, value: 5 * request.quantity, taxRate: 0, traderID: 2129000109 };
  };
  const held = regional({ seen: [HQ_REGION, REGION_B], extra: { trader: { quote, sell: async () => ({ success: true, data: { answered: true } }) } } });
  await held.sales.tick(CORP);
  assert.deepEqual(held.sales.unsoldLines(CORP), [{ typeID: VELD, quantity: 750, minPrice: 6 / 0.92 }], "held counts, with its hold line");
  await held.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual(held.sales.unsoldLines(CORP), [{ typeID: VELD, quantity: 750, minPrice: 6 / 0.92 }], "no seen region bids at all");

  const heldLow = regional({ seen: [HQ_REGION, REGION_B], books: { [`${REGION_B}:${VELD}`]: [{ price: 5, quantity: 5, stationID: 60000011 }] }, extra: { trader: { quote, sell: async () => ({ success: true, data: { answered: true } }) } } });
  await heldLow.sales.tick(CORP);
  await heldLow.priceBoard.refresh(CORP, [VELD]);
  assert.equal(heldLow.sales.unsoldLines(CORP).length, 1, "Region B's bid is under the hold line: still unsold");
  const heldHigh = regional({ seen: [HQ_REGION, REGION_B], books: { [`${REGION_B}:${VELD}`]: [{ price: 7, quantity: 5, stationID: 60000011 }] }, extra: { trader: { quote, sell: async () => ({ success: true, data: { answered: true } }) } } });
  await heldHigh.sales.tick(CORP);
  await heldHigh.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual(heldHigh.sales.unsoldLines(CORP), [], "Region B pays above the hold line: not unsold");
});

test("a pressed-out line is unsold although a seen region's bid reaches its stop, unless the sale-run route would carry it there (V-10)", async () => {
  const quote = async (request) => {
    if (request.typeID === VELD) return { ok: false, reason: "HELD", pressed: true, bestNet: 7, holdBelow: 6 };
    return { ok: true, price: 5, quantity: request.quantity, value: 5 * request.quantity, taxRate: 0, traderID: 2129000109 };
  };
  const sale = async () => ({ success: true, data: { answered: true } });
  const books = { [`${REGION_B}:${VELD}`]: [{ price: 7, quantity: 5, stationID: 60000011 }] };
  const stuck = regional({ seen: [HQ_REGION, REGION_B], books, extra: { trader: { quote, sell: sale } } });
  await stuck.sales.tick(CORP);
  await stuck.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual(stuck.sales.unsoldLines(CORP), [{ typeID: VELD, quantity: 750, minPrice: 6 / 0.92 }], "the gross bid reaches 6, but the corp's own sales pressed it out");

  const carried = regional({ seen: [HQ_REGION, REGION_B], books, extra: { trader: { quote, sell: sale } } });
  await carried.sales.tick(CORP);
  await carried.priceBoard.refresh(CORP, [VELD]);
  carried.sales.useSaleRuns({ route: { choose: () => ({ home: false, regionID: REGION_B, stationID: 60000011 }) } });
  assert.deepEqual(carried.sales.unsoldLines(CORP), [], "a run can take it to a region that still nets over its stop");
});

test("a held line's minPrice is its net stop grossed up by the sales tax, so a bid netting under the stop is no buyer (V-10)", async () => {
  const quote = async (request) => {
    if (request.typeID === VELD) return { ok: false, reason: "HELD", bestNet: 4, holdBelow: 6 };
    return { ok: true, price: 5, quantity: request.quantity, value: 5 * request.quantity, taxRate: 0, traderID: 2129000109 };
  };
  const sale = async () => ({ success: true, data: { answered: true } });
  // 6.2 gross nets 5.7 at 8% tax: under the stop of 6.
  const w = regional({ seen: [HQ_REGION, REGION_B], books: { [`${REGION_B}:${VELD}`]: [{ price: 6.2, quantity: 5, stationID: 60000011 }] }, extra: { trader: { quote, sell: sale }, salesTax: () => 0.08 } });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual(w.sales.unsoldLines(CORP), [{ typeID: VELD, quantity: 750, minPrice: 6 / 0.92 }]);
});

test("the board is read for every type a pass tried to sell, those that found no buyer first, and for seen regions only", async () => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    books: { [`${REGION_C}:${VELD}`]: [{ price: 99, quantity: 5, stationID: 60000021 }] },
  });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual(w.asked.filter(([, typeID]) => typeID === VELD).map(([regionID]) => regionID).sort(), [HQ_REGION, REGION_B]);
  assert.deepEqual(w.asked.filter(([, typeID]) => typeID === TRIT).map(([regionID]) => regionID).sort(), [HQ_REGION, REGION_B],
    "Tritanium sells at home and is read all the same: another region may pay more");
  assert.equal(w.asked[0][1], VELD, "the type nobody buys is read first");
  assert.equal(w.asked.some(([regionID]) => regionID === REGION_C), false, "the unseen region is never read");
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in the 2 regions seen in the last day", "the unseen region's bid is not known");
});

test("a type nobody buys in any seen region is not quoted again until a new region is seen", async () => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    books: { [`${REGION_C}:${VELD}`]: [{ price: 777, quantity: 5, stationID: 60000021 }] },
  });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.equal(w.veldQuotes(), 2, "quoted, then once more with the board read; now kept");
  await w.sales.tick(CORP);
  await w.sales.tick(CORP);
  assert.equal(w.veldQuotes(), 2, "not quoted again");
  assert.equal(w.veldText(), "No buyer for Veldspar in the 2 regions seen in the last day", "still shown");
  // A member reaches a third region.
  w.marketSight.see(CORP, REGION_C);
  await w.sales.tick(CORP);
  assert.equal(w.veldQuotes(), 3, "quoted again");
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in The Forge; Region C pays 777 ISK");
});

test("a region seen a day ago is no longer read or named", async () => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    books: { [`${REGION_B}:${VELD}`]: [{ price: 400, quantity: 5, stationID: 60000011 }] },
  });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  assert.match(w.veldText(), /Region B pays 400 ISK/);
  w.clock.t = SIGHT_T0 + 24 * 3600 * 1000 + 1;
  w.marketSight.see(CORP, HQ_REGION); // a member still at home
  const readsBefore = w.asked.length;
  await w.sales.tick(CORP);
  assert.equal(w.veldText(), "No buyer for Veldspar in The Forge", "the board's read of the home region is a day old: the old words");
  assert.deepEqual(w.marketSight.seenRegions(CORP), [HQ_REGION]);
  await w.priceBoard.refresh(CORP, [VELD]);
  assert.deepEqual([...new Set(w.asked.slice(readsBefore).map(([regionID]) => regionID))], [HQ_REGION], "only the seen region is read again");
});

test("a kept type is quoted again a day after it was kept, and kept again if still nobody buys", async () => {
  const w = regional({ seen: [HQ_REGION, REGION_B] });
  w.setNow(SIGHT_T0);
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  await w.sales.tick(CORP);
  const kept = w.veldQuotes();
  assert.ok(w.repo.rows[`/salesNoBuyer/${CORP}`][VELD].markedAtMs > 0);
  // The sales clock passes a day; the board's reads (its own clock) stay fresh.
  w.setNow(SIGHT_T0 + 24 * 3600 * 1000);
  await w.sales.tick(CORP);
  assert.equal(w.veldQuotes(), kept + 1, "quoted once more");
  await w.sales.tick(CORP);
  assert.equal(w.veldQuotes(), kept + 1, "still nobody buys: kept again");
});

test("a floor sale needing cash is quoted while the board no longer backs the kept type", async () => {
  const w = regional({ seen: [HQ_REGION, REGION_B] });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  await w.sales.tick(CORP);
  const kept = w.veldQuotes();
  await w.sales.tick(CORP);
  assert.equal(w.veldQuotes(), kept, "kept while the board backs it");
  assert.ok(w.repo.rows[`/salesNoBuyer/${CORP}`], "kept");
  // A restart: the stored mark survives, the board's reads do not.
  const restarted = createPriceBoard({ now: () => w.clock.t, sight: w.marketSight, realMarket: { regionBids: async () => [] } });
  const fresh = setup({ balance: 0, bids: { [TRIT]: 5 }, extra: { marketSight: w.marketSight, priceBoard: restarted } });
  Object.assign(fresh.repo.rows, JSON.parse(JSON.stringify(w.repo.rows)));
  fresh.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 10_000_000 });
  await fresh.sales.tick(CORP);
  assert.ok(fresh.calls.quotes.some((quote) => quote.typeID === VELD), "the floor sale quotes it live");
});

test("a kept type is quoted again once a seen region's board shows a bid", async () => {
  const books = {};
  const w = regional({ seen: [HQ_REGION, REGION_B], books });
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  await w.sales.tick(CORP);
  const kept = w.veldQuotes();
  // A day later a buyer appears at home; the board's reads have expired.
  w.clock.t = SIGHT_T0 + 24 * 3600 * 1000 + 1;
  w.marketSight.see(CORP, HQ_REGION);
  w.marketSight.see(CORP, REGION_B);
  books[`${HQ_REGION}:${VELD}`] = [{ price: 9, quantity: 5, stationID: 60003760 }];
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [VELD]);
  await w.sales.tick(CORP);
  await w.sales.tick(CORP);
  assert.ok(w.veldQuotes() > kept, "the bid clears the kept entry: quoted again");
});

// ---- moon ore nobody buys (S-5) ----

const MOON = 9000001; // a moon ore
const MOON_MAT = 9000002; // a moon material
const moonOptions = {
  typeName: (typeID) => ({ [MOON]: "Moonrock", [VELD]: "Veldspar", [TRIT]: "Tritanium", [MOON_MAT]: "Moonstuff" }[typeID] || `type ${typeID}`),
  isMoonOre: (typeID) => typeID === MOON,
  isMoonMaterial: (typeID) => typeID === MOON_MAT,
  portionOf: (typeID) => (typeID === MOON ? 100 : 1),
  // Moonrock reprocesses into Tritanium and a moon material.
  materialsOf: (typeID) => (typeID === MOON ? [{ materialTypeID: TRIT, quantity: 400 }, { materialTypeID: MOON_MAT, quantity: 10 }] : []),
};
const moonStack = (itemID, quantity) => ({ itemID, typeID: MOON, categoryID: 25, ownerID: CORP, quantity });

// Passes and board reads until the corp knows what it can: the ore's bids,
// then its minerals'.
async function learn(w, typeIDs = [MOON, TRIT]) {
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, typeIDs);
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, typeIDs);
}

const moonWorld = (options = {}) => {
  const w = regional({
    seen: [HQ_REGION, REGION_B],
    stacks: [moonStack(11, 1000)],
    bids: {},
    ...options,
    extra: { ...moonOptions, ...(options.extra || {}) },
  });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.stacks = () => [...w.items.values()];
  return w;
};
const moonQuotes = (w) => w.calls.quotes.filter((quote) => quote.typeID === MOON).length;

test("moon ore nobody buys, whose minerals a seen region buys, goes to reprocessing and is not sold", async () => {
  const w = moonWorld({ books: { [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] } });
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [], "nothing is known yet");
  await learn(w);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [11]);
  const quoted = moonQuotes(w);
  await w.sales.tick(CORP);
  assert.equal(w.calls.sells.some((sell) => sell.typeID === MOON), false, "the ore is not sold");
  assert.equal(moonQuotes(w), quoted, "nor quoted again");
  assert.equal(w.sales.blockedOf(CORP).some((line) => line.typeID === MOON), false, "no 'no buyer' line for it");
  assert.equal(w.items.get(11).quantity, 1000);
});

test("moon ore nobody buys and whose minerals nobody buys is kept, with its own words, and not quoted again", async () => {
  const w = moonWorld();
  await learn(w);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
  const line = w.sales.blockedOf(CORP).find((entry) => entry.typeID === MOON);
  assert.equal(line.text, "Keeping Moonrock: no buyer for it or its minerals in the 2 regions seen");
  const quoted = moonQuotes(w);
  await w.sales.tick(CORP);
  await w.sales.tick(CORP);
  assert.equal(moonQuotes(w), quoted, "not quoted again");
  assert.equal(w.calls.sells.some((sell) => sell.typeID === MOON), false);
  assert.equal(w.items.get(11).quantity, 1000);
});

test("moon ore a seen region buys sells as any ore: not reprocessed", async () => {
  const w = moonWorld({ books: { [`${REGION_B}:${MOON}`]: [{ price: 900, quantity: 50, stationID: 60000011 }], [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] } });
  await learn(w);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
  assert.equal(w.sales.blockedOf(CORP).find((entry) => entry.typeID === MOON).text, "No buyer for Moonrock in The Forge; Region B pays 900 ISK");
});

test("ordinary ore nobody buys is unchanged: the old words, never reprocessed", async () => {
  const w = moonWorld({
    stacks: [{ itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000 }],
    books: { [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] },
  });
  await learn(w, [VELD, TRIT]);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
  assert.equal(w.veldText(), "No buyer for Veldspar in the 2 regions seen in the last day");
});

test("moon materials are surplus above the kept-back share, after PI, as their own bucket", () => {
  const material = { itemID: 13, typeID: MOON_MAT, categoryID: 4, ownerID: CORP, quantity: 500 };
  const base = { stacks: [material], board: { minerals: [] }, isMineral: () => true, corporationID: CORP, isMoonMaterial: (typeID) => typeID === MOON_MAT };
  assert.deepEqual(surplusStacks({ ...base, reservePercent: 0 }).map((line) => line.quantity), [500]);
  assert.deepEqual(surplusStacks({ ...base, reservePercent: 25 }).map((line) => line.quantity), [375]);
  assert.deepEqual(surplusStacks({ ...base, reservePercent: 100 }), []);
});

test("moon materials sort last, after ore", () => {
  const stacks = [
    { itemID: 13, typeID: MOON_MAT, categoryID: 4, ownerID: CORP, quantity: 500 },
    { itemID: 14, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 100 },
  ];
  const lines = surplusStacks({ stacks, board: { minerals: [] }, isMineral: () => false, corporationID: CORP, isMoonMaterial: (typeID) => typeID === MOON_MAT });
  assert.deepEqual(lines.map((line) => line.typeID), [VELD, MOON_MAT]);
});

test("the reserve keeps the same share of moon materials as of ore", () => {
  assert.deepEqual(reserveOf({ stock: { [VELD]: 1000, [MOON_MAT]: 400 }, board: { jobs: [] }, percent: 25, isMineral: () => false, isOre: (typeID) => typeID === VELD, isMoonMaterial: (typeID) => typeID === MOON_MAT }),
    { [VELD]: 250, [MOON_MAT]: 100 });
});

test("moon materials with no bid do not sell; with a bid the spare sells", async () => {
  const material = { itemID: 13, typeID: MOON_MAT, categoryID: 4, ownerID: CORP, quantity: 500 };
  const none = moonWorld({ stacks: [material], bids: {} });
  await none.sales.tick(CORP);
  assert.deepEqual(none.calls.sells, []);
  assert.equal(none.items.get(13).quantity, 500);
  const w = moonWorld({ stacks: [material], bids: { [MOON_MAT]: 9 } });
  await w.sales.tick(CORP);
  assert.ok(w.calls.sells.some((sell) => sell.typeID === MOON_MAT));
});

test("the stock reserve still applies: only whole spare stacks are reprocessed", async () => {
  const books = { [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] };
  // 25% of 1,000 units is kept: from stack 11 first, which is then no longer whole spare.
  const w = moonWorld({ stacks: [moonStack(11, 400), moonStack(13, 600)], books });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 25 });
  await learn(w);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [13]);
  const single = moonWorld({ stacks: [moonStack(11, 1000)], books });
  single.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 25 });
  await learn(single);
  assert.deepEqual(single.sales.reprocessForSale(CORP, single.stacks()), [], "a stack the reserve cuts into is kept");
});

test("moon ore is reprocessed for sale only while the corp is below its floor", async () => {
  const w = moonWorld({ books: { [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] } });
  await learn(w);
  assert.equal(w.sales.reprocessesForSale(CORP), true);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [11]);
  w.wallet.balance = 20_000_000;
  assert.equal(w.sales.reprocessesForSale(CORP), false);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
});

test("the reprocess verdict stays while a newly seen region is not read yet; its read changes it only with a bid", async () => {
  const books = { [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] };
  const w = moonWorld({ books });
  await learn(w);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [11]);
  // A scout lands in a third region: seen, not read yet.
  w.marketSight.see(CORP, REGION_C);
  assert.equal(w.priceBoard.checked(CORP, MOON), false);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [11], "no flicker: decided from the regions read");
  await w.sales.tick(CORP);
  await w.priceBoard.refresh(CORP, [MOON, TRIT]);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [11], "region C read: no bid for the ore there either");
  // A fourth region, whose read shows a bid for the ore: sold as ore now.
  const REGION_D = 10000004;
  books[`${REGION_D}:${MOON}`] = [{ price: 900, quantity: 5000, stationID: 60000031 }];
  w.marketSight.see(CORP, REGION_D);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [11]);
  await w.priceBoard.refresh(CORP, [MOON]);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [], "a seen region buys the ore");
});

test("the static data adapter tells moon ore (the five Moon Asteroids groups) from moon materials", () => {
  const { createStaticDataAdapter, MOON_ORE_GROUP_IDS } = require("../src/_secondary/playerCorporations/planner/staticDataAdapter");
  const registry = {
    [MOON]: { name: "Moonrock", groupID: 1884, categoryID: 25 },
    [VELD]: { name: "Veldspar", groupID: 462, categoryID: 25 },
    [MOON_MAT]: { name: "Moonstuff", groupID: 427, categoryID: 4 },
  };
  const data = createStaticDataAdapter({
    getBlueprintDefinitionByProductTypeID: () => null,
    listBlueprintDefinitions: () => [],
    resolveItemByTypeID: (typeID) => (registry[typeID] ? { typeID, ...registry[typeID] } : null),
  });
  assert.deepEqual([...MOON_ORE_GROUP_IDS].sort(), [1884, 1920, 1921, 1922, 1923]);
  assert.deepEqual([data.isMoonOre(MOON), data.isMoonOre(VELD), data.isMoonOre(MOON_MAT)], [true, false, false]);
  assert.deepEqual([data.isMoonMaterial(MOON_MAT), data.isMoonMaterial(MOON), data.isMoonMaterial(999)], [true, false, false]);
});

test("a moon ore stack under one reprocessing portion is kept with a Keeping line that says why, not offered to reprocessing", async () => {
  const books = { [`${REGION_B}:${TRIT}`]: [{ price: 5, quantity: 1e6, stationID: 60000011 }] };
  const w = moonWorld({ stacks: [moonStack(11, 60), moonStack(13, 500)], books });
  await learn(w);
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), [13], "only the stack of a portion or more");
  const line = w.sales.blockedOf(CORP).find((entry) => entry.typeID === MOON);
  assert.equal(line.text, "Keeping Moonrock: under one reprocessing portion (60 of 100)", "its minerals do sell: the stack is too small");
  assert.deepEqual(line.items, [{ itemID: 11, quantity: 60 }]);
  assert.equal(w.calls.sells.some((sell) => sell.typeID === MOON), false);
});

// ---- the trade division (V-4) ----

test("a sale job's product is sold from its stack's own division: the line carries the trade flag", async () => {
  const { sales, calls } = setup({ balance: 1e9, stacks: [{ itemID: 31, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 300 }] });
  await sales.sellProducts({ corporationID: CORP, key: "job:900", typeID: TRIT, quantity: 200, stacks: [{ itemID: 31, typeID: TRIT, ownerID: CORP, quantity: 300, flagID: TRADE_FLAG }] });
  assert.equal(calls.sells[0].flagID, TRADE_FLAG);
});

test("a waiting outbox line whose stack is in neither Industry nor the trade division is dropped, with its no-buyer mark", async () => {
  const { sales, repo } = setup({ stacks: [{ itemID: 31, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 300, flagID: 117 }] });
  sales.useQueue({});
  repo.rows[`/salesNoBuyer/${CORP}`] = { [TRIT]: { regions: [10000002], markedAtMs: 5000 } };
  await sales.sellProducts({ corporationID: CORP, key: "job:900", typeID: TRIT, quantity: 200, stacks: [{ itemID: 31, typeID: TRIT, ownerID: CORP, quantity: 300, flagID: 117 }] });
  assert.equal(Object.keys(repo.rows).some((path) => path.startsWith(`/sales/${CORP}/`)), true, "queued as a wanted line");
  await sales.tradeOrders(CORP);
  assert.equal(Object.keys(repo.rows).some((path) => path.startsWith(`/sales/${CORP}/`)), false, "dropped");
  assert.equal(repo.rows[`/salesNoBuyer/${CORP}`], undefined);
});

test("a waiting outbox line for a trade division stack stays", async () => {
  const { sales, repo } = setup({ stacks: [{ itemID: 31, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 300 }] });
  sales.useQueue({});
  await sales.sellProducts({ corporationID: CORP, key: "job:900", typeID: TRIT, quantity: 200, stacks: [{ itemID: 31, typeID: TRIT, ownerID: CORP, quantity: 300, flagID: TRADE_FLAG }] });
  await sales.tradeOrders(CORP);
  assert.equal(Object.keys(repo.rows).some((path) => path.startsWith(`/sales/${CORP}/`)), true);
});

test("only the trade division's stacks are listed as unsold: ore with no buyer in Industry is not", async () => {
  const { sales } = setup({
    balance: 100,
    bids: {},
    stacks: [
      { itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000, flagID: 115 },
      { itemID: 12, typeID: TRIT, categoryID: 4, ownerID: CORP, quantity: 5000 },
    ],
  });
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1_000_000 });
  await sales.tick(CORP);
  assert.deepEqual(sales.blockedOf(CORP).map((line) => line.typeID), [TRIT]);
});

test("a stored unsold line whose stack has left the trade division is no longer listed", () => {
  const { sales, repo } = setup({ stacks: [{ itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000, flagID: 115 }] });
  repo.rows[`/salesBlocked/${CORP}`] = { lines: [{ typeID: VELD, name: "Veldspar", reason: "NO_BUYER", text: "x", items: [{ itemID: 11, quantity: 1000 }] }], updatedAtMs: 1 };
  assert.deepEqual(sales.blockedOf(CORP), []);
});

// ---- ore or refined, by the marginal curve (corp selling v2, V-7) ----

const { createPressureBook } = require("../src/_secondary/playerCorporations/market/pressureBook");

const HQ_STATION = 60003760;
// Veldspar reprocesses 100 to a portion into 400 Tritanium; the corp's refiner yields 50%,
// so a stack of 1,000 gives 2,000 Tritanium.
const refineOptions = (extra = {}) => ({
  portionOf: (typeID) => (typeID === VELD || typeID === MOON ? 100 : 1),
  materialsOf: (typeID) => (typeID === VELD ? [{ materialTypeID: TRIT, quantity: 400 }] : moonOptions.materialsOf(typeID)),
  refineYield: () => 0.5,
  salesTax: () => 0,
  ...extra,
});
const bidAt = (price) => [{ price, quantity: 1e9, stationID: HQ_STATION }];

async function refineWorld({ veld = 10, trit = 5, pushed = false, stacks, extra = {} } = {}) {
  const book = createPressureBook({ now: () => SIGHT_T0 });
  if (pushed) book.record({ typeID: VELD, stationID: HQ_STATION, regionID: HQ_REGION, value: 1e9, atMs: SIGHT_T0 });
  const w = regional({
    seen: [HQ_REGION],
    stacks: stacks || [{ itemID: 11, typeID: VELD, categoryID: 25, ownerID: CORP, quantity: 1000 }],
    bids: { [VELD]: veld },
    books: { [`${HQ_REGION}:${VELD}`]: bidAt(veld), [`${HQ_REGION}:${TRIT}`]: bidAt(trit) },
    extra: refineOptions({ pressure: book, ...extra }),
  });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.stacks = () => [...w.items.values()];
  w.book = book;
  await w.priceBoard.refresh(CORP, [VELD, TRIT]);
  return w;
}
const veldSells = (w) => w.calls.sells.filter((sell) => sell.typeID === VELD);

test("ore and its minerals at the same price: the ore wins the tie and is sold", async () => {
  const w = await refineWorld();
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
  await w.sales.tick(CORP);
  assert.ok(veldSells(w).length > 0, "sold as ore");
});

test("minerals 4% better are inside the margin: the ore still wins; 8% better, the minerals win", async () => {
  const within = await refineWorld({ trit: 5.2 });
  assert.deepEqual(within.sales.reprocessForSale(CORP, within.stacks()), []);
  const beyond = await refineWorld({ trit: 5.4 });
  assert.deepEqual(beyond.sales.reprocessForSale(CORP, beyond.stacks()), [11]);
  await beyond.sales.tick(CORP);
  assert.equal(veldSells(beyond).length, 0, "the ore is not sold");
  assert.equal(beyond.items.get(11).quantity, 1000);
});

test("selling pressure on the ore pushes its marginal price down and the minerals win", async () => {
  const flat = await refineWorld();
  assert.deepEqual(flat.sales.reprocessForSale(CORP, flat.stacks()), [], "no pressure: tie, ore");
  const pushed = await refineWorld({ pushed: true });
  assert.ok(pushed.book.pressureAt({ typeID: VELD, stationID: HQ_STATION, regionID: HQ_REGION }) > 0.9);
  assert.deepEqual(pushed.sales.reprocessForSale(CORP, pushed.stacks()), [11], "the pushed curve loses to the fresh minerals");
  await pushed.sales.tick(CORP);
  assert.equal(veldSells(pushed).length, 0);
});

test("pressure on the minerals instead keeps the ore", async () => {
  const w = await refineWorld({ trit: 5.4 });
  w.book.record({ typeID: TRIT, stationID: HQ_STATION, regionID: HQ_REGION, value: 1e9, atMs: SIGHT_T0 });
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
});

test("without a refine yield the ore is not weighed against its minerals", async () => {
  const w = await refineWorld({ trit: 9, extra: { refineYield: undefined } });
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
});

test("a stack the stock reserve cuts into is sold as ore, not reprocessed", async () => {
  const w = await refineWorld({ trit: 9 });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 25 });
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
  await w.sales.tick(CORP);
  assert.ok(veldSells(w).length > 0);
});

test("a mineral shortage on the plans still stops the ore being sold or reprocessed", async () => {
  const w = await refineWorld({ trit: 9, extra: { getBoard: () => ({ jobs: [], minerals: [{ typeID: TRIT, short: 5 }] }) } });
  assert.deepEqual(w.sales.reprocessForSale(CORP, w.stacks()), []);
  await w.sales.tick(CORP);
  assert.equal(veldSells(w).length, 0);
});

test("moon ore: its moon materials count in the refined route, where they have bids", async () => {
  const moonRefine = (matBid) => {
    const books = {
      [`${HQ_REGION}:${MOON}`]: bidAt(12),
      [`${HQ_REGION}:${TRIT}`]: bidAt(5),
      ...(matBid ? { [`${HQ_REGION}:${MOON_MAT}`]: bidAt(matBid) } : {}),
    };
    const w = regional({
      seen: [HQ_REGION], stacks: [moonStack(11, 1000)], bids: { [MOON]: 12 }, books,
      extra: { ...moonOptions, ...refineOptions({ materialsOf: moonOptions.materialsOf }), isOre: (typeID) => typeID === MOON },
    });
    w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
    w.stacks = () => [...w.items.values()];
    return w;
  };
  // Ore 12,000; Tritanium 2,000 x 5 = 10,000; moon material 50 x 100 = 5,000.
  const withMat = moonRefine(100);
  await withMat.priceBoard.refresh(CORP, [MOON, TRIT, MOON_MAT]);
  assert.deepEqual(withMat.sales.reprocessForSale(CORP, withMat.stacks()), [11]);
  const noMat = moonRefine(0);
  await noMat.priceBoard.refresh(CORP, [MOON, TRIT, MOON_MAT]);
  assert.deepEqual(noMat.sales.reprocessForSale(CORP, noMat.stacks()), [], "no bid for the moon material: it counts nothing");
});

test("saleUnits: each unit made for sale counts once; products held at the HQ for a remote hub are not counted twice (V-8)", () => {
  const HQ = 60003760;
  const HUB = 60008494;
  const hqStacks = [{ itemID: 21, typeID: 500, ownerID: CORP, quantity: 10 }];
  const hubStacks = [{ itemID: 22, typeID: 500, ownerID: CORP, quantity: 4 }];
  const { sales, repo } = setup({ extra: {
    tradeHubs: () => [{ stationID: HUB, isHQ: false }],
    tradeStacks: (corporationID, stationID) => (stationID === 0 ? hqStacks : stationID === HUB ? hubStacks : []),
  } });
  // A sale job built 16 at the HQ for the hub: 10 still sit in the HQ's
  // trade division, 6 are on their way to the hub.
  repo.rows[`/saleHeld/${CORP}`] = { entries: { "job:900": { typeID: 500, quantity: 16, stationID: HQ, sinceMs: 5000 } } };
  assert.deepEqual(sales.saleUnits(CORP), { 500: 20 });
});

test("b35: a refused sale names the station, the division, the item flag and the trader", async () => {
  const warns = [];
  // A trader that quotes but is refused at the sale (the refusal, not the quote).
  // Below the wallet floor the trader sells into any bid (the same set-up as the floor rows above).
  const refusing = setup({ balance: 100, extra: {
    log: { warn: (line) => warns.push(String(line)), info() {}, debug() {} },
    stationName: (stationID) => ({ 60003760: "Jita IV - Moon 4" }[stationID] || `station ${stationID}`),
    characterName: (characterID) => (characterID === 2129000109 ? "Mira Trader" : ""),
    trader: {
      quote: async (request) => ({ ok: true, price: 10, quantity: request.quantity, value: 10 * request.quantity, taxRate: 0, traderID: 2129000109 }),
      sell: async () => ({ success: false, errorMsg: "NOT_AT_STATION" }),
    },
  } });
  refusing.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  refusing.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 12100 });
  await refusing.sales.tick(CORP);
  const refusal = warns.find((line) => line.includes("not sold: NOT_AT_STATION"));
  assert.ok(refusal, `no refusal line in ${JSON.stringify(warns)}`);
  assert.match(refusal, /\[station=Jita IV - Moon 4, division 1, flag 115, trader=Mira Trader \(2129000109\)\]/);
});

test("b35: a sale that succeeds is one [sales] INFO line with the item, quantity, price, station, division, trader and rule", async () => {
  const infos = [];
  const w = setup({ balance: 100, extra: {
    log: { info: (line) => infos.push(String(line)), warn() {}, debug() {} },
    stationName: (stationID) => ({ 60003760: "Jita IV - Moon 4" }[stationID] || `station ${stationID}`),
    characterName: (characterID) => (characterID === 2129000109 ? "Mira Trader" : ""),
  } });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 12100 });
  await w.sales.tick(CORP);
  assert.ok(w.calls.sells.length > 0, "something was sold");
  const line = infos.find((entry) => entry.includes("x Veldspar"));
  assert.ok(line, `no success line in ${JSON.stringify(infos)}`);
  assert.match(line, /^\[sales\] corp=98000001 sold 1000 x Veldspar at 10 ISK for [\d,]+ ISK \[station=Jita IV - Moon 4, division 1, flag 115, trader=Mira Trader \(2129000109\)\] reason=[a-z ]+$/);
  assert.equal(infos.filter((entry) => entry.includes("x Veldspar")).length, 1, "one line per sale, not per pass");
});

test("b35: a log line that throws never turns a finished sale into an error", async () => {
  const warns = [];
  const w = setup({ balance: 100, extra: { log: { info() { throw new Error("log boom"); }, warn: (line) => warns.push(String(line)), debug() {} } } });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 12100 });
  await w.sales.tick(CORP);
  assert.ok(w.calls.sells.length > 0, "the sale ran");
  assert.equal(w.items.has(11), false, "the stack was sold and the sale closed despite the throwing log");
  assert.ok(warns.some((line) => line.includes("sale line not logged: log boom")), `the failure is a warning: ${JSON.stringify(warns)}`);
  assert.ok(!warns.some((line) => line.includes("not sold")), "no refusal line for a sale that went through");
});

test("b3: a floor sale due before start-up has settled sends nothing to the market and saves no line; after it, it sells", async () => {
  let settled = false;
  const { sales, items, wallet, calls, repo } = setup({ balance: 100, extra: { ready: () => settled } });
  sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 12100 });
  await sales.tick(CORP);
  await sales.tick(CORP);
  assert.equal(calls.sells.length, 0, "the trader (the market) is never asked before start-up has settled");
  assert.equal(wallet.balance, 100);
  assert.equal(items.get(11).quantity, 1000, "the stack is untouched");
  assert.ok(!Object.values(repo.rows).some((row) => row && Array.isArray(row.lines) && row.lines.some((line) => line.stage === "sending")), "no 'sending' line saved");
  settled = true;
  await sales.tick(CORP); // the saved sale waits on the outbox: the next pass settles it
  assert.equal(calls.sells.length, 2, "it sells once start-up has settled");
  assert.equal(wallet.balance, 12100);
});
