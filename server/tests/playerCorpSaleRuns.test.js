"use strict";

require("./helpers/testEnv")();

// Sale runs (regional sales S-4): a line another seen region buys better,
// after the haul, is carried there by an industrialist (the Trader sub
// first) and sold as the pilot; exactly the sale's ISK moves from its wallet
// to the corp, and what did not sell goes back to the division it came from.
// Restart-safe at every step: nothing is taken or paid twice.

const test = require("node:test");
const assert = require("node:assert/strict");

const { RETRY_MS, RUN_BACK_MS, RUN_WAIT_FORGET_MS, RUN_WAIT_MS, RUN_WAIT_URGENT_MS, createSurplusSales, registerTradeWork } = require("../src/_secondary/playerCorporations/jobs/surplusSales");
const { createSaleRoute } = require("../src/_secondary/playerCorporations/market/saleRoute");
const { DEBIT_REFUSAL_LIMIT, PAY_ATTEMPT_LIMIT, SALE_RUN_MIN_GAIN, SALE_RUN_TIER_COST, bestBidFor, createSaleRuns, registerSaleRuns } = require("../src/_secondary/playerCorporations/market/saleRuns");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createWorkRange } = require("../src/_secondary/playerCorporations/jobs/workRange");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");
const { npcBidMarket } = require("./helpers/npcBidMarket");

const CORP = 90000001;
const CEO = 90000009;
const TRADER = 90000002;
const HAULER = 90000003;
const BUILDER = 90000004;
const COMPRESSED = 90000011; // 0.01 m3 a unit
const RAW = 90000012; // 1 m3 a unit
const OFFICE = 90000200; // the HQ office's item
const INDUSTRY_FLAG = 115;
const TAX = 0.08;
const T0 = 1_000_000_000;

// A line of 20 systems, one station each (60000000 + n): 1 to 12 are region
// A (the HQ's), 13 to 20 region B. Region B's closest station is 60000013.
const stationIn = (system) => 60000000 + system;
const systemOfStation = (stationID) => (stationID > 60000000 && stationID <= 60000020 ? stationID - 60000000 : 0);
const REGION_A = 10000001;
const REGION_B = 10000002;
const regionOfStation = (stationID) => (systemOfStation(stationID) ? (systemOfStation(stationID) <= 12 ? REGION_A : REGION_B) : 0);
const systemsWithin = (systemID, radius) => {
  const out = [];
  for (let n = 1; n <= 20; n += 1) if (n !== systemID && Math.abs(n - systemID) <= radius) out.push({ systemID: n, jumps: Math.abs(n - systemID) });
  return out;
};
const workRange = createWorkRange({
  jumps: (from, to) => Math.abs(from - to),
  systemOf: systemOfStation,
  regionOf: regionOfStation,
  systemsWithin,
  stationsInSystem: (systemID) => (systemID >= 1 && systemID <= 20 ? [{ stationID: stationIn(systemID) }] : []),
});
const HQ = stationIn(1);
const SALE = stationIn(13);
const VOLUME = { [COMPRESSED]: 0.01, [RAW]: 1 };

// The planning table; frozen, it keeps nothing more (the process stopped).
function memRepo(state) {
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
      // refuseWrite(path, value) -> true: this one write is refused (the store said no).
      if (typeof state.refuseWrite === "function" && state.refuseWrite(path, value)) return { success: false, errorMsg: "REFUSED" };
      if (!state.frozen) rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      if (!state.frozen) delete rows[path];
      return { success: true };
    },
  };
}

// eve.js and the wallets, as the S-0 spike saw them. `crashOn` names a call
// after which the process stops: the call's effect lands, nothing after it
// (no save, no other call) does, until restart().
function eveWorld({ items = [], members = {}, wages = 5_000, bidVolume = Infinity, bidPrice = 100, crashOn = null }) {
  const state = {
    frozen: false,
    crashOn,
    clock: { t: T0 },
    nextItemID: 90001000,
    items: new Map(items.map((item) => [item.itemID, { ownerID: CORP, locationID: OFFICE, flagID: INDUSTRY_FLAG, stationID: HQ, ...item }])),
    members: new Map(Object.entries(members).map(([id, spec]) => [Number(id), {
      memberID: Number(id), career: "industrialist", sub: spec.sub || null, base: spec.base || HQ, cargo: spec.cargo || 0,
      docked: true, stationID: spec.base || HQ, to: null,
    }])),
    wallets: new Map(Object.keys(members).map((id) => [Number(id), { balance: wages, keys: new Set(), journal: [] }])),
    corp: { balance: 1_000_000, commands: new Set(), credits: [] },
    bid: { price: bidPrice, left: bidVolume },
    calls: { take: 0, move: [], sell: 0, handBack: 0 },
    warnings: [],
  };
  state.repo = memRepo(state);
  return state;
}

function stop(state, what) {
  if (state.frozen) throw new Error("the process has stopped");
  if (state.crashOn === what) {
    state.crashOn = null;
    state.frozen = true;
  }
}
const alive = (state) => {
  if (state.frozen) throw new Error("the process has stopped");
};

function goodsOf(state) {
  const { items } = state;
  return {
    take: async ({ memberID, itemID, quantity, stationID }) => {
      alive(state);
      state.calls.take += 1;
      const stack = items.get(itemID);
      if (state.refuseTakes || !stack || stack.ownerID !== CORP || stack.quantity < quantity) return { success: false, errorMsg: "TAKE_REFUSED" };
      let moved;
      if (quantity === stack.quantity) {
        Object.assign(stack, { ownerID: memberID, locationID: stationID, flagID: 4 });
        moved = itemID;
      } else {
        stack.quantity -= quantity;
        moved = state.nextItemID++;
        items.set(moved, { itemID: moved, typeID: stack.typeID, quantity, ownerID: memberID, locationID: stationID, flagID: 4 });
      }
      stop(state, "take");
      return { success: true, itemID: moved };
    },
    memberStacks: (memberID, stationID) => [...items.values()]
      .filter((item) => item.ownerID === memberID && item.locationID === stationID && item.flagID === 4)
      .map((item) => ({ itemID: item.itemID, typeID: item.typeID, quantity: item.quantity })),
    quantityOf: (itemID) => (items.get(itemID) ? items.get(itemID).quantity : 0),
    ownerOf: (itemID) => (items.get(itemID) ? items.get(itemID).ownerID : 0),
    move: ({ itemID, stationID, key }) => {
      alive(state);
      state.calls.move.push(key);
      const item = items.get(itemID);
      if (!item) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      item.locationID = stationID;
      item.flagID = 4;
      stop(state, `move:${key.endsWith(":back") ? "back" : "out"}`);
      return { success: true, duplicate: state.calls.move.filter((entry) => entry === key).length > 1 };
    },
    sell: async ({ memberID, itemID, quantity, price, stationID }) => {
      alive(state);
      state.calls.sell += 1;
      if (state.departed && state.departed.has(memberID)) return { success: false, errorMsg: "STANDIN_NOT_A_MEMBER" };
      const item = items.get(itemID);
      assert.equal(item.ownerID, memberID, "sold as the pilot");
      assert.equal(item.locationID, stationID, "from the sale station's hangar");
      assert.equal(item.flagID, 4);
      if (state.marketSale) return state.marketSale({ memberID, itemID, quantity, price });
      // bidSteps: [{ price, left }] best first, filled down to the order's price (one fill over several bids).
      if (state.bidSteps) {
        let filled = 0;
        let isk = 0;
        for (const step of state.bidSteps) {
          if (step.price < price) break;
          const take = Math.min(step.left, item.quantity - filled, quantity - filled);
          step.left -= take;
          filled += take;
          isk += take * step.price;
        }
        item.quantity -= filled;
        if (!item.quantity) items.delete(itemID);
        creditFill(state, memberID, isk * (1 - TAX), itemID);
        return { success: true, data: { answered: filled > 0 } };
      }
      if (price > state.bid.price) return { success: true, data: { answered: false } };
      const sold = Math.min(quantity, state.bid.left, item.quantity);
      state.bid.left -= sold;
      // buyer: a player's order that takes the whole stack keeps its itemID, at the buyer.
      if (state.buyer && sold === item.quantity) item.ownerID = state.buyer;
      else if (!(item.quantity -= sold)) items.delete(itemID);
      // Proceeds less the pilot's sales tax land in its wallet.
      creditFill(state, memberID, sold * state.bid.price * (1 - TAX), itemID);
      stop(state, "sell");
      // ISK landing in the wallet during a call that answers (a wage): not the sale's.
      if (state.creditDuringAnsweredSell) state.wallets.get(memberID).balance += state.creditDuringAnsweredSell;
      // The fill landed, then the call threw (its answer lost).
      if (state.sellThrowsAfterFill) {
        state.sellThrowsAfterFill = false;
        // Other ISK landing in the wallet during the call (a wage): not the sale's.
        if (state.creditDuringSell) state.wallets.get(memberID).balance += state.creditDuringSell;
        throw new Error("connection reset");
      }
      return { success: true, data: { answered: sold > 0 } };
    },
    handBack: async ({ memberID, itemID, quantity, stationID, flagID }) => {
      alive(state);
      state.calls.handBack += 1;
      // A member that left the corp has no stand-in session.
      if (state.departed && state.departed.has(memberID)) return { success: false, errorMsg: "STANDIN_NOT_A_MEMBER" };
      const item = items.get(itemID);
      assert.equal(item.locationID, stationID, "handed back at the office's station");
      assert.equal(item.quantity, quantity);
      Object.assign(item, { ownerID: CORP, locationID: OFFICE, flagID });
      stop(state, "handBack");
      return { success: true, itemID };
    },
    // Keyed into the office division with no session (playerCorpHome.dropToHangar).
    dropBack: ({ corporationID, itemID, quantity, stationID, flagID, key }) => {
      alive(state);
      state.calls.dropBack = (state.calls.dropBack || 0) + 1;
      (state.dropRequests = state.dropRequests || []).push({ itemID, quantity, key });
      // dropAnswers: answers to give instead, one per call, before anything moves.
      if (state.dropAnswers && state.dropAnswers.length) {
        const answer = state.dropAnswers.shift();
        return typeof answer === "function" ? answer() : answer;
      }
      state.drops = state.drops || new Map();
      if (state.drops.has(key)) return { success: true, itemID: state.drops.get(key), duplicate: true };
      const item = items.get(itemID);
      assert.equal(corporationID, CORP);
      assert.equal(item.locationID, stationID, "dropped at the office's station");
      assert.equal(item.quantity, quantity);
      Object.assign(item, { ownerID: CORP, locationID: OFFICE, flagID });
      // As dropToHangar's Stack All can: the dropped row merged into an older
      // corp row of its type in that division, its itemID gone; the drop's
      // record names the row that holds it now.
      let landed = itemID;
      if (state.mergeOnDrop) {
        const into = [...items.values()].find((other) => other !== item && other.ownerID === CORP && other.locationID === OFFICE &&
          other.flagID === flagID && other.typeID === item.typeID);
        if (into) {
          into.quantity += item.quantity;
          items.delete(itemID);
          landed = into.itemID;
        }
      }
      state.drops.set(key, landed);
      stop(state, "dropBack");
      return { success: true, itemID: landed };
    },
  };
}

// The fill's credit as the real game journals it (walletState -> stand-in: key 'raw:...').
function creditFill(state, memberID, amount, itemID) {
  const wallet = state.wallets.get(memberID);
  wallet.balance += amount;
  if (amount > 0) wallet.journal.push({ key: `raw:sell:${itemID}`, amount, atMs: state.clock.t });
}

function walletsOf(state) {
  return {
    getBalance: (memberID) => state.wallets.get(memberID).balance,
    post: ({ characterID, key, amount }) => {
      alive(state);
      const wallet = state.wallets.get(characterID);
      if (wallet.keys.has(key)) return { success: true, data: { duplicate: true } };
      if (String(key).endsWith(":undo") && state.undoRefuses > 0) {
        state.undoRefuses -= 1;
        return { success: false, errorMsg: "PLAYER_CORP_WALLET_WRITE_FAILED" };
      }
      if (amount < 0 && state.debitRefuses) return { success: false, errorMsg: "PLAYER_CORP_WALLET_INSUFFICIENT" };
      if (wallet.balance + amount < 0) return { success: false, errorMsg: "PLAYER_CORP_WALLET_INSUFFICIENT" };
      wallet.keys.add(key);
      wallet.balance += amount;
      wallet.journal.push({ key, amount, atMs: state.clock.t });
      stop(state, amount < 0 ? "debit" : "credit-member");
      return { success: true };
    },
    getWallet: (memberID) => ({ characterID: memberID, balance: state.wallets.get(memberID).balance, journal: state.wallets.get(memberID).journal }),
  };
}

function corpWalletOf(state) {
  return {
    getBalance: () => state.corp.balance,
    adjust: async (corpID, division, delta, options, metadata) => {
      alive(state);
      (state.corp.commandIDs = state.corp.commandIDs || []).push(metadata.commandID);
      if (state.corp.commands.has(metadata.commandID)) return { success: true, duplicate: true };
      // As LU's wallet authority keeps it: a refused command ID is refused again.
      if (state.corp.refused && state.corp.refused.has(metadata.commandID)) return { success: false, errorMsg: "REFUSED", duplicate: true };
      if (state.corpRefuses > 0) {
        state.corpRefuses -= 1;
        (state.corp.refused = state.corp.refused || new Set()).add(metadata.commandID);
        return { success: false, errorMsg: "REFUSED" };
      }
      state.corp.commands.add(metadata.commandID);
      state.corp.balance += delta;
      state.corp.credits.push({ delta, ...options });
      stop(state, "credit");
      // corpAnswers: the credit LANDED but the answer says otherwise (uncertain, or a receipt for another payload).
      if (Array.isArray(state.corpAnswers) && state.corpAnswers.length) return state.corpAnswers.shift();
      return { success: true };
    },
  };
}

