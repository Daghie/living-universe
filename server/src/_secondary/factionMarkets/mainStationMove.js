"use strict";

// One station per solar system (owner order 26/28 Nov 2026): the one-time move, server side.
// Builds the same-system moves (non-main station -> the system's main station, mainStation.js) and sends them to
// the market daemon's ConsolidateStations, which re-keys or merges the seed rows in ONE transaction and is idempotent
// (a second run answers moved: 0). Runs once per process from the 02-mainStationMove pulse stage; an answer of
// moved 0 ends it. A failure retries a few times with a back-off, an old daemon ("unsupported") ends it with one
// warning. Plan: internal-docs/briefs/PLAN-market-one-station-20261128.md section 3.

const { BOOT_DEFER_MS, createBootDefer } = require("./bootDefer");

const MAX_ATTEMPTS = 5;
const RETRY_MS = 120_000;
const UNSUPPORTED = /unsupported market RPC method|unknown method|method not found|unknown RPC|unsupported method/i;

// R39 round 1 (F1): the seed-row move is a 3,457-move daemon transaction; it must not land in the
// post-boot save burst (it already retried twice there in the measured rehearsal: connect timeout at
// boot+25 s, 15 s timeout at boot+4 min). The first pass only arms BOOT_DEFER_MS (bootDefer.js).
function createMainStationMove({ call, planMoves, listStations, log, maxAttempts = MAX_ATTEMPTS, retryMs = RETRY_MS,
  bootDeferMs = BOOT_DEFER_MS }) {
  let done = false;
  let attempts = 0;
  let nextTryAtMs = 0;
  let last = null;
  const deferBoot = createBootDefer({ delayMs: bootDeferMs });
  async function run(nowMs) {
    if (done || deferBoot(nowMs) || nowMs < nextTryAtMs) return last;
    attempts += 1;
    try {
      const moves = planMoves(listStations());
      if (moves.length === 0) { done = true; return last; }
      const answer = await call("ConsolidateStations", { moves, dry_run: false });
      if (!answer || !Number.isFinite(Number(answer.moved))) throw new Error("invalid ConsolidateStations response");
      last = { moved: Number(answer.moved), ...answer };
      done = true;
      // Owner, 17 Dec 2026: only LU's own Standard Market is merged onto main stations; a foreign seed stays as installed.
      if (answer.foreign_seed === true) {
        log.info("[MarketOneStation] the market is not LU's own seed; its stations are left as installed");
        return last;
      }
      const line = `[MarketOneStation] moved=${answer.moved} stock_merged=${answer.seed_stock_merged || 0} ` +
        `stock_rekeyed=${answer.seed_stock_rekeyed || 0} bids_merged=${answer.seed_buy_merged || 0} ` +
        `bids_rekeyed=${answer.seed_buy_rekeyed || 0} phantom_cleared=${answer.phantom_cleared || 0} ` +
        `faction_off_main=${answer.faction_orders_off_main || 0} factionAsksLeftAtNonMain=${answer.faction_asks_off_main || 0} refused=${answer.refused_moves || 0} ` +
        `skipped=${answer.skipped || 0} summaries=${answer.summaries_refreshed || 0} moves=${moves.length}`;
      if (answer.moved > 0 || answer.faction_orders_off_main > 0 || answer.refused_moves > 0) log.info(line);
      else if (log.debug) log.debug(line);
      // The count line is for a run that moved something or left asks behind; a quiet repeat (moved 0) stays silent.
      if (answer.moved > 0 || answer.faction_asks_off_main > 0) {
        log.info(`[MarketOneStation] factionAsksLeftAtNonMain=${Number(answer.faction_asks_off_main) || 0}`);
      }
    } catch (error) {
      const message = String(error && error.message || error);
      if (UNSUPPORTED.test(message) || error?.code === -32601) {
        done = true;
        log.warn("[MarketOneStation] the market daemon is too old for ConsolidateStations; orders stay where they are");
      } else if (attempts >= maxAttempts) {
        done = true;
        log.warn(`[MarketOneStation] gave up after ${attempts} tries: ${message}`);
      } else {
        nextTryAtMs = nowMs + retryMs;
        log.warn(`[MarketOneStation] try ${attempts} failed, retrying: ${message}`);
      }
    }
    return last;
  }
  return Object.freeze({ run, isDone: () => done });
}

// One mover per process, shared by the economy pulse stage and the phantom scheduler start (whichever comes first
// does the work; the other finds it done). `call` is read afresh each run (a pulse's work budget changes).
let shared = null;
let sharedCall = null;
function runShared({ call, nowMs, log }) {
  sharedCall = call;
  if (!shared) {
    shared = createMainStationMove({
      call: (method, params) => sharedCall(method, params),
      planMoves: (stations) => require("./mainStation").planMoves(stations),
      listStations: () => require("../../modApi").worldData.getStations(),
      log,
    });
  }
  return shared.isDone() ? null : shared.run(nowMs);
}

module.exports = { createMainStationMove, runShared, MAX_ATTEMPTS, RETRY_MS };
