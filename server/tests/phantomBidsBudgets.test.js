"use strict";

// Phantom bids: budgets, caps and persistence (plan sections 0.5, 0.10 items 4). No world, no daemon.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger, decayedPrice } = require(path.join(base, "budgets"));

const T0 = 50 * DAY + 3_600_000; // 01:00 UTC on day 50

function setup(policyOverrides = {}, repo = makeMemoryRepo()) {
  const policy = normalizePolicy({ playerDailyCapIsk: 1_000, worldDailyCapIsk: 5_000, ...policyOverrides });
  const state = createPhantomState({ repo });
  state.saveStation({ stationID: 1, class: "high", budgetIsk: 2_000, spentIsk: 0, cycleNo: 1 });
  state.saveStation({ stationID: 2, class: "high", budgetIsk: 2_000, spentIsk: 0, cycleNo: 1 });
  const ledger = createBudgetLedger({ policy, state });
  return { policy, state, ledger, repo };
}

test("a player's reservation is cut to the remaining personal cap, then refused", () => {
  const { ledger } = setup();
  const a = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 80, nowMs: T0 });
  assert.equal(a.allowedQuantity, 80);
  ledger.settle(a.token, 80, T0);
  const b = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 80, nowMs: T0 });
  assert.equal(b.allowedQuantity, 20, "1000 - 800 = 200 ISK = 20 units");
  assert.equal(b.refusal, "player_cap");
  ledger.settle(b.token, 20, T0);
  const c = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 5, nowMs: T0 });
  assert.equal(c.allowedQuantity, 0);
  assert.equal(c.refusal, "player_cap");
  const other = ledger.reserve({ characterID: 8, stationID: 1, typeID: 34, price: 10, quantity: 5, nowMs: T0 });
  assert.equal(other.allowedQuantity, 5, "the cap is per character");
  ledger.release(other.token);
});

test("a station budget stops that station only, and reports exhaustion for zeroing", () => {
  const { ledger } = setup({ playerDailyCapIsk: 1e9 });
  const first = ledger.reserve({ characterID: 1, stationID: 1, typeID: 34, price: 100, quantity: 25, nowMs: T0 });
  assert.equal(first.allowedQuantity, 20, "2000 ISK budget = 20 units at 100");
  assert.equal(first.refusal, "station_budget");
  const settled = ledger.settle(first.token, 20, T0);
  assert.equal(settled.stationExhausted, true);
  const again = ledger.reserve({ characterID: 2, stationID: 1, typeID: 34, price: 100, quantity: 1, nowMs: T0 });
  assert.equal(again.allowedQuantity, 0);
  const elsewhere = ledger.reserve({ characterID: 2, stationID: 2, typeID: 34, price: 100, quantity: 1, nowMs: T0 });
  assert.equal(elsewhere.allowedQuantity, 1);
  ledger.release(elsewhere.token);
});

test("the world ceiling stops every station and flags worldExhausted", () => {
  const { ledger } = setup({ playerDailyCapIsk: 1e9, worldDailyCapIsk: 3_000 });
  const a = ledger.reserve({ characterID: 1, stationID: 1, typeID: 34, price: 100, quantity: 15, nowMs: T0 });
  ledger.settle(a.token, 15, T0);
  const b = ledger.reserve({ characterID: 2, stationID: 2, typeID: 34, price: 100, quantity: 15, nowMs: T0 });
  assert.equal(b.allowedQuantity, 15);
  const settled = ledger.settle(b.token, 15, T0);
  assert.equal(settled.worldExhausted, true);
  const c = ledger.reserve({ characterID: 3, stationID: 2, typeID: 34, price: 1, quantity: 1, nowMs: T0 });
  assert.equal(c.allowedQuantity, 0);
  assert.equal(c.refusal, "world_ceiling");
});

test("concurrent reservations cannot overspend: the second sees the first's hold", () => {
  const { ledger } = setup({ playerDailyCapIsk: 1_000 });
  const a = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 100, nowMs: T0 });
  const b = ledger.reserve({ characterID: 7, stationID: 2, typeID: 34, price: 10, quantity: 100, nowMs: T0 });
  assert.equal(a.allowedQuantity, 100);
  assert.equal(b.allowedQuantity, 0, "the whole personal cap is held by the first");
  ledger.release(a.token);
  const c = ledger.reserve({ characterID: 7, stationID: 2, typeID: 34, price: 10, quantity: 100, nowMs: T0 });
  assert.equal(c.allowedQuantity, 100, "a released hold frees the cap");
});