// The mod over that world: surplus sales on the work queue, the route and
// the sale runs, built again by restart().
// homeNets: the hub's quote, net a unit (none: nobody buys at home).
// minGain: the least a run must bring over home (0 here: these runs are small;
// the minimum has its own tests). remoteQuantity: the units each region-B bid takes.
// mainTax: the sales tax the lines are tagged at (the corp's main trader's);
// taxes: { [memberID]: rate } the pilots' own; holdLine: the 30-day hold line;
// pressure: the route's pressure book; pilots: false: the corp's pilots cannot
// be told (nothing is tagged by who could fly it); unreadable: taxes answers
// as it is, undefined included. homeTakes: { [typeID]: the units the home bid
// takes }; homeSells: the home sale sells (else it answers and sells nothing),
// onHomeQuote, onHomeSell: run inside those calls.
function modOver(state, hooks = {}) {
  const { homeNets = {}, remoteBids = { [COMPRESSED]: 100, [RAW]: 100 }, refuseHandOffs = 0, minGain = 0, remoteQuantity = {}, onBidGone = null, onSold = null, runTag = null, topBid = null, mainTax = TAX, taxes = {}, holdLine = 0, pressure = null, pilots = true, unreadable = false, homeTakes = {}, homeSells = false, ready = null } = hooks;
  const { repo, clock, items, members } = state;
  const now = () => clock.t;
  const ledger = createMemberLedger({ repo, now });
  const readMembers = () => [...members.values()].map((row) => ({
    memberID: row.memberID, career: row.career, sub: row.sub, skills: {}, docked: row.docked, homeStationID: row.stationID, hulls: [{ typeID: 1 }],
  }));
  const queue = createWorkQueue({ repo, ledger, members: readMembers, now });
  const workTrips = createWorkTrips({
    repo, ledger, now,
    startMove: (characterID, target) => {
      alive(state);
      if (state.refuseTrips) return { success: false, errorMsg: "NO_MOVE" };
      const row = members.get(characterID);
      row.docked = false;
      row.to = target ? target.stationID : row.base;
      return { success: true };
    },
    whereIs: (characterID) => {
      const row = members.get(characterID);
      if (state.departed && state.departed.has(characterID)) return null;
      return row ? { docked: row.docked, stationID: row.stationID } : null;
    },
    jumpsBetween: workRange.jumpsBetween,
    systemOf: systemOfStation,
  });
  const log = { warn: (message) => state.warnings.push(message), info: (message) => (state.infos = state.infos || []).push(message) };
  const sales = createSurplusSales({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: HQ } : null),
    corpWallet: corpWalletOf(state),
    trader: {
      quote: async (request) => {
        if (hooks.onHomeQuote) await hooks.onHomeQuote(request);
        const net = homeNets[request.typeID];
        if (!net) return { ok: false, reason: "NO_BUYER" };
        const most = homeTakes[request.typeID];
        const quantity = most === undefined ? request.quantity : Math.min(most, request.quantity);
        return { ok: true, price: net / (1 - TAX), quantity, value: net * quantity, taxRate: TAX, traderID: request.traderID || TRADER, ...(most === undefined ? {} : { capUnits: most }) };
      },
      sell: async (request) => {
        if (hooks.onHomeSell) await hooks.onHomeSell(request);
        if (homeSells) {
          state.calls.homeSell = (state.calls.homeSell || 0) + 1;
          const stack = items.get(request.itemID);
          assert.ok(stack && stack.ownerID === CORP && stack.quantity >= request.quantity, "sold from the corp's stack, and it has them");
          stack.quantity -= request.quantity;
          if (!stack.quantity) items.delete(request.itemID);
        }
        return { success: true, data: { answered: true } };
      },
    },
    industryFlag: () => INDUSTRY_FLAG,
    itemStore: () => ({ findItemById: (itemID) => items.get(itemID) || null }),
    listIndustryStacks: () => [...items.values()].filter((item) => item.ownerID === CORP && item.locationID === OFFICE),
    getBoard: () => ({ jobs: [], minerals: [] }),
    isMineral: () => false,
    typeName: (typeID) => ({ [COMPRESSED]: "Compressed Ore", [RAW]: "Raw Ore" }[typeID] || `type ${typeID}`),
    stationName: (stationID) => `Station ${systemOfStation(stationID)}`,
    repo,
    now,
    log,
  });
  const tradeWork = registerTradeWork(queue, sales, { workRange, workTrips, ledger, baseStationOf: (corpID, member) => (members.get(member.memberID) || {}).base || 0 });
  const route = createSaleRoute({
    board: { best: (corpID, typeID) => (remoteBids[typeID] ? [{ regionID: REGION_B, price: remoteBids[typeID], stationID: 0, ...(remoteQuantity[typeID] ? { quantity: remoteQuantity[typeID] } : {}) }] : []) },
    regionOf: regionOfStation,
    systemOf: systemOfStation,
    systemsWithin,
    stationsInSystem: (systemID) => (systemID >= 1 && systemID <= 20 ? [{ stationID: stationIn(systemID) }] : []),
    volumeOf: (typeID) => VOLUME[typeID] || 0,
    taxRate: () => mainTax,
    cargoM3: () => 5_000,
    pressure,
    now,
  });
  // refuseHandOffs: that many handOff calls fail first (a refused write).
  let refusals = refuseHandOffs;
  let runSales = refuseHandOffs ? { ...sales, handOff: (...args) => (refusals-- > 0 ? false : sales.handOff(...args)) } : sales;
  // runTag(tag) -> tag: rewrites each line's run tag as the runs read it.
  if (runTag) {
    const base = runSales;
    runSales = { ...base, runLines: (corpID) => (base.runLines(corpID) || []).map((line) => (line.run ? { ...line, run: runTag({ ...line.run }) } : line)) };
  }
  const runs = createSaleRuns({
    sales: runSales,
    goods: goodsOf(state),
    wallets: walletsOf(state),
    corpWallet: corpWalletOf(state),
    workTrips,
    cargoOf: (corpID, member) => (members.get(member.memberID) || {}).cargo || 0,
    ...(pilots ? { members: readMembers } : {}),
    taxRate: (memberID) => (!unreadable && taxes[memberID] === undefined ? TAX : taxes[memberID]),
    jumpsBetween: workRange.jumpsBetween,
    baseStationOf: (corpID, member) => (members.get(member.memberID) || {}).base || 0,
    hqStationOf: () => HQ,
    typeName: (typeID) => ({ [COMPRESSED]: "Compressed Ore", [RAW]: "Raw Ore" }[typeID]),
    stationName: (stationID) => `Station ${systemOfStation(stationID)}`,
    regionName: (regionID) => ({ [REGION_B]: "Region B" }[regionID]),
    minGain,
    onBidGone,
    isMember: (corpID, memberID) => corpID === CORP && !(state.departed && state.departed.has(memberID)),
    onSold,
    ...(ready ? { ready } : {}),
    ...(topBid ? { topBid } : {}),
    repo,
    now,
    log,
  });
  sales.useSaleRuns({
    route, holdLine: async () => holdLine, pendingValue: (corpID) => runs.pendingValue(corpID), minGain,
    carried: (corpID, stationID) => runs.inFlight(corpID, stationID),
    flyable: (corpID, lines) => runs.flyable(corpID, lines),
    carriedUnits: (corpID, typeID) => runs.carriedUnits(corpID, typeID),
    taking: (corpID) => runs.taking(corpID),
  });
  const runWork = registerSaleRuns(queue, runs);
  // One corp pass in the industry worker's order. A stopped process does nothing more.
  const pass = async () => {
    try {
      queue.settle(CORP);
      await workTrips.tick(CORP);
      await tradeWork.tick(CORP);
      await runWork.tick(CORP);
      return await queue.dispatch(CORP);
    } catch (error) {
      if (!state.frozen) throw error;
      return null;
    }
  };
  const land = (id) => {
    const row = members.get(id);
    row.docked = true;
    row.stationID = row.to;
    row.to = null;
  };
  const runRecords = () => Object.entries(repo.rows).filter(([path]) => path.startsWith(`/saleRuns/${CORP}/`)).map(([, run]) => run);
  const salesOnHand = () => Object.entries(repo.rows).filter(([path]) => path.startsWith(`/sales/${CORP}/`)).map(([, sale]) => sale);
  const ordersOf = (type) => queue.describe(CORP).orders.filter((order) => order.type === type);
  return { sales, runs, route, queue, workTrips, ledger, pass, land, runRecords, salesOnHand, ordersOf };
}

// A sale job's products waiting in the outbox (normal priority, hold line 0).
const wantProducts = (mod, state, key, typeID, quantity, unitCost = 0) => mod.sales.sellProducts({
  corporationID: CORP, key, typeID, quantity, unitCost,
  stacks: [...state.items.values()].filter((item) => item.typeID === typeID && item.ownerID === CORP).map((item) => ({ ...item })),
});

const memberItems = (state, memberID) => [...state.items.values()].filter((item) => item.ownerID === memberID);

test("compressed ore goes on a run to the region that nets more, is sold there as the pilot, and the ISK goes to the corp", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }],
    members: { [TRADER]: { sub: "trader", cargo: 5_000 } },
    bidVolume: 600,
  });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  // Home nets 73.6 a unit; region B 92 less 2.4 ISK of haul (12 jumps there and back).
  const [order] = mod.ordersOf("salerun");
  assert.equal(order.orderID, `salerun:${SALE}`);
  assert.equal(order.priority, "normal");
  assert.match(order.reason, /^carry 1 line to Station 13 \(Region B\): 1,000 Compressed Ore; about 16,000 ISK more than at home after hauling$/);
  assert.deepEqual(mod.ordersOf("trade"), [], "no hub trade order for it");
  assert.equal(order.state, "assigned");
  assert.equal(order.memberID, TRADER);
  // Taken: the whole stack is the trader's now, in its hangar at the HQ.
  const [taken] = memberItems(state, TRADER);
  assert.deepEqual([taken.quantity, taken.locationID, taken.flagID], [1_000, HQ, 4]);
  assert.deepEqual(mod.salesOnHand(), [], "the outbox line was handed off");
  assert.equal(mod.workTrips.tripOf(CORP, TRADER).toStationID, SALE);
  assert.equal(mod.runRecords()[0].stage, "taken");

  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.calls.sell, 1);
  assert.equal(state.corp.balance, 1_000_000 + 600 * 100 * 0.92, "the sale's proceeds, less the pilot's tax");
  assert.equal(state.corp.credits[0].entryTypeID, 10);
  assert.equal(state.corp.credits[0].ownerID1, TRADER);
  assert.equal(state.corp.credits[0].description, "Sale of corp goods in Region B");
  assert.equal(state.wallets.get(TRADER).balance, 5_000, "the pilot keeps its wages, nothing more");
  const logged = mod.sales.recentSales(CORP)[0];
  assert.deepEqual([logged.value, logged.where, logged.lines], [55_200, "Region B", [{ typeID: COMPRESSED, name: "Compressed Ore", quantity: 600 }]]);
  assert.equal(mod.workTrips.tripOf(CORP, TRADER).stage, "home");
  const [left] = memberItems(state, TRADER);
  assert.deepEqual([left.quantity, left.locationID], [400, SALE], "the rest waits in the sale station's hangar for the trip home");

  mod.land(TRADER);
  await mod.pass();
  await mod.pass();
  assert.deepEqual(memberItems(state, TRADER), []);
  const back = state.items.get(90000101);
  assert.deepEqual([back.ownerID, back.locationID, back.flagID, back.quantity], [CORP, OFFICE, INDUSTRY_FLAG, 400], "unsold goods are back in their division");
  assert.equal(state.calls.move.length, 2);
  assert.ok(state.calls.move[0].endsWith(":0:out") && state.calls.move[1].endsWith(":0:back"), "one keyed move out, one back");
  assert.deepEqual(mod.runRecords(), [], "the run is over");
  assert.deepEqual(mod.ordersOf("salerun").filter((entry) => entry.state === "assigned"), [], "its order is done");
  const again = mod.salesOnHand();
  assert.equal(again.length, 1, "the sale job's unsold units wait to be sold again");
  assert.equal(again[0].lines[0].quantity, 400);
  assert.ok(again[0].lines[0].retryAtMs > T0, "after a pause");
  assert.equal(state.calls.take, 1);
  assert.equal(state.calls.handBack, 1);
});

test("raw ore stays: the hub's trade order sells it at home", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: RAW, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state, { homeNets: { [RAW]: 82.8 }, remoteBids: { [RAW]: 100 } });
  await wantProducts(mod, state, "job:1", RAW, 1_000);
  await mod.sales.tradeOrders(CORP);
  assert.deepEqual(mod.sales.runLines(CORP), [], "1 m3 a unit: 240 ISK of haul a unit eats the better bid");
  assert.deepEqual(mod.runs.orders(CORP), []);
  assert.equal((await mod.sales.tradeOrders(CORP))[0].orderID, `trade:${HQ}`);
});

test("a tie stays home", async () => {
  // Region B nets 92 - 2.4 = 89.6 a unit after the haul, as home does.
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 100 * (1 - TAX) - (2 * 12 * 50_000 * 0.01) / 5_000 } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  const orders = await mod.sales.tradeOrders(CORP);
  assert.deepEqual(mod.sales.runLines(CORP), []);
  assert.equal(orders[0].orderID, `trade:${HQ}`);
});

test("the Trader goes before a Hauler with a bigger hold, a Hauler before others; the load is capped by its cargo", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }, { itemID: 90000102, typeID: COMPRESSED, quantity: 300 }],
    members: { [TRADER]: { sub: "trader", cargo: 4 }, [HAULER]: { sub: "hauler", cargo: 50_000 }, [BUILDER]: { cargo: 50_000 } },
  });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_300);
  await mod.sales.tradeOrders(CORP);
  const [order] = mod.runs.orders(CORP);
  const fits = Object.fromEntries([TRADER, HAULER, BUILDER].map((id) => {
    const row = state.members.get(id);
    return [id, mod.runs.fit(CORP, order, { memberID: id, career: "industrialist", sub: row.sub })];
  }));
  assert.ok(fits[TRADER].cost < fits[HAULER].cost && fits[HAULER].cost < fits[BUILDER].cost);
  assert.equal(fits[HAULER].cost, SALE_RUN_TIER_COST + 12, "a Hauler carrying it all, 12 jumps out");
  await mod.pass();
  // 4 m3 holds 400 units: the most valuable line (the 1,000 stack) first, cut to fit.
  const [taken] = memberItems(state, TRADER);
  assert.equal(taken.quantity, 400);
  assert.equal(state.items.get(90000101).quantity, 600);
  const waiting = mod.salesOnHand()[0].lines.filter((line) => line.stage === "wanted").map((line) => [line.itemID, line.quantity]);
  assert.deepEqual(waiting, [[90000101, 600], [90000102, 300]], "the rest still waits in the outbox");
  assert.equal(mod.runRecords()[0].lines.length, 1);
});

test("only the sale's ISK moves: wages paid meanwhile stay with the pilot", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 500 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, wages: 1_234 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 500);
  await mod.pass();
  state.wallets.get(TRADER).balance += 777; // a wage on the way
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.corp.balance - 1_000_000, 500 * 100 * 0.92);
  assert.equal(state.wallets.get(TRADER).balance, 1_234 + 777);
});

for (const crashOn of ["take", "move:out", "sell", "debit", "credit", "move:back", "handBack"]) {
  test(`a restart after the ${crashOn} call neither takes nor pays twice`, async () => {
    const state = eveWorld({
      items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }],
      members: { [TRADER]: { sub: "trader", cargo: 5_000 } },
      bidVolume: 700,
      crashOn,
    });
    let mod = modOver(state);
    await wantProducts(mod, state, "job:1", COMPRESSED, 900);
    for (let step = 0; step < 12; step += 1) {
      if (state.frozen) {
        // The process starts again over what was saved.
        state.frozen = false;
        mod = modOver(state);
      }
      const row = state.members.get(TRADER);
      if (!row.docked && row.to) mod.land(TRADER);
      await mod.pass();
    }
    assert.equal(state.crashOn, null, "the crash happened");
    assert.equal(state.calls.take, 1, "taken once");
    assert.equal(state.calls.sell, 1, "sold once");
    assert.equal(state.corp.balance - 1_000_000, 700 * 100 * 0.92, "paid once");
    assert.equal(state.corp.credits.length, 1);
    assert.equal(state.wallets.get(TRADER).balance, 5_000);
    assert.equal(state.calls.handBack, 1, "handed back once");
    const corpStock = [...state.items.values()].filter((item) => item.ownerID === CORP && item.locationID === OFFICE);
    assert.equal(corpStock.reduce((sum, item) => sum + item.quantity, 0), 300, "100 never taken plus 200 unsold, back in the division");
    assert.deepEqual(memberItems(state, TRADER), []);
    assert.deepEqual(mod.runRecords(), []);
    assert.equal(mod.sales.recentSales(CORP).filter((sale) => String(sale.key || "").startsWith("salerun:")).length, 1, "logged once");
  });
}

test("a ship lost on the way: the goods are lost, logged once", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 500 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 500);
  await mod.pass();
  const [carried] = memberItems(state, TRADER);
  state.items.delete(carried.itemID); // the ship and its cargo gone
  mod.land(TRADER);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  await mod.pass();
  assert.equal(state.warnings.filter((message) => /lost/.test(message)).length, 1);
  assert.equal(state.calls.sell, 0);
  assert.equal(state.corp.balance, 1_000_000);
  assert.deepEqual(mod.runRecords(), []);
  assert.deepEqual(mod.salesOnHand(), [], "nothing to sell again");
});

