"use strict";

const { isDeepStrictEqual } = require("node:util");

const database = require("../gameStore");

// LU's durability steps around stock's industry install settlement, whose rows live in one table
// shared by every member (services/industry/industryInstallSettlementState.js).
const TABLE_NAME = "industryInstallSettlements";

// Item 17: every member's settlement checkpoints this one shared table. flushTableDurable
// answers {busy:true, timedOut:false} when another lane re-dirtied the table right after the
// shared wait resolved, although this row was saved. That is a race, not a failure: fence again
// (bounded, inside the store's own wait budget). Still busy -> pending, so the corp worker keeps
// its claim and the durable scheduler hands the attempt back. A timeout or a real error is
// answered as before.
const REFENCE_MAX = 5;
const REFENCE_BUDGET_MS = 20000;

async function fenceSettlementTable() {
  const deadline = Date.now() + REFENCE_BUDGET_MS;
  let result = null;
  for (let attempt = 0; attempt < REFENCE_MAX; attempt += 1) {
    result = await database.flushTableDurable(TABLE_NAME);
    if (!result || result.success === true) return result;
    if (result.busy !== true || result.timedOut === true || result.pending === true) return result;
    if (Date.now() >= deadline) break;
  }
  return { ...result, success: false, pending: true, errorMsg: "FLUSH_PENDING" };
}

// After a settlement row changed: null once it is on disk, else the failed (or pending) answer.
async function rowFailure() {
  const result = await fenceSettlementTable();
  return result && result.success
    ? null
    : result || { success: false, errorMsg: "INDUSTRY_INSTALL_SETTLEMENT_WRITE_FAILED" };
}

// Before a settlement runs: a failed checkpoint can leave the live row (or tombstone) ahead of the
// outbox. False = fence it before skipping a leg or treating the install as done.
function rowConfirmed(characterID, settlement) {
  const durable = database.readDurable(TABLE_NAME, `/byCharacter/${characterID}`);
  return isDeepStrictEqual(settlement, durable.data) &&
    (durable.success || durable.errorMsg === "ENTRY_NOT_FOUND");
}

// W107: a queued save is pending, not a failed settlement. The flag keeps the durable scheduler's
// retry on the short pending delay and hands the attempt back, so an ack stall cannot spend the
// dead-letter budget.
function markPending(error, result) {
  if (result && result.pending === true) error.pending = true;
  return error;
}

// Every custody step of the settlement opts into the bounded wait (industryInstallItemCustody
// fenceOptions): a held save worker answers pending within one budget instead of holding the game.
function boundedCustody(custody) {
  return new Proxy(custody, {
    get(target, name) {
      const step = target[name];
      if (typeof step !== "function") return step;
      return (command) => step(command && !Array.isArray(command) ? { ...command, boundedFence: true } : command);
    },
  });
}

module.exports = { boundedCustody, fenceSettlementTable, markPending, rowConfirmed, rowFailure };