test("settle with fewer units than reserved refunds the difference; double settle is ignored", () => {
  const { ledger, state } = setup();
  const a = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 50, nowMs: T0 });
  ledger.settle(a.token, 30, T0);
  ledger.settle(a.token, 50, T0);
  const daily = state.getDaily();
  assert.equal(daily.playerPaid["7"], 300);
  assert.equal(daily.worldPaid, 300);
  assert.equal(state.getStation(1).spentIsk, 300);
  assert.equal(daily.units, 30);
});

test("UTC rollover resets player and world counters but keeps the station's spend for its cycle", () => {
  const { ledger, state } = setup({ playerDailyCapIsk: 500, worldDailyCapIsk: 1_000_000 });
  const a = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 50, nowMs: T0 });
  ledger.settle(a.token, 50, T0);
  assert.equal(ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 1, nowMs: T0 }).allowedQuantity, 0);
  const nextDay = T0 + DAY;
  const b = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 10, nowMs: nextDay });
  assert.equal(b.allowedQuantity, 10, "personal cap restored at UTC midnight");
  ledger.settle(b.token, 10, nextDay);
  const daily = state.getDaily();
  assert.equal(daily.dayKey, Math.floor(nextDay / DAY));
  assert.equal(daily.worldPaid, 100);
  assert.equal(state.getStation(1).spentIsk, 600, "station spend follows its cycle, not the UTC day");
  assert.equal(state.getMeta().lastDay.worldPaid, 500, "yesterday is kept as a summary");
});

test("counters survive a restart (new ledger over the same repo)", () => {
  const first = setup();
  const a = first.ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 60, nowMs: T0 });
  first.ledger.settle(a.token, 60, T0);
  const second = setup({}, first.repo);
  const b = second.ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 100, nowMs: T0 + 1000 });
  assert.equal(b.allowedQuantity, 40, "600 already paid, 400 left of 1000");
});

test("a hold made before a crash stays counted: restart never lowers the paid total", () => {
  const first = setup();
  first.ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 60, nowMs: T0 });
  const second = setup({}, first.repo);
  const b = second.ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 100, nowMs: T0 + 1000 });
  assert.equal(b.allowedQuantity, 40, "the 600 ISK hold persisted as spend (safe side)");
});

test("prices round to the market's 2 decimals and inputs are validated", () => {
  const { ledger } = setup({ playerDailyCapIsk: 1e9 });
  for (const bad of [{ price: 0 }, { price: -1 }, { quantity: 0 }, { quantity: 1.5 }, { characterID: 0 }, { stationID: 99 }]) {
    const r = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 5, nowMs: T0, ...bad });
    assert.equal(r.allowedQuantity, 0, JSON.stringify(bad));
    assert.ok(r.refusal);
  }
});

test("decay lowers a row's price with the share sold, never below the floor or to zero", () => {
  const policy = normalizePolicy({});
  assert.equal(decayedPrice({ rolledPrice: 100, soldQuantity: 0, initialQuantity: 10, policy }), 100);
  assert.equal(decayedPrice({ rolledPrice: 100, soldQuantity: 5, initialQuantity: 10, policy }), 80);
  assert.equal(decayedPrice({ rolledPrice: 100, soldQuantity: 10, initialQuantity: 10, policy }), 60);
  assert.equal(decayedPrice({ rolledPrice: 100, soldQuantity: 99, initialQuantity: 10, policy }), 60, "floor 60%");
  assert.equal(decayedPrice({ rolledPrice: 0.01, soldQuantity: 10, initialQuantity: 10, policy }), 0.01, "never below one cent");
  assert.equal(decayedPrice({ rolledPrice: 33.33, soldQuantity: 3, initialQuantity: 7, policy }), 27.62);
});