test("a floor sale's run is urgent, and its value counts against the gap while under way", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 2_000, categoryID: 25 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  state.corp.balance = 0;
  const mod = modOver(state);
  mod.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  mod.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 50_000 });
  await mod.pass();
  const [order] = mod.ordersOf("salerun");
  assert.equal(order.priority, "urgent");
  const [run] = mod.runRecords();
  // 50,000 ISK at 89.6 a unit after the haul: 559 units.
  assert.equal(run.lines[0].quantity, 559);
  assert.ok(mod.runs.pendingValue(CORP) >= 50_000);
  await mod.pass();
  assert.deepEqual(mod.salesOnHand(), [], "the gap is covered by the run under way: nothing more is planned");
});

test("a hand-off refused at the take is tried again next pass, so the outbox stops wanting the taken units", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }],
    members: { [TRADER]: { sub: "trader", cargo: 5_000 } },
  });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, refuseHandOffs: 1 });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  assert.equal(memberItems(state, TRADER)[0].quantity, 1_000, "taken");
  assert.equal(mod.salesOnHand().length, 1, "the refused hand-off left the outbox line");
  await mod.pass();
  assert.deepEqual(mod.salesOnHand(), [], "handed off on the next pass");
  assert.equal(mod.runRecords()[0].lines[0].handed, true);
  assert.equal(state.calls.take, 1);
});

test("a payment the corp refuses: the goods go home all the same, the member is let go, and the payment lands once later", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.corpRefuses = 3; // at the station, and on the next two passes
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.corp.credits.length, 0, "refused at the sale station");
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 55_200, "the debit was undone");
  mod.land(TRADER);
  await mod.pass();
  await mod.pass();
  assert.equal(state.items.get(90000101).ownerID, CORP, "the unsold units are back in the division before the payment");
  assert.deepEqual(mod.ordersOf("salerun").filter((order) => order.state === "assigned"), [], "the order is done: nobody is held");
  assert.equal(mod.runRecords().length, 1, "the run waits for its payment");
  await mod.pass();
  assert.equal(state.corp.credits.length, 1);
  assert.equal(state.corp.balance - 1_000_000, 55_200, "paid once, under new keys");
  assert.equal(state.wallets.get(TRADER).balance, 5_000);
  assert.deepEqual(mod.runRecords(), []);
});

for (const [name, answer] of [
  ["uncertain", { success: false, uncertain: true, errorMsg: "TIMEOUT" }],
  ["fingerprintMismatch", { success: false, fingerprintMismatch: true, errorMsg: "RECEIPT_MISMATCH" }],
  ["IDEMPOTENCY_KEY_REUSED", { success: false, errorMsg: "IDEMPOTENCY_KEY_REUSED" }],
]) {
  test(`LU: a corp credit that answers ${name} may have landed: tried again under the same keys, the corp is paid once and the member's debit is not undone`, async () => {
    const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
    const mod = modOver(state);
    await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
    await mod.pass();
    state.corpAnswers = [answer]; // the first credit lands, the answer does not say so
    mod.land(TRADER);
    await mod.pass();
    assert.equal(state.corp.balance - 1_000_000, 55_200, "landed once");
    assert.equal(state.wallets.get(TRADER).balance, 5_000, "the debit stands: nothing was undone");
    mod.land(TRADER); // back at the home station: the unsold units go home, the payment is tried again
    for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
    assert.deepEqual(mod.runRecords(), [], "settled");
    assert.equal(state.corp.credits.length, 1, "no second credit under a new key");
    assert.equal(state.corp.balance - 1_000_000, 55_200, "paid once");
    assert.equal(state.wallets.get(TRADER).balance, 5_000, "the member keeps only its own ISK");
    assert.equal(new Set(state.corp.commandIDs).size, 1, "the same command ID every time (duplicate answers success)");
  });
}

test("LU: the corp credit goes under the run's own command ID, and a refused one is never tried again (attemptCommandID)", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.corpRefuses = 1;
  mod.land(TRADER);
  await mod.pass();
  const [first] = state.corp.commandIDs;
  const runID = mod.runRecords()[0].runID;
  assert.equal(first, `playerCorp:salerun:${CORP}:${runID}:to-corp`, "attempt 0 is the plain key");
  mod.land(TRADER);
  for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
  assert.deepEqual(mod.runRecords(), [], "paid");
  assert.equal(state.corp.credits.length, 1);
  assert.equal(state.corp.balance - 1_000_000, 55_200, "paid once");
  assert.equal(state.corp.credits[0].idempotencyKey, `${first}:1`, "under attempt 1");
  assert.equal(state.corp.commandIDs.filter((id) => id === first).length, 1, "the refused ID is not replayed");
  assert.equal(state.wallets.get(TRADER).balance, 5_000, "the member keeps only its own ISK");
});

test("LU: a trader kicked mid-run: its unsold goods go back into the division without a session, and the sale is paid once", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.corp.balance - 1_000_000, 55_200, "600 sold and paid at the sale station");
  // Kicked on the way home: no stand-in session for it any more.
  state.departed = new Set([TRADER]);
  const handBacks = state.calls.handBack;
  for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
  const back = state.items.get(90000101);
  assert.deepEqual([back.ownerID, back.locationID, back.flagID, back.quantity], [CORP, OFFICE, INDUSTRY_FLAG, 400], "the 400 unsold are the corp's again");
  assert.equal(state.calls.handBack, handBacks, "no session asked for");
  assert.equal(state.calls.dropBack, 1, "one keyed drop");
  assert.ok([...state.drops.keys()][0].startsWith(`playerCorp:salerun:${CORP}:`));
  assert.deepEqual(memberItems(state, TRADER), [], "nothing left in the ex-member's hangar");
  assert.deepEqual(mod.runRecords(), [], "the run closes");
  assert.equal(state.corp.balance - 1_000_000, 55_200, "paid once");
});

test("LU: a sale that throws after it filled still pays the corp what the stack's drop brought, capped by the bid", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const pressure = [];
  const mod = modOver(state, { onSold: (sale) => pressure.push(sale) });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.sellThrowsAfterFill = true;
  mod.land(TRADER);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.ok(run, "the run waits to bring the 400 unsold home");
  assert.equal(run.lines[0].sold, 600, "the drop is what sold");
  assert.equal(run.lines[0].proceeds, 55_200);
  assert.equal(state.corp.balance - 1_000_000, 55_200, "600 x 100 less tax, not 0");
  assert.equal(state.wallets.get(TRADER).balance, 5_000, "the member keeps only its wages");
  assert.ok(state.warnings.some((text) => /sold 600, but the sale answered/.test(text)));
  // LU: what the drop shows sold is the pressure recorded, once.
  assert.deepEqual(pressure.map((sale) => [sale.quantity, sale.corporationID]), [[600, CORP]]);
  await mod.pass();
  assert.equal(pressure.length, 1, "not again on the next pass");
});

test("LU: a sale that throws after it filled, with other ISK landing during the call: the bid caps what goes to the corp", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const pressure = [];
  const mod = modOver(state, { onSold: (sale) => pressure.push(sale) });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.sellThrowsAfterFill = true;
  state.creditDuringSell = 10_000;
  mod.land(TRADER);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(run.lines[0].sold, 600);
  assert.equal(run.lines[0].proceeds, 55_200, "the wallet gained 65,200; the bid pays 600 x 100 x 0.92");
  assert.equal(state.corp.balance - 1_000_000, 55_200);
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 10_000, "the other 10,000 stays the member's");
  assert.deepEqual(pressure.map((sale) => sale.quantity), [600], "the units sold, not the ISK that landed");
});

test("LU: a sold line the store refused to save is recorded as pressure once, by the save that lands", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const pressure = [];
  const mod = modOver(state, { onSold: (sale) => { if (state.onRecord) state.onRecord(); pressure.push(sale); } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  let refused = 0;
  state.refuseWrite = (path, value) => {
    if (refused || !path.startsWith(`/saleRuns/${CORP}/`) || !value || !(value.lines || []).some((line) => line.stage === "sold")) return false;
    refused += 1;
    return true;
  };
  // The refused save records nothing; the line is owed, and recorded with the next save that lands.
  state.onRecord = () => assert.equal(refused, 1, "only after the refusal");
  mod.land(TRADER);
  await mod.pass();
  assert.equal(refused, 1);
  assert.deepEqual(pressure.map((sale) => [sale.quantity, sale.corporationID]), [[600, CORP]], "recorded once");
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.equal(pressure.length, 1, "never again");
});

test("LU: a trader who moves to another corp after the fill: the read-back sale is recorded under the run's corp", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const pressure = [];
  let mod = modOver(state, { onSold: (sale) => pressure.push(sale) });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  // The process stops right after the fill, before the sold line is saved.
  state.crashOn = "sell";
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.frozen, true);
  // Restarted with the trader gone to another corp; what the stopped process held in memory is gone.
  pressure.length = 0;
  state.frozen = false;
  state.departed = new Set([TRADER]);
  mod = modOver(state, { onSold: (sale) => pressure.push(sale) });
  for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
  assert.deepEqual(pressure.map((sale) => [sale.quantity, sale.corporationID]), [[600, CORP]], "the run's corp, once");
});

test("LU: a wage landing in the member's wallet during a sale that answers stays the member's: the corp gets only the sale", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.creditDuringAnsweredSell = 10_000;
  mod.land(TRADER);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(run.lines[0].sold, 600);
  assert.equal(run.lines[0].proceeds, 55_200, "600 x 100 x 0.92, not the 65,200 the wallet gained");
  assert.equal(state.corp.balance - 1_000_000, 55_200);
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 10_000, "the wage stays the member's");
});

test("LU: a buyer bidding more on arrival than the run was planned at: the corp gets the whole sale, capped at the station's top bid", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state, { topBid: async () => state.bid.price });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  assert.equal(mod.runRecords()[0].lines[0].bid, 100, "planned at 100");
  // On arrival the bid is 120, and a wage lands during the call.
  state.bid.price = 120;
  state.creditDuringAnsweredSell = 10_000;
  mod.land(TRADER);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(run.lines[0].topBid, 120, "read just before the sale");
  assert.equal(run.lines[0].proceeds, 66_240, "600 x 120 x 0.92: none of the sale stays with the member");
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 10_000, "the wage, and only it, stays the member's");
});

test("LU: the top bid that caps proceeds skips a bid whose minimum volume is over the units sold", async () => {
  // bestBidFor: the best bid a sale of that many units can fill.
  const book = [{ price: 200, minVolume: 5_000 }, { price: 120, minVolume: 1 }, { price: 110 }];
  assert.equal(bestBidFor(book, 1_000), 120, "the 200 bid takes no fewer than 5,000");
  assert.equal(bestBidFor(book, 5_000), 200);
  assert.equal(bestBidFor([{ price: 200, minVolume: 5_000 }], 1_000), null, "none can fill");
  assert.equal(bestBidFor(null, 1_000), null);

  // The run asks for the units it carries, and the cap is the bid that can take them.
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const asked = [];
  const mod = modOver(state, {
    topBid: async (typeID, stationID, quantity) => {
      asked.push(quantity);
      return bestBidFor([{ price: 200, minVolume: 5_000 }, { price: state.bid.price, minVolume: 1 }], quantity);
    },
  });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.bid.price = 120;
  state.creditDuringAnsweredSell = 10_000;
  mod.land(TRADER);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.deepEqual(asked, [1_000], "asked once, for the units carried");
  assert.equal(run.lines[0].topBid, 120, "not the 200 bid the sale cannot reach");
  assert.equal(run.lines[0].proceeds, 66_240, "600 x 120 x 0.92");
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 10_000, "the wage stays the member's");
});

test("LU: a wage landing during the top bid's read is not the sale's: a fill stepping down bids pays the corp only the fill", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state, {
    topBid: async () => {
      // The market round trip: a wage lands meanwhile.
      state.wallets.get(TRADER).balance += 10_000;
      return 120;
    },
  });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  // The fill steps down: 300 at 120, then 300 at 100.
  state.bidSteps = [{ price: 120, left: 300 }, { price: 100, left: 300 }];
  mod.land(TRADER);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(run.lines[0].sold, 600);
  assert.equal(run.lines[0].proceeds, (300 * 120 + 300 * 100) * (1 - TAX), "60,720: the fill, under the 66,240 cap, none of the wage");
  assert.equal(state.corp.balance - 1_000_000, 60_720);
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 10_000, "the wage stays the member's");
});

test("LU: a crash right after the drop back, which Stack All merged into another row: no false loss, offered for sale again", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  let mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  // Kicked on the way home; meanwhile another drop left a row of the same type in the division.
  state.departed = new Set([TRADER]);
  state.items.set(90000999, { itemID: 90000999, typeID: COMPRESSED, quantity: 50, ownerID: CORP, locationID: OFFICE, flagID: INDUSTRY_FLAG, stationID: HQ });
  state.mergeOnDrop = true;
  state.crashOn = "dropBack";
  for (let pass = 0; pass < 4 && !state.frozen; pass += 1) await mod.pass();
  assert.equal(state.frozen, true, "stopped right after the drop");
  assert.equal(state.items.has(90000101), false, "the dropped row was merged away");
  state.frozen = false;
  mod = modOver(state);
  for (let pass = 0; pass < 3 && mod.runRecords().length; pass += 1) await mod.pass();
  assert.deepEqual(mod.runRecords(), [], "the run closes");
  assert.equal(state.warnings.some((text) => /lost/.test(text)), false, "no false loss");
  assert.equal(state.items.get(90000999).quantity, 450, "the 400 sit in the surviving row");
  const again = mod.salesOnHand();
  assert.equal(again.length, 1, "the sale job's 400 wait to be sold again");
  assert.deepEqual([again[0].lines[0].itemID, again[0].lines[0].quantity], [90000999, 400], "from the row that holds them now");
  assert.equal(state.calls.dropBack, 2, "the retry answered from the drop's record");
});

test("LU: a departed trader's drop back that answers ambiguous is tried again, never lost; a definite refusal with nothing left is", async () => {
  // The drop landed and Stack All merged its row away; the process stopped before the line was saved.
  const crashed = async () => {
    const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
    let mod = modOver(state);
    await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
    await mod.pass();
    mod.land(TRADER);
    await mod.pass();
    state.departed = new Set([TRADER]);
    state.items.set(90000999, { itemID: 90000999, typeID: COMPRESSED, quantity: 50, ownerID: CORP, locationID: OFFICE, flagID: INDUSTRY_FLAG, stationID: HQ });
    state.mergeOnDrop = true;
    state.crashOn = "dropBack";
    for (let pass = 0; pass < 4 && !state.frozen; pass += 1) await mod.pass();
    assert.equal(state.items.has(90000101), false, "the dropped row was merged away");
    state.frozen = false;
    mod = modOver(state);
    return { state, mod };
  };
  const unsure = await crashed();
  // The drop's record cannot be read on the next two passes.
  const ambiguous = { success: false, ambiguous: true, errorMsg: "PLAYER_CORP_DROP_RECORD_UNREADABLE" };
  unsure.state.dropAnswers = [ambiguous, ambiguous];
  await unsure.mod.pass();
  await unsure.mod.pass();
  assert.equal(unsure.state.warnings.some((text) => /gone before it was handed back/.test(text)), false, "not written off");
  assert.equal(unsure.mod.runRecords().length, 1, "the run waits to try again");
  // The record reads again: its answer names the row that holds the goods.
  for (let pass = 0; pass < 3 && unsure.mod.runRecords().length; pass += 1) await unsure.mod.pass();
  assert.deepEqual(unsure.mod.runRecords(), [], "handed back and closed");
  assert.equal(unsure.state.warnings.some((text) => /gone before it was handed back/.test(text)), false);
  assert.equal(unsure.state.items.get(90000999).quantity, 450);

  // A drop back that throws is not known either.
  const threw = await crashed();
  threw.state.dropAnswers = [() => { throw new Error("connection reset"); }];
  await threw.mod.pass();
  assert.equal(threw.state.warnings.some((text) => /gone before it was handed back/.test(text)), false);
  assert.equal(threw.mod.runRecords().length, 1, "tried again next pass");
  // Definite: refused, not ambiguous, nothing at the itemID: lost.
  const refused = await crashed();
  refused.state.dropAnswers = [{ success: false, ambiguous: false, errorMsg: "ITEM_NOT_FOUND" }];
  await refused.mod.pass();
  assert.ok(refused.state.warnings.some((text) => /gone before it was handed back/.test(text)), "lost");
});

