"use strict";

// TEST ONLY (#593, b29): prove faction surplus sales end to end in a staged run. b28 run8 listed 157 surplus asks and
// sold 0: no buyer was ever in scope - a faction buys only in its own home region and never another faction's
// surplus, and surplus asks are meant for players (owner Q-G2, recommendation: players only for 1.0). No player shopped
// in run8. This hook plays that player:
//
//   EVEJS_TEST_SURPLUS_BUY=<characterID>[:<quantity>]
//
// Honoured only in a source checkout (shared gate _secondary/testOnlyEnv.js); unset = nothing at all (one cached read
// per process). Never a config key. While faction surplus sales are ON, ONCE per server process (= once per stage of a
// staged run) and at most MAX_BUYS per world, it buys `quantity` (default 5) units of ONE open faction surplus ask
// through the stock player buy path (marketProxyService executeBuyRequest, an immediate buy, docked at the ask's
// station). The daemon fill then reaches the station exchange's settleSale exactly as a real player's would: proceeds,
// sales tax and cost basis on the selling faction. Proof lines:
//   '[SurplusBuyProof] TEST ONLY: bought ...'   with seller_filled=<units the ask lost> (0 = a cheaper ask filled it)
// and the faction's salesISK / the ask's remainingQuantity on the Monitor.
// The ask is chosen in a fixed order (an ask of a station:type not bought before first, then the lowest tradeID), so a
// run is repeatable. State: runtimeState.factionMarkets.surplusBuyProof = { buys: [ ...at most MAX_BUYS rows ] }.

const { readTestOnlyEnv } = require("../testOnlyEnv");

const ENV = "EVEJS_TEST_SURPLUS_BUY";
const DEFAULT_QUANTITY = 5;
const MAX_BUYS = 8;
const WARMUP_PULSES = 3;   // let the pass list and place its asks first

let decided;
let pulses = 0;
let doneThisProcess = false;

function readSpec(options = {}) {
  if (decided !== undefined && !options.env) return decided;
  const spec = readTestOnlyEnv(ENV, { ...options,
    describe: "<characterID>[:<quantity>]",
    parse: raw => {
      const match = /^(\d+)(?::(\d+))?$/.exec(raw.trim());
      if (!match) return undefined;
      const characterID = Number(match[1]);
      const quantity = match[2] === undefined ? DEFAULT_QUANTITY : Number(match[2]);
      return Number.isSafeInteger(characterID) && characterID > 0 && Number.isSafeInteger(quantity) && quantity > 0
        ? { characterID, quantity } : undefined;
    } });
  if (!options.env) decided = spec;
  return spec;
}

// An open faction surplus ask on the market (the factionMarkets index's own test, index.js isSurplusAsk).
const isOpenSurplusAsk = row => row?.kind === "sell" && (row.surplusAsk === true || row.durationDays !== undefined) &&
  row.status === "open" && Boolean(row.orderID) && Number(row.remainingQuantity) > 0 && Number(row.price) > 0;

function pick(rows, bought) {
  const done = new Set((bought || []).map(row => `${row.stationID}:${row.typeID}`));
  return Object.values(rows || {}).filter(isOpenSurplusAsk)
    .sort((a, b) => Number(done.has(`${a.stationID}:${a.typeID}`)) - Number(done.has(`${b.stationID}:${b.typeID}`)) ||
      (String(a.tradeID) < String(b.tradeID) ? -1 : String(a.tradeID) > String(b.tradeID) ? 1 : 0))[0] || null;
}

// One pulse. `rows` = runtimeState.stationTrades; `executeBuy(request)` is the stock player buy; `sessionFor(spec,
// stationID)` builds the docked character session it reads; `factionOf(corporationID)` names the seller faction.
async function run({ spec, state, rows, executeBuy, sessionFor, factionOf = () => 0, log = () => {}, markDirty = () => {} }) {
  if (!spec || doneThisProcess) return { skipped: true };
  if (++pulses <= WARMUP_PULSES) return { warming: true };
  const proof = (state.factionMarkets ||= {}).surplusBuyProof ||= {};
  proof.buys ||= [];
  if (proof.buys.length >= MAX_BUYS) { doneThisProcess = true; return { skipped: true }; }
  const ask = pick(rows, proof.buys);
  if (!ask) return { waiting: true };   // no open surplus ask yet: try again next pulse
  doneThisProcess = true;
  const quantity = Math.min(spec.quantity, Number(ask.remainingQuantity));
  const before = Number(ask.remainingQuantity);
  const line = `character=${spec.characterID} ask_order=${ask.orderID} trade=${ask.tradeID} ` +
    `seller_faction=${factionOf(ask.corporationID) || 0} station=${ask.stationID} type=${ask.typeID} price=${ask.price}`;
  try {
    const session = sessionFor(spec, Number(ask.stationID));
    const result = await executeBuy({ session, characterID: spec.characterID, stationID: Number(ask.stationID),
      regionID: Number(session.regionid) || 0, typeID: Number(ask.typeID), maxPrice: Number(ask.price),
      requestedQuantity: quantity, orderRange: -1, minVolume: 1, durationDays: 0 });
    const sellerFilled = Math.max(0, before - Number(rows?.[ask.tradeID]?.remainingQuantity ?? before));
    proof.buys.push({ orderID: ask.orderID, tradeID: ask.tradeID, stationID: Number(ask.stationID),
      typeID: Number(ask.typeID), quantity, bought: Number(result?.boughtQuantity) || 0, sellerFilled });
    markDirty();
    log(`[SurplusBuyProof] TEST ONLY: bought ${Number(result?.boughtQuantity) || 0}/${quantity} ${line} ` +
      `seller_filled=${sellerFilled} remaining=${rows?.[ask.tradeID]?.remainingQuantity ?? "?"}`);
    return { bought: Number(result?.boughtQuantity) || 0, sellerFilled };
  } catch (error) {
    proof.buys.push({ orderID: ask.orderID, tradeID: ask.tradeID, stationID: Number(ask.stationID),
      typeID: Number(ask.typeID), quantity, bought: 0, error: String(error?.message || error).slice(0, 120) });
    markDirty();
    log(`[SurplusBuyProof] TEST ONLY: buy refused ${line}: ${error?.message || error}`);
    return { error: error?.message || String(error) };
  }
}

module.exports = { readSpec, run, pick, isOpenSurplusAsk, ENV, DEFAULT_QUANTITY, MAX_BUYS, WARMUP_PULSES,
  _resetForTest: () => { decided = undefined; pulses = 0; doneThisProcess = false; } };