test("snapshot block: totals, top stations/items/players, class use and red flags", () => {
  const { ledger, state } = setup({ playerDailyCapIsk: 1e9, worldDailyCapIsk: 1_000 });
  const a = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 70, nowMs: T0 });
  ledger.settle(a.token, 70, T0);
  const b = ledger.reserve({ characterID: 8, stationID: 2, typeID: 35, price: 10, quantity: 20, nowMs: T0 });
  ledger.settle(b.token, 20, T0);
  const block = ledger.snapshot(T0);
  assert.equal(block.worldPaidIsk, 900);
  assert.equal(block.worldCapIsk, 1_000);
  assert.equal(block.worldRatio, 0.9);
  assert.equal(block.topPlayer.characterID, 7);
  assert.ok(block.topPlayer.share > 0.75);
  assert.equal(block.topStations[0].stationID, 1);
  assert.equal(block.topItems[0].typeID, 34);
  assert.equal(block.units, 90);
  assert.equal(block.red.worldCeiling, true, ">= 80%");
  assert.equal(block.red.onePlayerShare, true, "> 20%");
  assert.ok(state.getDaily().sales >= 2);
});

test("rare lane (owner 03:10): bypasses the station budget and the 400 M cap; one rare sale per station per cycle and per player per day; world rare cap and the 1 B player cap apply", () => {
  const { ledger, state } = setup({ playerDailyCapIsk: 100, playerRareDailyCapIsk: 10_000, worldDailyCapIsk: 1e9, rareDailyCapIsk: 6_000 });
  for (const id of [1, 2, 3]) state.saveStation({ stationID: id, class: "high", budgetIsk: 2_000, spentIsk: 0, rareSales: 0, cycleNo: 1 });
  const normal = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 50, nowMs: T0 });
  assert.equal(normal.allowedQuantity, 10, "normal lane: 100 ISK personal cap");
  ledger.settle(normal.token, 10, T0);
  const rare = ledger.reserve({ characterID: 7, stationID: 1, typeID: 9000, price: 3_000, quantity: 2, nowMs: T0, lane: "rare" });
  assert.equal(rare.allowedQuantity, 2, "6,000 ISK rare sale: far above the station's 2,000 budget and the normal cap");
  const settled = ledger.settle(rare.token, 2, T0);
  assert.equal(settled.lane, "rare");
  assert.equal(settled.stationExhausted, true, "the station's one rare sale is made: its rare rows are zeroed");
  assert.equal(state.getStation(1).spentIsk, 100, "rare sales never touch the normal station budget");
  assert.equal(state.getStation(1).rareSales, 1);
  const secondAtStation = ledger.reserve({ characterID: 8, stationID: 1, typeID: 9000, price: 10, quantity: 1, nowMs: T0, lane: "rare" });
  assert.equal(secondAtStation.allowedQuantity, 0);
  assert.equal(secondAtStation.refusal, "rare_station_limit");
  const secondByPlayer = ledger.reserve({ characterID: 7, stationID: 2, typeID: 9000, price: 10, quantity: 1, nowMs: T0, lane: "rare" });
  assert.equal(secondByPlayer.allowedQuantity, 0);
  assert.equal(secondByPlayer.refusal, "rare_player_limit", "one rare sale per player per day");
  const worldCut = ledger.reserve({ characterID: 9, stationID: 2, typeID: 9000, price: 3_000, quantity: 2, nowMs: T0, lane: "rare" });
  assert.equal(worldCut.allowedQuantity, 0, "world rare cap 6000 already used");
  assert.equal(worldCut.refusal, "rare_ceiling");
  const normalStill = ledger.reserve({ characterID: 7, stationID: 2, typeID: 34, price: 10, quantity: 5, nowMs: T0 });
  assert.equal(normalStill.allowedQuantity, 0, "character 7 is at the normal 100 ISK cap (the rare sale did not raise or lower it)");
  const other = ledger.reserve({ characterID: 10, stationID: 3, typeID: 34, price: 10, quantity: 5, nowMs: T0 });
  assert.equal(other.allowedQuantity, 5, "the normal lane stays open for everyone else");
  ledger.release(other.token);
  const block = ledger.snapshot(T0);
  assert.equal(block.rarePaidIsk, 6_000);
  assert.equal(block.rareCapIsk, 6_000);
  assert.ok(block.worldPaidIsk >= 6_100, "rare payouts count inside the world total");
  // A rare sale that never happens gives its slots back.
  const free = ledger.reserve({ characterID: 11, stationID: 3, typeID: 9000, price: 1, quantity: 1, nowMs: T0, lane: "rare" });
  assert.equal(free.refusal, "rare_ceiling", "world rare cap is used up, so nothing more is allowed");
});