test("LU: a departed trader's drop back is retried with the quantity of its first try, so the receipt never answers a mismatch", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  state.departed = new Set([TRADER]);
  // The first try is not known to have landed (its record unreadable); meanwhile the stack shrank.
  state.dropAnswers = [() => {
    state.items.get(90000101).quantity = 350;
    return { success: false, ambiguous: true, errorMsg: "PLAYER_CORP_DROP_RECORD_UNREADABLE" };
  }];
  for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
  const sent = state.dropRequests.map((request) => request.quantity);
  assert.ok(sent.length >= 2, "tried again");
  assert.deepEqual([...new Set(sent)], [sent[0]], "every try under the key sends the first try's quantity");
  assert.equal(new Set(state.dropRequests.map((request) => request.key)).size, 1, "one key");
});

test("LU: a definite refusal of a pinned drop clears the pin when the stack fell under it: the next try pins the stack as it is, and lands", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  state.departed = new Set([TRADER]);
  // Refused for sure (nothing landed under the key) while the stack shrank under the pin.
  state.dropAnswers = [() => {
    state.items.get(90000101).quantity = 350;
    return { success: false, ambiguous: false, errorMsg: "PLAYER_CORP_OFFICE_REQUIRED" };
  }];
  for (let pass = 0; pass < 6 && mod.runRecords().length; pass += 1) await mod.pass();
  assert.deepEqual(state.dropRequests.map((request) => request.quantity), [400, 350], "pinned again at what is there");
  assert.deepEqual(mod.runRecords(), [], "landed: the run closes");
  assert.equal(state.items.get(90000101).ownerID, CORP);
});

test("LU: a definite refusal that persists with the stack unchanged keeps the pin and writes the run no more", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  state.departed = new Set([TRADER]);
  const refused = () => ({ success: false, ambiguous: false, errorMsg: "NO_OFFICE_AT_STATION" });
  state.dropAnswers = Array.from({ length: 10 }, () => refused);
  const writes = [];
  state.refuseWrite = (path, value) => {
    if (path.startsWith(`/saleRuns/${CORP}/`)) writes.push(value);
    return false;
  };
  for (let pass = 0; pass < 6 && (state.calls.dropBack || 0) < 1; pass += 1) await mod.pass();
  const pinned = writes.length;
  assert.equal(writes[pinned - 1].lines[0].dropQuantity, 400, "pinned before the first try");
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.equal(state.calls.dropBack, 4, "tried each pass");
  assert.equal(writes.length, pinned, "no run write after the first pin");
  assert.deepEqual([...new Set(state.dropRequests.map((request) => request.quantity))], [400]);
});

test("LU: a receipt mismatch never clears the pin: something landed under the key, so every retry sends the first quantity", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  state.departed = new Set([TRADER]);
  // As wiring's dropBack answers it: definite (not ambiguous), the stack smaller than the pin.
  const mismatch = () => ({ success: false, ambiguous: false, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH" });
  state.dropAnswers = [() => {
    state.items.get(90000101).quantity = 350;
    return mismatch();
  }, mismatch, mismatch];
  for (let pass = 0; pass < 8 && (state.dropRequests || []).length < 3; pass += 1) await mod.pass();
  assert.deepEqual(state.dropRequests.map((request) => request.quantity), [400, 400, 400], "the pin stays");
  assert.equal(mod.runRecords()[0].lines[0].dropQuantity, 400);
});

test("LU: a receipt mismatch on a departed trader's drop with no stack left is returned: the goods landed under the key", async () => {
  const departedDrop = async (answers) => {
    const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
    const mod = modOver(state);
    await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
    await mod.pass();
    mod.land(TRADER);
    await mod.pass();
    state.departed = new Set([TRADER]);
    state.dropAnswers = answers(state);
    return { state, mod };
  };
  // A drop sent before pins were landed with another quantity and the stack is
  // gone: every retry under the key answers a mismatch, as wiring's dropBack does.
  const mismatch = () => ({ success: false, ambiguous: false, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH" });
  const landed = await departedDrop((state) => [() => {
    state.items.delete(90000101);
    return mismatch();
  }, ...Array.from({ length: 10 }, () => mismatch)]);
  for (let pass = 0; pass < 6 && landed.mod.runRecords().length; pass += 1) await landed.mod.pass();
  assert.equal(landed.state.warnings.some((text) => /gone before it was handed back/.test(text)), false, "not written off");
  assert.deepEqual(landed.mod.runRecords(), [], "returned: the run closes");
  assert.equal(landed.state.calls.dropBack, 1, "not tried again");
  assert.equal(landed.state.warnings.filter((text) => /not handed back/.test(text)).length, 0, "no warning a pass");
  assert.ok((landed.state.infos || []).some((text) => /in the division under an earlier drop/.test(text)));

  // An earlier drop moved the whole stack (its itemID kept) into the division:
  // the corp owns it there, so the mismatch closes the run too.
  const moved = await departedDrop((state) => [() => {
    Object.assign(state.items.get(90000101), { ownerID: CORP, locationID: OFFICE, flagID: INDUSTRY_FLAG });
    return mismatch();
  }, ...Array.from({ length: 10 }, () => mismatch)]);
  for (let pass = 0; pass < 6 && moved.mod.runRecords().length; pass += 1) await moved.mod.pass();
  assert.deepEqual(moved.mod.runRecords(), [], "returned: the run closes");
  assert.equal(moved.state.calls.dropBack, 1, "not tried again");
  assert.equal(moved.state.items.get(90000101).quantity, 400, "the unsold 400, whole, in the division");
  assert.equal(moved.state.warnings.some((text) => /gone before it was handed back|not handed back/.test(text)), false);

  // The stack still the trader's (owned by the member, in its hangar): the mismatch waits.
  const still = await departedDrop(() => Array.from({ length: 10 }, () => mismatch));
  for (let pass = 0; pass < 3; pass += 1) await still.mod.pass();
  assert.equal(still.mod.runRecords().length, 1, "the run waits");
  assert.equal(still.state.items.get(90000101).ownerID, TRADER);

  // A plain ambiguous answer with the stack gone still waits: it may not have landed.
  const ambiguous = () => ({ success: false, ambiguous: true, errorMsg: "PLAYER_CORP_DROP_RECORD_UNREADABLE" });
  const unsure = await departedDrop((state) => [() => {
    state.items.delete(90000101);
    return ambiguous();
  }, ambiguous, ambiguous]);
  for (let pass = 0; pass < 3; pass += 1) await unsure.mod.pass();
  assert.equal(unsure.mod.runRecords().length, 1, "the run waits");
  assert.equal(unsure.mod.runRecords()[0].lines[0].stage === "returned" || unsure.mod.runRecords()[0].lines[0].stage === "lost", false);
  assert.ok(unsure.state.calls.dropBack >= 2, "tried again");
});

test("LU: a departed trader whose stack keeps shrinking under sure refusals costs one run save a pass, not a pin and an unpin", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  state.departed = new Set([TRADER]);
  const shrink = () => {
    state.items.get(90000101).quantity -= 50;
    return { success: false, ambiguous: false, errorMsg: "NO_OFFICE_AT_STATION" };
  };
  state.dropAnswers = [shrink, shrink, shrink, shrink];
  // The first pass pins (one save) and re-pins after its refusal (one more).
  await mod.pass();
  const writes = [];
  state.refuseWrite = (path, value) => {
    if (path.startsWith(`/saleRuns/${CORP}/`)) writes.push(value.lines[0].dropQuantity);
    return false;
  };
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.deepEqual(writes, [300, 250, 200], "one save a pass, each straight to the stack as it is");
  assert.deepEqual(state.dropRequests.map((request) => request.quantity), [400, 350, 300, 250], "each try sends the pin the last pass left");
});

test("LU: a departed trader's line with no stack and no count pins nothing and saves nothing for it each pass", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  state.departed = new Set([TRADER]);
  // The stack gone and the line's count lost: nothing to pin.
  const [path] = Object.keys(state.repo.rows).filter((key) => key.startsWith(`/saleRuns/${CORP}/`));
  state.repo.rows[path].stage = "returning";
  state.repo.rows[path].lines[0] = { ...state.repo.rows[path].lines[0], stage: "handing", back: 0 };
  state.items.delete(90000101);
  const ambiguous = () => ({ success: false, ambiguous: true, errorMsg: "PLAYER_CORP_DROP_RECORD_UNREADABLE" });
  state.dropAnswers = [ambiguous, ambiguous, ambiguous];
  const saved = [];
  state.refuseWrite = (writePath, value) => {
    if (writePath === path) saved.push(value);
    return false;
  };
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.deepEqual(state.dropRequests.map((request) => request.quantity), [0, 0, 0], "asked each pass: the record may still answer");
  assert.equal(saved.length, 0, "no pin of 0 saved");
  assert.equal(mod.runRecords()[0].lines[0].dropQuantity, undefined);
});

test("LU: a trader kicked while the goods are taken, before it set off: they go back into the division, nothing sold", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  assert.equal(mod.runRecords()[0].stage, "taken");
  state.departed = new Set([TRADER]);
  for (let pass = 0; pass < 5 && mod.runRecords().length; pass += 1) await mod.pass();
  const back = state.items.get(90000101);
  assert.deepEqual([back.ownerID, back.locationID, back.flagID, back.quantity], [CORP, OFFICE, INDUSTRY_FLAG, 1_000]);
  assert.equal(state.calls.sell, 0);
  assert.equal(state.calls.dropBack, 1);
  assert.deepEqual(memberItems(state, TRADER), []);
  assert.deepEqual(mod.runRecords(), []);
  assert.equal(state.corp.balance, 1_000_000, "nothing paid");
});

test("LU: wiring's isMember: active in that corp now; departed, active in another corp, or unknown is not", () => {
  const { activeMemberOf } = require("../src/_secondary/playerCorporations/wiring");
  const rows = {
    [TRADER]: { characterID: TRADER, corporationID: CORP, state: "active" },
    [HAULER]: { characterID: HAULER, corporationID: 90000077, state: "active" },
    [BUILDER]: { characterID: BUILDER, corporationID: CORP, state: "departed" },
  };
  const isMember = activeMemberOf({ getMember: (id) => rows[id] || null });
  assert.equal(isMember(CORP, TRADER), true);
  assert.equal(isMember(CORP, HAULER), false, "active, but in another corp");
  assert.equal(isMember(90000077, HAULER), true);
  assert.equal(isMember(CORP, BUILDER), false, "departed");
  assert.equal(isMember(CORP, 90000099), false, "unknown");
});

test("LU: a refused corp credit whose undo fails keeps its keys until the member has its ISK back", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.corpRefuses = 1;
  state.undoRefuses = 1;
  mod.land(TRADER);
  await mod.pass();
  const [first] = state.corp.commandIDs;
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 55_200 - 55_200, "debited, the undo failed");
  assert.equal(mod.runRecords()[0].attempt || 0, 0, "no new keys while the ISK is out");
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 55_200, "the undo lands on the next pass, the same keys");
  assert.deepEqual(state.corp.commandIDs.slice(0, 2), [first, first], "the refusal replayed under the same ID");
  assert.equal(mod.runRecords()[0].attempt, 1);
  for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
  assert.equal(state.corp.credits.length, 1);
  assert.equal(state.corp.credits[0].idempotencyKey, `${first}:1`);
  assert.equal(state.corp.balance - 1_000_000, 55_200, "paid once");
  assert.equal(state.wallets.get(TRADER).balance, 5_000, "the member keeps its wages, nothing more");
});

test("a take eve.js refuses pauses the line: no run is offered for it again at once", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  state.refuseTakes = true;
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  assert.equal(state.calls.take, 1);
  assert.deepEqual(mod.runRecords(), []);
  assert.ok(mod.salesOnHand()[0].lines[0].retryAtMs > T0, "paused");
  await mod.pass();
  await mod.pass();
  assert.equal(state.calls.take, 1, "not tried again during the pause");
  assert.deepEqual(mod.ordersOf("salerun").filter((order) => order.state === "open"), []);
});

// ---- S-7: minimum gain, bid volume, a home bid that is back ----

test("no run unless it brings at least SALE_RUN_MIN_GAIN more than selling at home", async () => {
  assert.equal(SALE_RUN_MIN_GAIN, 5_000_000);
  // 16 ISK a unit more than home (92 - 2.4 haul - 73.6): 200,000 units bring 3.2M.
  const small = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 200_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const smallMod = modOver(small, { homeNets: { [COMPRESSED]: 73.6 }, minGain: SALE_RUN_MIN_GAIN });
  await wantProducts(smallMod, small, "job:1", COMPRESSED, 200_000);
  const orders = await smallMod.sales.tradeOrders(CORP);
  assert.deepEqual(smallMod.sales.runLines(CORP), [], "3.2M ISK more is not worth a member's trip");
  assert.deepEqual(smallMod.runs.orders(CORP), []);
  assert.equal(orders[0].orderID, `trade:${HQ}`, "sold at home instead");
  // 400,000 units bring 6.4M: a run.
  const big = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 400_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const bigMod = modOver(big, { homeNets: { [COMPRESSED]: 73.6 }, minGain: SALE_RUN_MIN_GAIN });
  await wantProducts(bigMod, big, "job:1", COMPRESSED, 400_000);
  assert.deepEqual(await bigMod.sales.tradeOrders(CORP), [], "no hub order: it goes on a run");
  const [order] = bigMod.runs.orders(CORP);
  assert.match(order.reason, /about 6,400,000 ISK more than at home after hauling$/);
});

test("a run carries no more than the region's bid takes, and no second run goes while the first carries it all", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 }, [HAULER]: { sub: "hauler", cargo: 5_000 } } });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, remoteQuantity: { [COMPRESSED]: 300 } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.sales.tradeOrders(CORP);
  const [order] = mod.runs.orders(CORP);
  assert.match(order.reason, /: 300 Compressed Ore;/, "the order names what the bid takes");
  await mod.pass();
  const [taken] = memberItems(state, TRADER);
  assert.equal(taken.quantity, 300, "the bid takes 300: the hold has room for all 1,000");
  assert.equal(state.items.get(90000101).quantity, 700);
  assert.equal(mod.runRecords().length, 1);
  const orders = await mod.sales.tradeOrders(CORP);
  assert.deepEqual(mod.runs.orders(CORP), [], "the bid's 300 are on their way: no run for the rest");
  assert.deepEqual(mod.sales.runLines(CORP), [], "and the rest is not left tagged for a run nobody makes");
  assert.equal(orders[0].orderID, `trade:${HQ}`, "it sells at home");
  assert.match(orders[0].reason, /700 Compressed Ore/);
  assert.deepEqual(memberItems(state, HAULER), []);
});

test("a run that finds the bid smaller than the board read tells the board to read the region again", async () => {
  const gone = [];
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 200 });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, remoteQuantity: { [COMPRESSED]: 300 }, onBidGone: (regionID, typeID) => gone.push([regionID, typeID]) });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.corp.balance - 1_000_000, 200 * 100 * 0.92, "200 sold");
  assert.deepEqual(gone, [[REGION_B, COMPRESSED]], "100 left unsold: the cached bid is dropped");
});

test("what a run sold is recorded as the corp's own pressure at the sale station and its region (V-6)", async () => {
  const sold = [];
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, onSold: (sale) => sold.push(sale) });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  assert.deepEqual(sold, [], "nothing sold on the way");
  mod.land(TRADER);
  await mod.pass();
  // No pressure book on the route here: no anchor, so the units go in at the bid.
  assert.deepEqual(sold, [{ typeID: COMPRESSED, stationID: SALE, regionID: REGION_B, quantity: 600, corporationID: CORP, value: 60_000 }]);
});

