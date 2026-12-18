"use strict";
// #593 (b29) TEST ONLY: run8 listed 157 surplus asks and sold 0 - no buyer in scope (surplus is meant for players;
// none shopped). EVEJS_TEST_SURPLUS_BUY plays the player: once per process, a few units of one open surplus ask through
// the stock buy path; the daemon fill reaches settleSale like a real player's. RED on the code before: no such module.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const proof = require("../src/_secondary/factionMarkets/surplusBuyProof");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-surplusBuyProofHook");

const PLAYER = 140000005;
const ask = (tradeID, extra = {}) => ({ tradeID, kind: "sell", surplusAsk: true, status: "open", orderID: `o-${tradeID}`,
  corporationID: 98190102, stationID: 60003760, typeID: 34, price: 7.5, remainingQuantity: 40, ...extra });

async function pulses(n, args) { let last; for (let i = 0; i < n; i++) last = await proof.run(args); return last; }

test("env: <characterID>[:<quantity>], only in a source checkout", () => {
  const read = (value, exists = true) => proof.readSpec({ env: { [proof.ENV]: value }, exists: () => exists, warn: () => {} });
  assert.deepEqual(read(`${PLAYER}`), { characterID: PLAYER, quantity: proof.DEFAULT_QUANTITY });
  assert.deepEqual(read(`${PLAYER}:12`), { characterID: PLAYER, quantity: 12 });
  assert.equal(read(`${PLAYER}`, false), null, "an install refuses it");
  for (const bad of ["auto", "0", `${PLAYER}:0`, `${PLAYER}:1:2`]) assert.equal(read(bad), null, bad);
});

test("pick: open surplus asks only; a station:type not bought before first, then the lowest tradeID", () => {
  const rows = { a: ask("a", { status: "placing" }), b: ask("b", { surplusAsk: false }), c: ask("c"), d: ask("d", { typeID: 35 }),
    e: ask("e", { kind: "buy" }), f: ask("f", { remainingQuantity: 0 }) };
  assert.equal(proof.pick(rows, []).tradeID, "c");
  assert.equal(proof.pick(rows, [{ stationID: 60003760, typeID: 34 }]).tradeID, "d", "the already-bought pair goes last");
  assert.equal(proof.pick({ x: ask("x", { surplusAsk: undefined, durationDays: 30 }) }, []).tradeID, "x", "durationDays marks one too");
  assert.equal(proof.pick({}, []), null);
});

test("run: after warm-up, ONE immediate player buy per process at the ask's price and station; the seller side is reported", async () => {
  proof._resetForTest();
  const state = {}, rows = { c: ask("c") }, buys = [], lines = [];
  const executeBuy = async request => { buys.push(request); rows.c.remainingQuantity -= request.requestedQuantity;
    return { boughtQuantity: request.requestedQuantity }; };
  const args = { spec: { characterID: PLAYER, quantity: 5 }, state, rows, executeBuy, factionOf: () => 500001,
    sessionFor: (spec, stationID) => ({ charid: spec.characterID, stationid: stationID, regionid: 10000002 }),
    log: line => lines.push(line) };
  await pulses(proof.WARMUP_PULSES, args);
  assert.equal(buys.length, 0, "warm-up: the pass lists its asks first");
  await pulses(3, args);
  assert.equal(buys.length, 1, "once per process");
  assert.deepEqual({ ...buys[0], session: undefined }, { session: undefined, characterID: PLAYER, stationID: 60003760,
    regionID: 10000002, typeID: 34, maxPrice: 7.5, requestedQuantity: 5, orderRange: -1, minVolume: 1, durationDays: 0 });
  assert.match(lines[0], /^\[SurplusBuyProof\] TEST ONLY: bought 5\/5 character=140000005 ask_order=o-c trade=c seller_faction=500001 .* seller_filled=5 remaining=35$/);
  assert.equal(state.factionMarkets.surplusBuyProof.buys.length, 1);
});

test("run: no open ask waits (no once-flag); a refused buy is logged once; MAX_BUYS per world", async () => {
  proof._resetForTest();
  const rows = {}, lines = [];
  const args = { spec: { characterID: PLAYER, quantity: 5 }, state: {}, rows, log: line => lines.push(line),
    executeBuy: async () => { throw new Error("MARKET_INSUFFICIENT_FUNDS"); }, sessionFor: () => ({}) };
  assert.equal((await pulses(proof.WARMUP_PULSES + 2, args)).waiting, true);
  rows.c = ask("c");
  await pulses(3, args);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /buy refused .*: MARKET_INSUFFICIENT_FUNDS$/);
  proof._resetForTest();
  const full = { factionMarkets: { surplusBuyProof: { buys: Array.from({ length: proof.MAX_BUYS }, () => ({})) } } };
  let called = 0;
  await pulses(proof.WARMUP_PULSES + 2, { ...args, state: full, executeBuy: async () => { called++; return {}; } });
  assert.equal(called, 0, "a world that already has MAX_BUYS buys gets no more");
});

test("stage: unset or surplus sales OFF -> nothing", async () => {
  proof._resetForTest();
  const saved = process.env[proof.ENV];
  delete process.env[proof.ENV];
  let asked = 0;
  const port = { runtimeState: {}, factionSurplusSalesEnabled: () => { asked++; return true; }, markEconomyMetaDirty: () => {} };
  for (let i = 0; i < 6; i++) await stage.run({ port });
  assert.equal(asked, 0, "unset: not even the switch is read");
  assert.deepEqual(port.runtimeState, {});
  assert.equal(stage.order, 216);
  if (saved !== undefined) process.env[proof.ENV] = saved;
  proof._resetForTest();
});