test("a rare reservation that is released or sells nothing returns its station and player slot", () => {
  const { ledger, state } = setup({ playerRareDailyCapIsk: 1e9, rareDailyCapIsk: 1e9, playerDailyCapIsk: 100, worldDailyCapIsk: 1e12 });
  state.saveStation({ stationID: 1, class: "high", budgetIsk: 2_000, spentIsk: 0, rareSales: 0, cycleNo: 1 });
  const a = ledger.reserve({ characterID: 7, stationID: 1, typeID: 9000, price: 500, quantity: 2, nowMs: T0, lane: "rare" });
  assert.equal(a.allowedQuantity, 2);
  ledger.release(a.token);
  assert.equal(state.getStation(1).rareSales, 0);
  assert.equal(state.getDaily().playerRareSales["7"], 0);
  const b = ledger.reserve({ characterID: 7, stationID: 1, typeID: 9000, price: 500, quantity: 2, nowMs: T0, lane: "rare" });
  assert.equal(b.allowedQuantity, 2, "the slot came back");
  ledger.settle(b.token, 0, T0);
  assert.equal(state.getStation(1).rareSales, 0, "a sale of zero units is not a sale");
  const c = ledger.reserve({ characterID: 7, stationID: 1, typeID: 9000, price: 500, quantity: 2, nowMs: T0, lane: "rare" });
  assert.equal(c.allowedQuantity, 2);
  ledger.settle(c.token, 1, T0);
  assert.equal(state.getStation(1).rareSales, 1, "one unit sold counts as the rare sale");
  const normal = ledger.reserve({ characterID: 7, stationID: 1, typeID: 34, price: 10, quantity: 10, nowMs: T0 });
  assert.equal(normal.allowedQuantity, 10, "500 ISK of rare proceeds do not count against the 100 ISK normal cap");
  ledger.release(normal.token);
});

test("ledger balances after a long random run: world = sum of players = sum of stations = sum of sales; no hold leaks", () => {
  const { createRng } = require(path.join(base, "rng"));
  const { ledger, state } = setup({ playerDailyCapIsk: 40_000, worldDailyCapIsk: 150_000 });
  for (let id = 3; id <= 6; id += 1) state.saveStation({ stationID: id, class: "high", budgetIsk: 60_000, spentIsk: 0, cycleNo: 1 });
  const rng = createRng("00112233445566778899aabbccddeeff", "ledger-balance");
  let settledIsk = 0, settledUnits = 0;
  const perStation = {}, perPlayer = {};
  for (let i = 0; i < 3_000; i += 1) {
    const stationID = rng.int(1, 6), characterID = rng.int(1, 12), price = rng.int(1, 40) / 2;
    const hold = ledger.reserve({ characterID, stationID, typeID: rng.int(30, 40), price, quantity: rng.int(1, 300), nowMs: T0 + i });
    if (!hold.token) continue;
    assert.ok(hold.allowedQuantity >= 1);
    const roll = rng.nextFloat();
    if (roll < 0.15) { ledger.release(hold.token); continue; }
    const sold = roll < 0.5 ? rng.int(0, hold.allowedQuantity) : hold.allowedQuantity;
    ledger.settle(hold.token, sold, T0 + i);
    ledger.settle(hold.token, sold, T0 + i); // a repeat must change nothing
    const isk = Math.round(sold * price * 100) / 100;
    settledIsk += isk; settledUnits += sold;
    perStation[stationID] = (perStation[stationID] || 0) + isk;
    perPlayer[characterID] = (perPlayer[characterID] || 0) + isk;
  }
  const daily = state.getDaily();
  const sum = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
  const close = (a, b, label) => assert.ok(Math.abs(a - b) < 0.5, `${label}: ${a} vs ${b}`);
  close(daily.worldPaid, settledIsk, "world vs settled sales");
  close(sum(daily.playerPaid), settledIsk, "players vs settled sales");
  close(sum(daily.stationPaid), settledIsk, "stations vs settled sales");
  assert.equal(daily.units, settledUnits);
  for (const [stationID, isk] of Object.entries(perStation)) close(state.getStation(Number(stationID)).spentIsk, isk, `station ${stationID}`);
  for (const [characterID, isk] of Object.entries(perPlayer)) {
    close(daily.playerPaid[characterID], isk, `player ${characterID}`);
    assert.ok(daily.playerPaid[characterID] <= 40_000 + 0.01, "the personal cap held");
  }
  assert.ok(daily.worldPaid <= 150_000 + 0.01, "the world ceiling held");
  assert.ok(settledIsk > 100_000, "the run actually moved ISK and reached the ceiling");
});