test("LU: a run with no hold line never sells under the bid it went for, less 10%, nor under the home net", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.deepEqual([run.lines[0].holdGross, run.lines[0].costNet], [0, 0], "no hold line known, no cost");
  assert.deepEqual([run.lines[0].bid, run.lines[0].homeNet], [100, 73.6]);
  // The bid fell to 70 before the trader got there: under both floors (90 off the bid, 80 the home net gross).
  state.bid.price = 70;
  mod.land(TRADER);
  await mod.pass();
  const [after] = mod.runRecords();
  assert.equal(after.lines[0].price, 90, "the order asks at the floor, not 0.01");
  assert.equal(after.lines[0].sold, 0, "nothing sold into the low bid");
  assert.equal(state.corp.balance, 1_000_000, "nothing paid");
  // A home net above the bid floor raises it.
  const homeState = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const home = modOver(homeState, { homeNets: { [COMPRESSED]: 85 }, runTag: (tag) => ({ ...tag, holdBelow: 0 }) });
  await wantProducts(home, homeState, "job:1", COMPRESSED, 1_000);
  await home.pass();
  assert.equal(home.runRecords().length, 1, "a run goes: the region still nets more");
  homeState.bid.price = 70;
  home.land(TRADER);
  await home.pass();
  assert.equal(home.runRecords()[0].lines[0].price, Math.ceil((85 / (1 - TAX)) * 100) / 100, "the home net, gross");
});

test("LU: no run starts for a line whose floor is not known (no bid, hold line or home net)", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state, { runTag: (tag) => ({ ...tag, bid: 0, holdGross: 0, costNet: 0, homeNet: 0 }) });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.deepEqual(mod.runRecords(), [], "no run");
  assert.deepEqual(mod.ordersOf("salerun"), [], "no order for one");
  assert.equal(state.calls.take, 0, "nothing taken from the division");
});

test("a run saved before floors were, with none on its line, sells nothing and brings the goods home", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  const [path] = Object.keys(state.repo.rows).filter((key) => key.startsWith(`/saleRuns/${CORP}/`));
  const { homeNet, ...old } = state.repo.rows[path].lines[0];
  assert.equal(homeNet, 0, "no home buyer here");
  const { holdGross, costNet, ...older } = old;
  assert.deepEqual([holdGross, costNet], [0, 0]);
  state.repo.rows[path].lines[0] = { ...older, bid: 0, holdBelow: 0 };
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.calls.sell, 0, "no order at any price");
  assert.ok(state.warnings.some((text) => /not sold: no floor price known/.test(text)));
  assert.equal(mod.runRecords()[0].lines[0].left, 1_000);
  assert.equal(state.corp.balance, 1_000_000);
});

test("a home bid that is back as good drops the run tag: the line sells at home", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const homeNets = {};
  const mod = modOver(state, { homeNets });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.sales.tradeOrders(CORP);
  assert.equal(mod.sales.runLines(CORP).length, 1, "nobody buys at home: tagged for region B");
  homeNets[COMPRESSED] = 89.6; // the home bid is back, netting what region B nets after the haul
  const orders = await mod.sales.tradeOrders(CORP);
  assert.deepEqual(mod.sales.runLines(CORP), [], "the tag is gone");
  assert.deepEqual(mod.runs.orders(CORP), []);
  assert.equal(orders[0].orderID, `trade:${HQ}`);
});

// ---- the pilot's own sales tax, and lines waiting for a run ----

const ACCOUNTING = 0.0448; // Accounting IV; TAX (8%) is none
const oneStack = (quantity = 1_000) => [{ itemID: 90000101, typeID: COMPRESSED, quantity }];
const fitOf = (mod, state, memberID) => {
  const row = state.members.get(memberID);
  return mod.runs.fit(CORP, mod.runs.orders(CORP)[0], { memberID, career: "industrialist", sub: row.sub });
};

test("a run's order holds the hold line gross: a pilot without Accounting sells at a bid over it, not 3.8% above", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  // Tagged at 4.48%; the pilot pays 8%. The bid is 100, the hold line 98.
  const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX }, holdLine: 98 });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  assert.deepEqual([mod.runRecords()[0].lines[0].holdGross, mod.runRecords()[0].lines[0].costNet], [98, 0]);
  mod.land(TRADER);
  await mod.pass();
  const [line] = mod.runRecords()[0].lines;
  assert.deepEqual([line.price, line.sold], [98, 1_000]);
});

test("a unit cost is net: the order is grossed up by the pilot's own tax, and a pilot it would not sell for is not sent; one with Accounting is", async () => {
  const members = { [TRADER]: { sub: "trader", cargo: 5_000 }, [HAULER]: { sub: "hauler", cargo: 5_000 } };
  const state = eveWorld({ items: oneStack(), members });
  // A unit nets 93.12 at 4.48%, 89.60 at 8%; it cost 92.50. The hold line over the bid does not count.
  const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX, [HAULER]: ACCOUNTING }, holdLine: 110 });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 92.5);
  await mod.sales.tradeOrders(CORP);
  assert.deepEqual(mod.sales.runLines(CORP).map((line) => [line.run.costNet, line.run.holdGross, line.run.taxRate]), [[92.5, 0, ACCOUNTING]]);
  assert.match(fitOf(mod, state, TRADER).blocked, /^a free pilot's 8% sales tax leaves no profit: one with more Accounting must sell at Station 13$/);
  assert.ok(fitOf(mod, state, HAULER).cost > 0, "a Hauler with Accounting goes before a Trader who would bring it all back");
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(run.memberID, HAULER);
  mod.land(HAULER);
  await mod.pass();
  const [line] = mod.runRecords()[0].lines;
  assert.deepEqual([line.price, line.sold], [Math.ceil((92.5 / (1 - ACCOUNTING)) * 100) / 100, 1_000]);
});

test("with only pilots who could not sell it, the order waits and says why; nothing is taken", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 }, [HAULER]: { sub: "hauler", cargo: 5_000 } } });
  const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX, [HAULER]: ACCOUNTING } });
  state.members.get(HAULER).docked = false; // the one who could is away
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 92.5);
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  const [order] = mod.ordersOf("salerun");
  assert.equal(order.state, "open");
  assert.match(order.blockedBy, /8% sales tax leaves no profit: one with more Accounting must sell at Station 13/);
  assert.equal(state.calls.take, 0);
  assert.deepEqual(mod.runRecords(), []);
});

test("of two Traders the one with more Accounting goes, though it is farther; the load left behind still counts more than the tax", async () => {
  const members = { [TRADER]: { sub: "trader", cargo: 5_000, base: stationIn(12) }, [HAULER]: { sub: "trader", cargo: 5_000 } };
  const state = eveWorld({ items: oneStack(), members });
  const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX, [HAULER]: ACCOUNTING } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.sales.tradeOrders(CORP);
  assert.ok(fitOf(mod, state, HAULER).cost < fitOf(mod, state, TRADER).cost, "12 jumps at 4.48% before 1 jump at 8%");
  state.members.get(HAULER).cargo = 5; // half the load
  assert.ok(fitOf(mod, state, TRADER).cost < fitOf(mod, state, HAULER).cost, "the whole load at 8% brings more than half of it at 4.48%");
  state.members.get(HAULER).cargo = 5_000;
  state.members.get(HAULER).sub = "hauler";
  assert.ok(fitOf(mod, state, TRADER).cost < fitOf(mod, state, HAULER).cost, "a Trader who sells it still goes before a Hauler");
  assert.equal(mod.runs.loadFor(mod.sales.runLines(CORP), 5_000).length, 1);
});

test("the load must make the run's minimum gain at the pilot's own tax and in its own hold", async () => {
  const members = { [TRADER]: { sub: "trader", cargo: 5_000 }, [HAULER]: { sub: "hauler", cargo: 5 }, [BUILDER]: { cargo: 5_000 } };
  const state = eveWorld({ items: oneStack(), members });
  // 1,000 units bring 93,120 at 4.48%, 89,600 at 8%.
  const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX, [HAULER]: ACCOUNTING, [BUILDER]: ACCOUNTING }, minGain: 90_000 });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.sales.tradeOrders(CORP);
  assert.match(fitOf(mod, state, TRADER).blocked, /^a free pilot's load \(its hold, 8% sales tax\) gains under 90,000 ISK at Station 13$/);
  assert.match(fitOf(mod, state, HAULER).blocked, /gains under 90,000 ISK/, "half the load");
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(run.memberID, BUILDER);
  assert.equal(run.lines[0].net, 93.12, "the run expects what its pilot nets");
});

test("a pilot with a higher tax takes only as many units as clear the stop at its tax (V-6)", async () => {
  const taken = async (rate) => {
    const state = eveWorld({ items: oneStack(5), members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidPrice: 1e8 });
    const pressure = { observe: (where, bid) => bid, pressureAt: () => 0 };
    const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: rate }, remoteBids: { [COMPRESSED]: 1e8 }, pressure });
    // The bid is 100M (10 units of depth): the stop is 89.0M at 4.48%, 92.4M at 8%.
    await wantProducts(mod, state, "job:1", COMPRESSED, 5, 85_000_000);
    await mod.pass();
    return mod.runRecords()[0].lines[0].quantity;
  };
  assert.equal(await taken(ACCOUNTING), 3);
  assert.equal(await taken(TAX), 2);
});

test("a run saved before the stop's parts were kept apart sells as it was planned after a restart", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  const [path] = Object.keys(state.repo.rows).filter((key) => key.startsWith(`/saleRuns/${CORP}/`));
  const { holdGross, costNet, ...old } = state.repo.rows[path].lines[0];
  assert.deepEqual([holdGross, costNet], [0, 0]);
  state.repo.rows[path].lines[0] = { ...old, holdBelow: 85 };
  const restarted = modOver(state);
  restarted.land(TRADER);
  await restarted.pass();
  const [line] = restarted.runRecords()[0].lines;
  assert.deepEqual([line.price, line.sold], [Math.ceil((85 / (1 - TAX)) * 100) / 100, 1_000], "its stop, net, grossed up as before");
});

test("a waiting line's tag saved before the new fields is offered to a pilot, and tagged afresh by the next pass", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  const [path] = Object.keys(state.repo.rows).filter((key) => key.startsWith(`/sales/${CORP}/`));
  const oldTag = { stationID: SALE, regionID: REGION_B, jumps: 12, bid: 100, net: 89.6, homeNet: 0, holdBelow: 85, unitVolume: 0.01, bidQuantity: 0 };
  state.repo.rows[path].lines[0].run = { ...oldTag };
  assert.ok(Number.isFinite(fitOf(mod, state, TRADER).cost), "its price, 92.40, is under the bid");
  state.repo.rows[path].lines[0].run = { ...oldTag, holdBelow: 93 };
  assert.ok(fitOf(mod, state, TRADER).blocked, "101.09 is over it");
  await mod.sales.tradeOrders(CORP);
  const [tagged] = mod.sales.runLines(CORP);
  assert.deepEqual([tagged.run.holdBelow, tagged.run.holdGross, tagged.run.costNet, tagged.run.gross, tagged.run.taxRate], [undefined, 0, 0, 100, TAX]);
});

test("a line held at home is weighed for a run after every trade visit, and joins another to make the minimum gain", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }, { itemID: 90000201, typeID: RAW, quantity: 10 }],
    members: { [TRADER]: { sub: "trader", cargo: 5_000 } },
  });
  // 1,000 units gain 89,600 on a run; raw ore sells at home, so a trader visits.
  const mod = modOver(state, { homeNets: { [RAW]: 90 }, minGain: 150_000 });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await wantProducts(mod, state, "job:2", RAW, 10);
  await mod.pass();
  const held = () => mod.salesOnHand().flatMap((sale) => sale.lines).find((line) => line.itemID === 90000101);
  assert.deepEqual([held().stage, held().run, held().retryAtMs], ["wanted", undefined, undefined], "alone it is no run; the visit does not pause it");
  // Ten minutes on, well inside a pause, as much again is delivered.
  state.clock.t += 10 * 60_000;
  state.items.set(90000102, { itemID: 90000102, typeID: COMPRESSED, quantity: 1_000, ownerID: CORP, locationID: OFFICE, flagID: INDUSTRY_FLAG, stationID: HQ });
  await wantProducts(mod, state, "job:3", COMPRESSED, 1_000);
  await mod.pass();
  const [run] = mod.runRecords();
  assert.ok(run, "together they make a run");
  assert.deepEqual(run.lines.map((line) => line.sourceItemID).sort(), [90000101, 90000102]);
});

// ---- a line is tagged only for a run somebody could fly, and not for good ----

const MIN = 60_000;
const HOUR = 60 * MIN;
const outboxLine = (mod, itemID = 90000101) => mod.salesOnHand().flatMap((sale) => sale.lines).find((line) => line.itemID === itemID) || null;

test("a line no pilot of the corp could sell on a run goes home: it sells there, or is listed as held", async () => {
  const members = { [TRADER]: { sub: "trader", cargo: 5_000 } };
  // A unit cost 92.50, the pilot pays 8%: 89.60 a unit. Home takes it at 92.60 net.
  const home = eveWorld({ items: oneStack(), members });
  const sells = modOver(home, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX }, homeNets: { [COMPRESSED]: 92.6 } });
  await wantProducts(sells, home, "job:1", COMPRESSED, 1_000, 92.5);
  await sells.sales.tradeOrders(CORP);
  assert.deepEqual(sells.sales.runLines(CORP), []);
  assert.equal((await sells.sales.tradeOrders(CORP))[0].orderID, `trade:${HQ}`);
  const held = eveWorld({ items: oneStack(), members });
  const waits = modOver(held, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX } });
  await wantProducts(waits, held, "job:1", COMPRESSED, 1_000, 92.5);
  assert.deepEqual(await waits.sales.tradeOrders(CORP), []);
  assert.equal(outboxLine(waits).run, undefined, "not withheld for a run nobody can fly");
  // A pilot with Accounting joins: tagged again, free or not.
  held.members.set(HAULER, { memberID: HAULER, career: "industrialist", sub: "hauler", base: HQ, cargo: 5_000, docked: false, stationID: HQ, to: null });
  const joined = modOver(held, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX, [HAULER]: ACCOUNTING } });
  await joined.sales.tradeOrders(CORP);
  assert.equal(joined.sales.runLines(CORP).length, 1);
});

test("who could fly a run: an industrialist whose own work it is, with a hold, a route and a load that makes the minimum gain", async () => {
  const tagged = async (member, options = {}) => {
    const state = eveWorld({ items: [{ itemID: 90000101, typeID: RAW, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000, ...member } } });
    Object.assign(state.members.get(TRADER), member.row || {});
    const mod = modOver(state, { minGain: 8_000, ...options });
    await wantProducts(mod, state, "job:1", RAW, 1_000);
    await mod.sales.tradeOrders(CORP);
    return mod.sales.runLines(CORP).length;
  };
  // Raw ore, 1 m3 a unit, nets 92 less 240 of haul at the route's cargo: a better bid for it here.
  const options = { remoteBids: { [RAW]: 500 } }; // 220 a unit
  assert.equal(await tagged({}, options), 1);
  assert.equal(await tagged({ cargo: 0 }, options), 0, "no hold");
  assert.equal(await tagged({ cargo: 30 }, options), 0, "30 units gain 6,600 a trip");
  assert.equal(await tagged({ row: { career: "miner", sub: null } }, options), 0, "not an industrialist");
  assert.equal(await tagged({ sub: "scientist" }, options), 0, "a Scientist's own work is not a trip");
  assert.equal(await tagged({ base: 1 }, options), 0, "no route from its base");
  assert.equal(await tagged({ cargo: 0 }, { ...options, pilots: false }), 1, "pilots that cannot be told hold nothing back");
});

test("of two lines for one station only the one a pilot could sell is tagged", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }, { itemID: 90000102, typeID: RAW, quantity: 10 }],
    members: { [TRADER]: { sub: "trader", cargo: 5_000 } },
  });
  // Compressed cost 92.50 (only Accounting sells it), raw ore at a 500 bid sells at any tax.
  const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: TAX }, remoteBids: { [COMPRESSED]: 100, [RAW]: 500 } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 92.5);
  await wantProducts(mod, state, "job:2", RAW, 10);
  await mod.sales.tradeOrders(CORP);
  assert.deepEqual(mod.sales.runLines(CORP).map((line) => line.typeID), [RAW]);
});

test("the pilots and their taxes are read once for a pass, however many lines there are", async () => {
  const items = Array.from({ length: 30 }, (_, n) => ({ itemID: 90000101 + n, typeID: COMPRESSED, quantity: 100 }));
  const state = eveWorld({ items, members: { [TRADER]: { sub: "trader", cargo: 5_000 }, [HAULER]: { sub: "hauler", cargo: 5_000 }, [BUILDER]: { cargo: 5_000 } } });
  let reads = 0;
  const taxes = new Proxy({}, { get: () => { reads += 1; return TAX; } });
  const mod = modOver(state, { taxes });
  await wantProducts(mod, state, "job:1", COMPRESSED, 3_000);
  await mod.sales.tradeOrders(CORP);
  assert.equal(mod.sales.runLines(CORP).length, 30);
  // The stand-in reads its table twice a tax.
  assert.equal(reads / 2, 3);
  await mod.sales.tradeOrders(CORP);
  assert.equal(reads / 2, 3);
});

// A capable pilot who never comes: the line sells at home at 73.60 net, a run would net 89.60.
async function nobodyComes(options = {}) {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  state.members.get(TRADER).docked = false;
  const settings = { homeNets: { [COMPRESSED]: 73.6 }, remoteBids: { [COMPRESSED]: 100 }, homeTakes: {}, homeSells: true, ...options };
  const mod = modOver(state, settings);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  const pass = async (which = mod) => {
    const orders = await which.sales.tradeOrders(CORP);
    return { home: orders.length === 1, tagged: which.sales.runLines(CORP).length === 1 };
  };
  // A trader's visit to the HQ.
  const visit = (which = mod) => which.sales.tradeStart(CORP, { orderID: `trade:${HQ}`, payload: { stationID: HQ } }, { memberID: TRADER });
  return { state, settings, mod, pass, visit };
}
const waitOf = (state) => (state.repo.rows[`/saleRunWait/${CORP}`] || {})[`${COMPRESSED}:${HQ}`];

test("a line is withheld from the trader at home for a run only so long; then it keeps its tag and what a home bid takes of it sells too", async () => {
  const w = await nobodyComes({ homeTakes: { [COMPRESSED]: 300 } });
  assert.deepEqual(await w.pass(), { home: false, tagged: true });
  await w.visit();
  assert.equal(w.state.items.get(90000101).quantity, 1_000, "withheld: a visit passes it by");
  // The price moves every pass, and is gone for one; a restart half way: the wait goes on.
  for (let step = 1; step <= 5; step += 1) {
    w.state.clock.t = T0 + step * 20 * MIN;
    w.settings.remoteBids[COMPRESSED] = step === 3 ? 10 : 100 + step;
    assert.equal((await w.pass()).tagged, step !== 3);
  }
  const restarted = modOver(w.state, w.settings);
  w.state.clock.t = T0 + RUN_WAIT_MS;
  assert.deepEqual(await w.pass(restarted), { home: true, tagged: true }, "both: whichever comes first");
  const [order] = await restarted.sales.tradeOrders(CORP);
  assert.match(order.reason, /: 300 Compressed Ore$/, "what the home bid takes");
  await w.visit(restarted);
  const line = outboxLine(restarted);
  assert.deepEqual([w.state.items.get(90000101).quantity, line.quantity, line.stage], [700, 700, "wanted"]);
  assert.ok(line.run, "the sale leaves its tag");
  assert.deepEqual(restarted.sales.runLines(CORP).map((entry) => entry.quantity), [700], "a run may take the rest");
  assert.deepEqual(await w.pass(restarted), { home: true, tagged: true });
});

test("a home that takes a handful of units never keeps the stack from a run: the pilot who comes late flies it", async () => {
  const w = await nobodyComes({ homeTakes: { [COMPRESSED]: 5 } });
  for (let minute = 0; minute <= 130; minute += 10) {
    w.state.clock.t = T0 + minute * MIN;
    assert.equal((await w.pass()).tagged, true, `minute ${minute}`);
  }
  w.state.members.get(TRADER).docked = true;
  w.state.clock.t = T0 + 131 * MIN;
  for (let pass = 0; pass < 3 && !w.mod.runRecords().length; pass += 1) await w.mod.pass();
  const [run] = w.mod.runRecords();
  assert.ok(run, "it goes at once, not hours later");
  assert.ok(run.lines[0].quantity >= 990);
});

test("a run that takes and brings back, or whose trip is refused, does not start the wait over: the goods get home orders all the same", async () => {
  const refused = await nobodyComes();
  refused.state.members.get(TRADER).docked = true;
  refused.state.refuseTrips = true;
  let home = 0;
  let takes = 0;
  for (let minute = 0; minute <= 6 * 60; minute += 5) {
    refused.state.clock.t = T0 + minute * MIN;
    await refused.mod.pass();
    if (minute < 120) assert.equal(refused.mod.ordersOf("trade").length, 0);
    takes = refused.state.calls.take;
    if (refused.state.items.get(90000101) === undefined) { home = minute; break; }
  }
  assert.ok(takes >= 2, "the run tried");
  assert.ok(home >= 120 && home <= 160, `sold at home at minute ${home}`);
  assert.deepEqual([refused.mod.runRecords(), refused.mod.salesOnHand()], [[], []]);

  // A run that sells nothing over there: the bid is gone by the time it lands.
  const empty = await nobodyComes();
  empty.state.members.get(TRADER).docked = true;
  empty.state.bid.price = 5;
  const since = [];
  for (let minute = 0; minute <= 240 && empty.state.items.get(90000101); minute += 10) {
    empty.state.clock.t = T0 + minute * MIN;
    await empty.mod.pass();
    if (!empty.state.members.get(TRADER).docked) empty.mod.land(TRADER);
    if (waitOf(empty.state)) since.push(waitOf(empty.state).sinceMs);
  }
  assert.ok(empty.state.calls.sell > 0 && empty.state.calls.handBack > 0);
  assert.deepEqual([...new Set(since)], [T0]);
  assert.equal(empty.state.items.get(90000101), undefined, "sold at home in the end");
});

test("a run that sells some of a type ends its wait at the hub it came from, and the rest waits anew", async () => {
  const w = await nobodyComes();
  w.state.members.get(TRADER).docked = true;
  w.state.bid.left = 600;
  await w.mod.pass();
  assert.equal(waitOf(w.state).sinceMs, T0);
  w.state.clock.t = T0 + 110 * MIN;
  w.mod.land(TRADER);
  await w.mod.pass();
  assert.equal(waitOf(w.state), undefined, "600 sold");
  w.mod.land(TRADER);
  for (let pass = 0; pass < 2; pass += 1) await w.mod.pass();
  w.state.members.get(TRADER).docked = false;
  w.state.clock.t = T0 + 150 * MIN;
  assert.deepEqual(await w.pass(), { home: false, tagged: true }, "the 400 that came back wait for a run again");
  assert.equal(waitOf(w.state).sinceMs, T0 + 150 * MIN);
});

test("a type's wait is forgotten two hours after it was last tagged at the hub, not before; tagged again before that, a run has it to itself for five minutes", async () => {
  const w = await nobodyComes();
  await w.pass();
  const without = async (after) => {
    w.settings.remoteBids[COMPRESSED] = 10;
    w.state.clock.t += after;
    await w.pass();
  };
  w.state.clock.t = T0 + 3 * HOUR;
  assert.deepEqual(await w.pass(), { home: true, tagged: true });
  await without(MIN);
  assert.equal(waitOf(w.state).offMs, T0 + 3 * HOUR + MIN);
  await without(RUN_WAIT_FORGET_MS - MIN);
  w.settings.remoteBids[COMPRESSED] = 100;
  const back = w.state.clock.t;
  await w.pass();
  assert.deepEqual([waitOf(w.state).sinceMs, waitOf(w.state).backMs], [T0, back], "still the same wait");
  assert.deepEqual(await w.pass(), { home: false, tagged: true }, "left to a run first");
  w.state.clock.t = back + RUN_BACK_MS;
  assert.deepEqual(await w.pass(), { home: true, tagged: true });
  await without(MIN);
  await without(RUN_WAIT_FORGET_MS);
  assert.equal(w.state.repo.rows[`/saleRunWait/${CORP}`], undefined);
  w.settings.remoteBids[COMPRESSED] = 100;
  assert.deepEqual(await w.pass(), { home: false, tagged: true });
});

test("a row saved per stack by an earlier version is dropped", async () => {
  const w = await nobodyComes();
  w.state.repo.rows[`/saleRunWait/${CORP}`] = { 90000101: { homeUntilMs: T0 + HOUR }, 90000102: { sinceMs: T0 - 9 * HOUR, offMs: T0 - 25 * HOUR } };
  await w.pass();
  assert.deepEqual(Object.keys(w.state.repo.rows[`/saleRunWait/${CORP}`]), [`${COMPRESSED}:${HQ}`]);
});

test("a partial home sale that leaves too little for a run sends the rest home: no run goes for a load under the minimum gain", async () => {
  const w = await nobodyComes({ homeTakes: { [COMPRESSED]: 600 }, minGain: 10_000 }); // 16 a unit: 1,000 units make 16,000
  await w.pass();
  w.state.clock.t = T0 + RUN_WAIT_MS;
  await w.pass();
  assert.equal(w.mod.runs.orders(CORP).length, 1);
  await w.visit();
  assert.deepEqual(w.mod.runs.orders(CORP), [], "400 units make 6,400");
  w.state.members.get(TRADER).docked = true;
  assert.ok((await w.mod.runs.start(CORP, { orderID: `salerun:${SALE}`, payload: { stationID: SALE } }, { memberID: TRADER }, { cargoM3: 5_000 })).errorMsg);
  assert.deepEqual(await w.pass(), { home: true, tagged: false });
  assert.equal(w.mod.runs.inFlight(CORP, SALE).size, 0);
});

test("a run never takes from a stack the trader is selling from", async () => {
  const w = await nobodyComes();
  await w.pass();
  w.state.clock.t = T0 + RUN_WAIT_MS;
  await w.pass();
  w.state.members.get(TRADER).docked = true;
  const order = { orderID: `salerun:${SALE}`, payload: { stationID: SALE } };
  let during = null;
  w.settings.onHomeSell = async () => {
    during = await w.mod.runs.start(CORP, order, { memberID: TRADER }, { cargoM3: 5_000 });
    assert.deepEqual(w.mod.sales.runLines(CORP), []);
  };
  await w.visit();
  assert.equal(during.success, false);
  assert.equal(w.state.calls.take, 0);
  assert.equal(w.mod.sales.recentSales(CORP)[0].lines[0].quantity, 1_000, "the trader's sale, counted once");
});

test("the trader never sells from a stack a run is taking from, whether it asked before or after the run began", async () => {
  // The run starts while the trader waits for its quote.
  const w = await nobodyComes({ homeTakes: { [COMPRESSED]: 1_000 } });
  await wantProducts(w.mod, w.state, "job:1", COMPRESSED, 1_000);
  await w.pass();
  w.state.clock.t = T0 + RUN_WAIT_MS;
  await w.pass();
  w.state.members.get(TRADER).docked = true;
  const order = { orderID: `salerun:${SALE}`, payload: { stationID: SALE } };
  let started = null;
  w.settings.onHomeQuote = async (request) => {
    if (!request.traderID || started) return;
    started = await w.mod.runs.start(CORP, order, { memberID: TRADER }, { cargoM3: 4 }); // 400 units
  };
  await w.visit();
  assert.equal(started.success, true);
  w.settings.onHomeQuote = null;
  assert.equal(w.state.calls.homeSell || 0, 0, "the line it quoted is 600 now: left for the next visit");
  assert.equal(outboxLine(w.mod).quantity, 600);
  await w.visit();
  assert.equal(w.state.calls.homeSell, 1, "which sells the 600, and no more");
  assert.deepEqual(w.mod.sales.recentSales(CORP)[0].lines[0].quantity, 600);
  const [run] = w.mod.runRecords();
  assert.deepEqual([run.lines[0].quantity, run.lines[0].handed], [400, true]);

  // A run half way through its take (a restart there): its stack is left alone.
  const cut = await nobodyComes();
  await cut.pass();
  cut.state.clock.t = T0 + RUN_WAIT_MS;
  await cut.pass();
  cut.state.repo.rows[`/saleRuns/${CORP}/x`] = { corporationID: CORP, runID: "x", memberID: TRADER, stationID: SALE, stage: "taking", lines: [{ saleKey: "k", sourceItemID: 90000101, typeID: COMPRESSED, quantity: 400, fromStationID: HQ, stage: "taking", before: 1_000 }] };
  await cut.visit();
  assert.equal(cut.state.calls.homeSell || 0, 0);
  // Runs that cannot be read: nothing a run may be after is sold.
  const { read } = cut.state.repo;
  cut.state.repo.read = (table, path) => { if (path === `/saleRuns/${CORP}`) throw new Error("store down"); return read(table, path); };
  await cut.visit();
  assert.equal(cut.state.calls.homeSell || 0, 0);
  cut.state.repo.read = read;
  delete cut.state.repo.rows[`/saleRuns/${CORP}/x`];
  await cut.visit();
  assert.equal(cut.state.calls.homeSell, 1);
});

// A corp 20,000 ISK under its floor, its ore at the HQ: 73.60 net at home, a run would net 89.60.
function floorOre(options = {}) {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000, categoryID: 25 }, ...(options.alone ? [] : [{ itemID: 90000102, typeID: RAW, quantity: 5_000, categoryID: 25 }])], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  state.members.get(TRADER).docked = false;
  const settings = { homeNets: { [COMPRESSED]: 73.6, [RAW]: 10 }, remoteBids: { [COMPRESSED]: 100 }, homeTakes: {}, homeSells: true, ...options };
  const mod = modOver(state, settings);
  mod.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  mod.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1_020_000 });
  const pass = async () => {
    const orders = await mod.sales.tradeOrders(CORP);
    return { home: orders.length, tagged: mod.sales.runLines(CORP).map((line) => line.typeID) };
  };
  const planned = () => Object.fromEntries(mod.salesOnHand().flatMap((sale) => sale.lines).map((line) => [line.typeID, line.quantity]));
  return { state, settings, mod, pass, planned };
}

test("a floor sale never hangs on a run that cannot start: nobody to fly it sells at home at once, one who never comes after half an hour", async () => {
  const none = floorOre();
  none.state.members.get(TRADER).cargo = 0;
  assert.deepEqual(await none.pass(), { home: 1, tagged: [] });
  const w = floorOre();
  assert.deepEqual(await w.pass(), { home: 0, tagged: [COMPRESSED] });
  assert.deepEqual(w.planned(), { [COMPRESSED]: 224 }, "20,000 at 89.60");
  w.state.clock.t = T0 + RUN_WAIT_URGENT_MS;
  assert.deepEqual(await w.pass(), { home: 1, tagged: [COMPRESSED] }, "home too");
  assert.deepEqual(w.planned(), { [COMPRESSED]: 272 }, "the home bid covers it all: 272 at 73.60, and nothing else is needed");
});

test("a floor-sale line whose run is late covers the gap only with what home takes of it: other goods are planned for the rest, and it stays for a run", async () => {
  const w = floorOre({ homeTakes: { [COMPRESSED]: 100 } });
  await w.pass();
  w.state.clock.t = T0 + RUN_WAIT_URGENT_MS;
  assert.deepEqual(await w.pass(), { home: 1, tagged: [COMPRESSED] });
  assert.deepEqual(w.planned(), { [COMPRESSED]: 224, [RAW]: 1_264 }, "100 at home make 7,360; raw ore the other 12,640");
  // Nobody buys it at home at all: raw ore covers the whole gap.
  const none = floorOre({ homeNets: { [RAW]: 10 } });
  await none.pass();
  for (const after of [0, MIN, 5 * HOUR]) {
    none.state.clock.t = T0 + RUN_WAIT_URGENT_MS + after;
    assert.deepEqual(await none.pass(), { home: 1, tagged: [COMPRESSED] });
    assert.deepEqual(none.planned(), { [COMPRESSED]: 224, [RAW]: 2_000 });
  }
  // Its pilot comes: the run flies, its value counts, and no more raw ore is planned.
  none.state.members.get(TRADER).docked = true;
  await none.mod.runs.start(CORP, { orderID: `salerun:${SALE}`, payload: { stationID: SALE } }, { memberID: TRADER }, { cargoM3: 5_000 });
  await none.pass();
  assert.deepEqual(none.planned(), {}, "20,070 on the way cover the gap");
});

test("several late lines together are planned for no more than the gap", async () => {
  const state = eveWorld({ items: Array.from({ length: 4 }, (_, n) => ({ itemID: 90000101 + n, typeID: COMPRESSED, quantity: 150, categoryID: 25 })), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  state.members.get(TRADER).docked = false;
  const mod = modOver(state, { remoteBids: { [COMPRESSED]: 100 } });
  mod.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  mod.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1_020_000 });
  await mod.sales.tradeOrders(CORP);
  state.clock.t = T0 + HOUR;
  await mod.sales.tradeOrders(CORP);
  assert.equal(mod.salesOnHand().flatMap((sale) => sale.lines).reduce((sum, line) => sum + line.quantity, 0), 224, "20,000 at 89.60, not 600");
});

test("a floor-sale line nobody buys at home and nothing else covers goes on a run as soon as its pilot is back", async () => {
  const w = floorOre({ homeNets: {}, alone: true });
  let started = null;
  for (let minute = 0; minute <= 60 && started === null; minute += 1) {
    w.state.clock.t = T0 + minute * MIN;
    if (minute === 40) w.state.members.get(TRADER).docked = true;
    await w.mod.pass();
    if (w.mod.runRecords().length) started = minute;
  }
  assert.equal(started, 40);
});

// ---- what a run carries ----

const runLine = (itemID, quantity, unitVolume, gain, extra = {}) => ({ itemID, typeID: itemID, quantity, ...extra, run: { stationID: SALE, net: gain + 1, homeNet: 1, bid: 1, unitVolume } });
const loaded = (load) => load.map((line) => [line.itemID, line.quantity]);

test("a hold is filled by gain a m3, not by value: a valuable line that gains little never crowds out the one that pays the trip", () => {
  const state = eveWorld({ members: {} });
  const { runs } = modOver(state, { minGain: 5_000_000 });
  // 60 units of 100 m3 that gain 20,000 each beside 400 of 1 m3 that gain 100,000.
  const load = runs.loadFor([runLine(1, 60, 100, 20_000, { value: 20_000_000 }), runLine(2, 400, 1, 100_000)], 5_000);
  assert.deepEqual(loaded(load), [[2, 400], [1, 46]]);
  // One 4,000 m3 unit of 1,050 a m3 fills the hold; five of 1,000 m3 and 1,040 a m3 gain more together.
  const tight = runs.loadFor([runLine(1, 1, 4_000, 4_200_000), runLine(2, 5, 1_000, 1_040_000)], 5_000);
  assert.deepEqual(loaded(tight), [[1, 1], [2, 1]], "5.24M in all: it makes the gain");
  const alone = runs.loadFor([runLine(1, 1, 4_500, 4_800_000), runLine(2, 5, 1_000, 1_040_000)], 5_000);
  assert.deepEqual(loaded(alone), [[2, 5]], "the dense unit alone brings 4.8M, the other line 5.2M");
});

test("a floor sale's lines go into the hold first as long as the run still pays, and never cost it the gain", () => {
  const state = eveWorld({ members: {} });
  const { runs } = modOver(state, { minGain: 5_000_000 });
  const lines = [runLine(1, 400, 10, 15_000, { urgent: true }), runLine(2, 5_000, 1, 2_000)];
  assert.deepEqual(loaded(runs.loadFor(lines, 5_000)), [[1, 400], [2, 1_000]], "6M for the floor, then the denser goods");
  const poor = [runLine(1, 400, 10, 1_000, { urgent: true }), runLine(2, 5_000, 1, 2_000)];
  assert.deepEqual(loaded(runs.loadFor(poor, 5_000)), [[2, 5_000]], "0.4M for the floor would leave 2.4M in all: no run");
});

test("the route's tag and the pilot's check agree for a pilot at the same tax, ties and cent rounding included", () => {
  const { createPressureBook } = require("../src/_secondary/playerCorporations/market/pressureBook");
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let tags = 0;
  for (let round = 0; round < 4_000; round += 1) {
    const tax = [0, 0.036, 0.0448, 0.08][round % 4];
    const bid = round % 5 ? Math.round(random() * 10 ** (1 + (round % 7)) * 100) / 100 + 0.02 : 100 + random();
    const book = round % 3 ? createPressureBook({ now: () => T0 }) : null;
    if (book && round % 2) book.record({ typeID: RAW, stationID: SALE, regionID: REGION_B, quantity: (random() * 1.5e8) / bid, anchor: bid });
    const volume = random() * 2;
    const haul = (2 * 12 * 50_000 * volume) / 5_000;
    // Often exactly what the bid nets, or the home net it ties with.
    const net = bid * (1 - tax) - haul;
    const unitCost = [0, net, net * random(), Math.round(net * 100) / 100][round % 4];
    const holdBelow = [0, bid, bid * random(), Math.ceil(bid * 100) / 100][(round >> 2) % 4];
    const homeNet = [0, bid * (1 - tax) * random(), bid * (1 - tax), net][(round >> 4) % 4];
    const route = createSaleRoute({
      board: { best: () => [{ regionID: REGION_B, price: bid, stationID: SALE + (round % 2), quantity: round % 2 ? 50 : 0 }] },
      regionOf: regionOfStation, systemOf: systemOfStation, systemsWithin,
      stationsInSystem: (systemID) => [{ stationID: stationIn(systemID) }],
      volumeOf: () => volume, taxRate: () => tax, cargoM3: () => 5_000, pressure: book, now: () => T0,
    });
    const choice = route.choose(CORP, { typeID: RAW, fromStationID: HQ, homeNet, holdBelow, unitCost });
    if (choice.home) continue;
    tags += 1;
    const state = eveWorld({ members: { [TRADER]: { sub: "trader", cargo: 1e12 } } });
    const { runs } = modOver(state, { taxes: { [TRADER]: tax } });
    const run = JSON.parse(JSON.stringify({
      stationID: choice.stationID, regionID: choice.regionID, bid: choice.bid, gross: choice.gross, haul: choice.haulCost, taxRate: choice.taxRate,
      net: choice.net, homeNet, holdGross: holdBelow, costNet: unitCost, unitVolume: volume, bidQuantity: choice.bidQuantity,
      ...(choice.anchor > 0 ? { anchor: choice.anchor, pressure: choice.pressure } : {}),
    }));
    assert.ok(runs.flyable(CORP, [{ itemID: 1, typeID: RAW, quantity: 10, run }]).has(0), JSON.stringify({ round, choice, unitCost, holdBelow, homeNet }));
    assert.ok(choice.gross <= choice.bid);
  }
  assert.ok(tags > 300, `${tags} tagged`);
});

test("a pilot whose tax cannot be read is taken to pay 8%, and the corp is paid the whole sale all the same", async () => {
  for (const unreadable of [undefined, null, NaN, "throws"]) {
    const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
    const taxes = unreadable === "throws" ? { get [TRADER]() { throw new Error("no context"); } } : new Proxy({}, { get: () => unreadable, has: () => true });
    // Tagged at 4.48%: 93.12 a unit, at 8% 89.60. It cost 91.
    const mod = modOver(state, { mainTax: ACCOUNTING, taxes, unreadable: true });
    await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 91);
    await mod.sales.tradeOrders(CORP);
    assert.deepEqual(mod.sales.runLines(CORP), [], "not sent as if it paid nothing");
  }
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state, { taxes: new Proxy({}, { get: () => null }), unreadable: true });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 80);
  await mod.pass();
  mod.land(TRADER);
  await mod.pass();
  assert.equal(mod.runRecords()[0].lines[0].price, 90, "priced at 8%: 80 / 0.92 is under 90% of the bid");
  assert.equal(state.corp.balance, 1_000_000 + 1_000 * 100 * 0.92, "what the sale brought");
});

// ---- a run's goods and their unit cost ----

const costRow = (state) => (state.repo.rows[`/saleCost/${CORP}`] || {})[COMPRESSED];

test("what a run sells comes off the type's unit cost once, what comes back stays, and a restart takes nothing twice", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 50);
  assert.equal(costRow(state).units, 1_000);
  await mod.pass();
  assert.equal(mod.runs.carriedUnits(CORP, COMPRESSED), 1_000);
  mod.land(TRADER);
  await mod.pass();
  assert.deepEqual([costRow(state).units, costRow(state).unitCost], [400, 50], "600 sold");
  assert.equal(mod.runs.carriedUnits(CORP, COMPRESSED), 400);
  // The flag's save is lost (a restart from the record before it): the key still counts once.
  const [path] = Object.keys(state.repo.rows).filter((key) => key.startsWith(`/saleRuns/${CORP}/`));
  delete state.repo.rows[path].lines[0].soldCosted;
  const again = modOver(state);
  again.land(TRADER);
  for (let pass = 0; pass < 3; pass += 1) await again.pass();
  assert.equal(costRow(state).units, 400);
  assert.deepEqual(again.runRecords(), []);
});

test("goods lost on a run come off the unit cost; a floor sale's goods never touch it", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 50);
  state.repo.rows[`/saleCost/${CORP}`][COMPRESSED].units = 1_500;
  await mod.pass();
  state.items.delete(90000101); // the ship is lost
  mod.land(TRADER);
  for (let pass = 0; pass < 3; pass += 1) { await mod.pass(); mod.land(TRADER); }
  assert.equal(costRow(state).units, 500);

  const floor = floorOre();
  floor.state.members.get(TRADER).docked = true;
  floor.state.repo.rows[`/saleCost/${CORP}`] = { [COMPRESSED]: { unitCost: 50, units: 700, atMs: T0 } };
  await floor.mod.pass();
  assert.equal(floor.mod.runRecords().length, 1);
  floor.mod.land(TRADER);
  for (let pass = 0; pass < 3; pass += 1) await floor.mod.pass();
  assert.equal(costRow(floor.state).units, 700);
});

test("a unit cost the store refuses to write is owed: the run's record stays until it lands, once", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 50);
  await mod.pass();
  state.refuseWrite = (path) => path === `/saleCost/${CORP}`;
  mod.land(TRADER);
  await mod.pass();
  mod.land(TRADER);
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.equal(mod.runRecords().length, 1, "sold, paid and home, but still owed");
  assert.equal(costRow(state).units, 1_000);
  assert.equal(state.corp.credits.length, 1, "paid once meanwhile");
  state.refuseWrite = null;
  await mod.pass();
  assert.deepEqual([mod.runRecords().length, costRow(state).units], [0, 0]);
  await mod.pass();
  assert.equal(costRow(state).units, 0);
});

test("a good held by the hold line alone is carried as the route cut it, whatever the pilot's tax", async () => {
  for (const rate of [ACCOUNTING, TAX]) {
    const state = eveWorld({ items: oneStack(10), members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidPrice: 1e8 });
    const mod = modOver(state, { mainTax: ACCOUNTING, taxes: { [TRADER]: rate }, remoteBids: { [COMPRESSED]: 1e8 }, holdLine: 8e7, pressure: { observe: (where, bid) => bid, pressureAt: () => 0 } });
    await wantProducts(mod, state, "job:1", COMPRESSED, 10);
    await mod.pass();
    assert.equal(mod.runRecords()[0].lines[0].quantity, 6, "down to the 80M hold line, not 90M");
  }
});

test("what a run sold or lost and still owes the unit cost counts as there, until it is off", async () => {
  const state = eveWorld({ items: oneStack(), members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000, 50);
  await mod.pass();
  state.refuseWrite = (path) => path === `/saleCost/${CORP}`;
  mod.land(TRADER);
  await mod.pass();
  assert.equal(mod.runs.carriedUnits(CORP, COMPRESSED), 1_000, "600 sold and owed, 400 carried");
  state.refuseWrite = null;
  await mod.pass();
  mod.land(TRADER);
  state.items.delete(90000101); // the rest is lost on the way back
  state.refuseWrite = (path) => path === `/saleCost/${CORP}`;
  await mod.pass();
  const before = mod.runs.carriedUnits(CORP, COMPRESSED);
  state.refuseWrite = null;
  for (let pass = 0; pass < 2; pass += 1) await mod.pass();
  assert.deepEqual([before > 0, mod.runs.carriedUnits(CORP, COMPRESSED), costRow(state).units], [true, 0, 0]);
});

// ---- with a clock that moves between a pass's steps ----

// Every read of the clock is a little later than the one before, as live.
function movingClock(state) {
  let base = T0;
  let reads = 0;
  Object.defineProperty(state.clock, "t", { get: () => base + (reads++) / 20, set: (value) => { base = value; reads = 0; } });
}
const deliverStack = (mod, state, itemID, typeID, quantity) => {
  state.items.set(itemID, { itemID, typeID, quantity, ownerID: CORP, locationID: OFFICE, flagID: INDUSTRY_FLAG, stationID: HQ });
  return wantProducts(mod, state, `job:${itemID}`, typeID, quantity);
};

test("the wait outlasts a run that fails as far as runs go, and the pause after it", () => {
  const { SALE_MAX_JUMPS } = require("../src/_secondary/playerCorporations/market/saleRoute");
  const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("../src/_secondary/playerCorporations/jobs/couriers");
  assert.ok(RUN_WAIT_FORGET_MS > 2 * (TRIP_BASE_MS + SALE_MAX_JUMPS * TRIP_PER_JUMP_MS) + RETRY_MS);
});

test("a batch that waited in vain sells at home; the next ones go on runs again as soon as a pilot is free", async () => {
  for (const everyHours of [1, 12]) {
    const state = eveWorld({ items: [], members: { [TRADER]: { sub: "trader", cargo: 5_000 }, [HAULER]: { sub: "hauler", cargo: 5_000 }, [BUILDER]: { cargo: 0 } } });
    movingClock(state);
    const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, homeSells: true });
    const away = [TRADER, HAULER];
    for (const id of away) state.members.get(id).docked = false;
    await deliverStack(mod, state, 90000500, COMPRESSED, 1_000);
    for (let minute = 0; minute <= 150; minute += 5) {
      state.clock.t = T0 + minute * MIN;
      await mod.pass();
    }
    assert.equal(state.calls.homeSell, 1, "nobody came: sold at home");
    for (const id of away) state.members.get(id).docked = true;
    for (let batch = 1; batch <= 4; batch += 1) {
      const start = T0 + 150 * MIN + batch * everyHours * HOUR;
      state.clock.t = start;
      await deliverStack(mod, state, 90000500 + batch, COMPRESSED, 1_000);
      for (let minute = 0; minute <= 40; minute += 5) {
        state.clock.t = start + minute * MIN;
        await mod.pass();
        for (const id of away) if (state.members.get(id).to) mod.land(id);
      }
    }
    assert.deepEqual([state.calls.take, state.calls.homeSell], [4, 1], `a batch every ${everyHours} h`);
  }
});

test("a batch that comes while every pilot is away has a wait of its own once the last one is forgotten", async () => {
  const state = eveWorld({ items: [], members: { [TRADER]: { sub: "trader", cargo: 5_000 }, [BUILDER]: { cargo: 0 } } });
  movingClock(state);
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, homeSells: true });
  state.members.get(TRADER).docked = false;
  const day = async (itemID, start) => {
    const sells = state.calls.homeSell || 0;
    let sold = null;
    state.clock.t = start;
    await deliverStack(mod, state, itemID, COMPRESSED, 1_000);
    for (let minute = 0; minute <= 300; minute += 5) {
      state.clock.t = start + minute * MIN;
      await mod.pass();
      if (sold === null && (state.calls.homeSell || 0) > sells) sold = minute;
    }
    return sold;
  };
  assert.equal(await day(90000500, T0), 120);
  assert.equal(await day(90000501, T0 + 12 * HOUR), 120);
});

test("a bid that takes a unit a pass never keeps the one pilot from a run, nor does the run keep the trade from its turn", async () => {
  for (const homeNets of [{ [RAW]: 80 }, { [RAW]: 80, [COMPRESSED]: 73.6 }]) {
    const state = eveWorld({ items: [{ itemID: 90000102, typeID: RAW, quantity: 100_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
    movingClock(state);
    const mod = modOver(state, { homeNets, homeTakes: { [RAW]: 1 }, homeSells: true, remoteBids: { [COMPRESSED]: 100 } });
    await wantProducts(mod, state, "job:r", RAW, 100_000);
    const at = (minute) => { state.clock.t = T0 + minute * MIN; };
    for (let minute = 0; minute < 60; minute += 1) { at(minute); await mod.pass(); }
    assert.ok(state.calls.homeSell >= 59, "the trickle sells every pass");
    at(60);
    await deliverStack(mod, state, 90000101, COMPRESSED, 1_000);
    let started = null;
    for (let minute = 60; minute < 65 && started === null; minute += 1) {
      at(minute);
      await mod.pass();
      if (mod.runRecords().length) started = minute;
    }
    assert.ok(started !== null && started <= 62, `run at ${started}`);
    // Runs to fly every minute: the trade between them gets its turn all the same.
    const before = state.calls.homeSell;
    for (let minute = 70; minute < 130; minute += 1) {
      at(minute);
      if (state.members.get(TRADER).to) mod.land(TRADER);
      if (minute % 5 === 0) await deliverStack(mod, state, 90000600 + minute, COMPRESSED, 1_000);
      await mod.pass();
    }
    assert.ok(state.calls.homeSell - before >= 10, `${state.calls.homeSell - before} trades in an hour`);
    assert.ok(state.calls.take >= 5, `${state.calls.take} runs`);
  }
});

test("LU: a line whose take the store refused to save fails: the run still closes, and nothing is kept from the trader", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }, { itemID: 90000102, typeID: COMPRESSED, quantity: 1_000 }],
    members: { [TRADER]: { sub: "trader", cargo: 50_000 } }, bidVolume: 5_000,
  });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 2_000);
  let refused = 0;
  state.refuseWrite = (path, value) => path.startsWith(`/saleRuns/${CORP}/`) && value && value.lines && value.lines.length === 2 && value.lines[0].stage === "taking" && refused++ === 0;
  await mod.pass();
  const [run] = mod.runRecords();
  assert.equal(refused > 0, true, "the take's save was refused");
  assert.deepEqual(run.lines.map((line) => line.stage), ["failed", "taken"]);
  state.refuseWrite = null;
  for (let pass = 0; pass < 6 && mod.runRecords().length; pass += 1) {
    if (state.members.get(TRADER).to) mod.land(TRADER);
    await mod.pass();
  }
  assert.ok(!mod.runRecords().some((entry) => entry.runID === run.runID), "the run closes");
});

// P8 (boot pin 'wallet/scheduler non-ok outcome handled'): a corp credit the wallet answers uncertain on must log the fixed
// 'fund move of N ISK unsure:' text the install pin's regex takes (whole ISK only), not just a free-form 'unknown' line.
test("P8: a corp credit the wallet answers non-ok on logs the fixed 'fund move of N ISK unsure' text (whole ISK)", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  // The credit lands, the answer says otherwise (the wallet authority's save timed out after the commit).
  state.corpAnswers = [{ success: false, uncertain: true, errorMsg: "TIMEOUT" }];
  mod.land(TRADER);
  await mod.pass();
  const PIN = /fund move of [0-9]+ ISK unsure: /;
  assert.ok(state.warnings.some((line) => PIN.test(line)), `the uncertain corp credit line matches the pin regex (${JSON.stringify(state.warnings.slice(0, 4))})`);
  assert.ok(state.warnings.some((line) => line.includes("fund move of 55200 ISK unsure: TIMEOUT")), "the amount prints whole ISK");
  // The run is tried again under the same key and the authority answers from its receipt: the corp is paid exactly once.
  mod.land(TRADER);
  for (let pass = 0; pass < 4 && mod.runRecords().length; pass += 1) await mod.pass();
  assert.equal(new Set(state.corp.commandIDs).size, 1, "every attempt used the same command ID");
  assert.equal(state.corp.credits.length, 1, "the corp was paid exactly once");
});

test("b3: a run that lands while start-up has not settled sells nothing and touches no market; it sells once start-up has settled", async () => {
  const state = eveWorld({
    items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }],
    members: { [TRADER]: { sub: "trader", cargo: 5_000 } },
    bidVolume: 600,
  });
  let settled = false;
  let topBidCalls = 0;
  const mod = modOver(state, { homeNets: { [COMPRESSED]: 73.6 }, ready: () => settled, topBid: async () => { topBidCalls += 1; return 100; } });
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  mod.land(TRADER);
  const balance = state.corp.balance;
  for (let pass = 0; pass < 3; pass += 1) await mod.pass();
  assert.equal(state.calls.sell || 0, 0, "no sale call (the market daemon is never asked) before start-up has settled");
  assert.equal(topBidCalls, 0, "no top-bid read either");
  assert.equal(state.corp.balance, balance, "nothing was paid");
  assert.equal(mod.runRecords()[0].stage, "taken", "the run's state is unchanged, waiting");
  assert.ok(memberItems(state, TRADER).length === 1 && memberItems(state, TRADER)[0].quantity === 1_000, "the goods stay with the pilot");
  assert.equal(mod.workTrips.tripOf(CORP, TRADER).stage, "working", "the trip is held, asked again next pass");
  settled = true;
  await mod.pass();
  assert.equal(state.calls.sell, 1, "the sale runs after start-up has settled");
  assert.equal(state.corp.balance, 1_000_000 + 600 * 100 * 0.92, "and pays the corp as ever");
});

// ---- 1.0.1 B4-2: corp sale money keys (M8: A3.1, A3.3, A3-N2) ----

// Runs passes until the run's record is gone (landing the pilot when it flies).
async function settleOut(mod, state, passes) {
  for (let pass = 0; pass < passes; pass += 1) {
    const row = state.members.get(TRADER);
    if (!row.docked && row.to) mod.land(TRADER);
    await mod.pass();
  }
}

test("101 M8 A3.1: a member wallet that keeps refusing the debit ends the payment once: one warning, a given-up line, the run closes, no ISK moves", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.debitRefuses = true; // the pilot spent the proceeds: every debit is refused
  await settleOut(mod, state, DEBIT_REFUSAL_LIMIT + 6);
  assert.equal(state.warnings.filter((message) => /not taken from the member/.test(message)).length, 1, "the refusal is said once, not every pass");
  assert.equal(state.warnings.filter((message) => /given up/.test(message)).length, 1, "ended with one line");
  assert.deepEqual(mod.runRecords(), [], "the run closes: no endless retry");
  assert.equal(state.corp.credits.length, 0, "the corp was credited nothing");
  assert.equal(state.corp.balance, 1_000_000, "no ISK created");
});

test("101 M8 A3-N2: a corp that refuses the payment for good costs a few journal lines, not two a pass", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.corpRefuses = 1_000; // the corp refuses every credit
  await settleOut(mod, state, 30);
  const keys = state.wallets.get(TRADER).keys.size;
  assert.ok(keys <= 2 * PAY_ATTEMPT_LIMIT, `member journal keys bounded (got ${keys})`);
  assert.equal(state.warnings.filter((message) => /given up/.test(message)).length, 1, "ended once");
  assert.deepEqual(mod.runRecords(), [], "the run closes");
  assert.equal(state.corp.balance, 1_000_000, "the corp got nothing");
  assert.equal(state.wallets.get(TRADER).balance, 5_000 + 55_200, "the member keeps its ISK: every debit was undone");
});

test("101 M8 A3.3: a restart mid-sell credits the corp the sale's real fill, not a wage that landed meanwhile", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600, crashOn: "sell" });
  let mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.bid.price = 90; // the bid fell after the run was planned at 100: the fill is below the ceiling
  // A wage that landed before the sale started (journaled, in the balance the sale is measured from).
  const before = state.wallets.get(TRADER);
  before.balance += 777;
  before.journal.push({ key: "wage:0:wage", amount: 777, atMs: state.clock.t });
  state.clock.t += 1_000;
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.frozen, true, "the process stopped right after the fill");
  // A wage lands (journaled) before the restart reads the sale back.
  const wallet = state.wallets.get(TRADER);
  wallet.balance += 10_000;
  wallet.journal.push({ key: "wage:1:wage", amount: 10_000, atMs: state.clock.t });
  state.frozen = false;
  mod = modOver(state);
  await settleOut(mod, state, 8);
  assert.equal(state.corp.balance - 1_000_000, 600 * 90 * 0.92, "the corp gets exactly the fill");
  assert.equal(wallet.balance, 5_000 + 777 + 10_000, "the wage stays the member's");
});

const BUYER = 90000777;

for (const crashOn of [null, "sell"]) {
  test(`SALEFIX F3: a whole stack a player's order takes stays the buyer's, ${crashOn ? "read back after a restart" : "in the sale call"}: all of it sold`, async () => {
    const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, crashOn });
    state.buyer = BUYER;
    let mod = modOver(state);
    await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
    await mod.pass();
    mod.land(TRADER);
    await mod.pass();
    if (crashOn) {
      assert.equal(state.frozen, true, "the process stopped right after the fill");
      state.frozen = false;
      mod = modOver(state);
    }
    await settleOut(mod, state, 8);
    assert.equal(state.corp.balance - 1_000_000, 92_000);
    assert.equal(state.wallets.get(TRADER).balance, 5_000, "the sale's ISK is not left with the pilot");
    assert.equal(mod.sales.recentSales(CORP)[0].lines[0].quantity, 1_000);
    assert.equal(state.items.get(90000101).ownerID, BUYER);
    assert.deepEqual(mod.runRecords(), []);
  });
}

test("NB6 a run that left for a player's bid before the update: not sold there, the goods come home whole, and no run is sent again", async (t) => {
  const quantity = 1_000;
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } } });
  // The board still showed the player's bid when the run was planned; since the update no read has it.
  const remoteBids = { [COMPRESSED]: 100 };
  const mod = modOver(state, { remoteBids, topBid: async () => null });
  await wantProducts(mod, state, "job:1", COMPRESSED, quantity);
  await mod.pass();
  assert.equal(mod.runRecords().length, 1, "on its way");
  delete remoteBids[COMPRESSED];
  // The sale itself is the real market's, with that player's bid alone in the book.
  const market = npcBidMarket(t, { quantity, bids: [{ id: "7710006", source: "player", price: 100, volume: 5_000 }] });
  let askedPrice = null;
  state.marketSale = async ({ memberID, itemID, price }) => {
    askedPrice = price;
    const answer = await market.corpPilotSale({ price });
    if (market.units(market.buyer) === quantity) {
      state.items.get(itemID).ownerID = BUYER;
      creditFill(state, memberID, quantity * price * (1 - TAX), itemID);
    }
    return answer;
  };
  await settleOut(mod, state, 4);
  for (let wait = 0; wait < 3; wait += 1) {
    state.clock.t += RETRY_MS + 1;
    await settleOut(mod, state, 2);
  }
  assert.deepEqual(market.fills, [], `the player's order got nothing, not ${JSON.stringify(market.fills)}`);
  assert.equal(market.units(market.seller), quantity);
  const home = state.items.get(90000101);
  assert.deepEqual([home.ownerID, home.locationID, home.flagID, home.quantity], [CORP, OFFICE, INDUSTRY_FLAG, quantity]);
  assert.deepEqual([state.corp.balance, state.wallets.get(TRADER).balance], [1_000_000, 5_000], "no ISK moved");
  assert.deepEqual(mod.runRecords(), [], "the run is over");
  assert.equal(state.calls.sell, 1, "asked once, never sent again");
  // Control: at the price the run asked, the same sale does sell to an NPC bid.
  market.addBid({ id: "7710016", source: "seed", price: 100, volume: 5_000 });
  assert.deepEqual(await market.corpPilotSale({ price: askedPrice }), { success: true, data: { answered: true } });
  assert.deepEqual(market.fills, [["7710016", quantity]]);
});

test("101 M8 A3.1 visible: a given-up payment is one unpaid entry in Surplus sales, no ISK moved", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  const mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.debitRefuses = true;
  await settleOut(mod, state, DEBIT_REFUSAL_LIMIT + 6);
  const log = mod.sales.recentSales(CORP);
  assert.equal(log.length, 1, "exactly one visible entry for the given-up run");
  assert.equal(log[0].unpaid, true, "marked unpaid");
  assert.match(log[0].note, /unpaid - payment refused/);
  assert.equal(log[0].value, 0, "no ISK in it");
  assert.equal(state.corp.balance, 1_000_000, "no ISK moved to the corp");
});

test("101 B4-2 R1-2: a restart after the give-up save but before the 'paid' save never pays the corp; the entry stays unpaid", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600 });
  let mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.debitRefuses = true;
  // The crash seam: the 'paid' save never lands (the process died after endPayment's save).
  state.refuseWrite = (path, value) => {
    if (!path.startsWith(`/saleRuns/${CORP}/`) || !value || value.stage !== "paid") return false;
    state.frozen = true; // from here nothing more is kept, as at a crash
    return false;
  };
  await settleOut(mod, state, DEBIT_REFUSAL_LIMIT + 6);
  assert.ok(state.warnings.some((text) => /given up/.test(text)), "the payment was given up");
  // The process starts again; the member could now pay.
  assert.equal(state.frozen, true, "the process stopped before the 'paid' save");
  state.frozen = false;
  state.refuseWrite = null;
  state.debitRefuses = false;
  mod = modOver(state);
  await settleOut(mod, state, 8);
  assert.equal(state.corp.balance, 1_000_000, "the corp was not paid after the restart");
  assert.equal(state.corp.credits.length, 0, "no credit at all");
  const log = mod.sales.recentSales(CORP);
  assert.equal(log.length, 1, "one entry");
  assert.equal(log[0].unpaid, true, "still unpaid");
});

test("101 M8 F3: a wage that repaid a debt only raised the balance by amount - repaid; the corp still gets the whole fill after a restart", async () => {
  const state = eveWorld({ items: [{ itemID: 90000101, typeID: COMPRESSED, quantity: 1_000 }], members: { [TRADER]: { sub: "trader", cargo: 5_000 } }, bidVolume: 600, crashOn: "sell" });
  let mod = modOver(state);
  await wantProducts(mod, state, "job:1", COMPRESSED, 1_000);
  await mod.pass();
  state.bid.price = 90;
  mod.land(TRADER);
  await mod.pass();
  assert.equal(state.frozen, true, "the process stopped right after the fill");
  const wallet = state.wallets.get(TRADER);
  wallet.balance += 6_000; // a 10 000 wage, 4 000 of it repaid to the member's debt
  wallet.journal.push({ key: "wage:1:wage", amount: 10_000, repaid: 4_000, atMs: state.clock.t });
  state.frozen = false;
  mod = modOver(state);
  await settleOut(mod, state, 8);
  assert.equal(state.corp.balance - 1_000_000, 600 * 90 * 0.92, "the corp gets exactly the fill");
});
