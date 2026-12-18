"use strict";

const { createHash } = require("node:crypto");
const { operationFingerprint } = require("./factionOperationFingerprint");

function nextAfter(token) {
  const match = /^LER-REPRO-(\d+)(?=:|$)/.exec(String(token || ""));
  if (!match) return 1;
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number >= Number.MAX_SAFE_INTEGER) {
    throw Error("REFINERY_RUN_NUMBER_EXHAUSTED");
  }
  return number + 1;
}

// Called once on economy load. These are the stock owner's already loaded rows;
// do not clone the ledger or retain an index, and never call this from a pulse.
function receiptFloor(...groups) {
  let next = 1;
  for (const group of groups) {
    for (const id in group || {}) next = Math.max(next, nextAfter(group[id]?.token));
  }
  return next;
}

function recoverCounter(state, floor = 1) {
  let next = Math.max(1, Number(state.nextReprocessingRunNumber) || 1, floor);
  for (const id in state.reprocessingRuns || {}) {
    next = Math.max(next, nextAfter(id), nextAfter(state.reprocessingRuns[id]?.runID));
  }
  if (!Number.isSafeInteger(next) || next >= Number.MAX_SAFE_INTEGER) throw Error("REFINERY_RUN_NUMBER_EXHAUSTED");
  const changed = state.nextReprocessingRunNumber !== next;
  state.nextReprocessingRunNumber = next;
  return changed;
}

function isFactionCollision(result) {
  const error = result?.error || result;
  return [error?.code, error?.message, result?.code, result?.errorMsg, error]
    .some(value => value === "FACTION_TOKEN_COLLISION");
}

// A refinery move carries one item and no actor, hull or destination.
function fingerprint(status, run, typeID, quantity) {
  return operationFingerprint(status, { stationID: run.stationID },
    [{ typeID: Number(typeID), quantity: Number(quantity) }]);
}

// A different output receipt is not proof of a new conversion. Require an older
// credit and the exact consumed ore at this dock, committed after this run began. In
// particular, a new run replaying an older identical debit earns no correction.
// The token binds that debit and this one output; lost replies and lost source
// after-images therefore reconstruct the same identity, never another salt.
function correctionID(run, output, getOperation, collidedToken = `${run.runID}:mineral:${output.typeID}`) {
  const debit = getOperation(run.corporationID, `${run.runID}:ore:${run.oreTypeID}`);
  const oldCredit = getOperation(run.corporationID, collidedToken);
  if (!(Number(run.createdAtMs) > 0) || !(Number(output.quantity) > 0) ||
      debit?.status !== "consumed" || Number(debit.corporationID) !== Number(run.corporationID) ||
      debit.fingerprint !== fingerprint("reserved", run, run.oreTypeID, run.oreUnits) ||
      !(Number(debit.createdAtMs) >= Number(run.createdAtMs)) ||
      oldCredit?.status !== "credited" ||
      !(Number(oldCredit.createdAtMs) > 0 && Number(oldCredit.createdAtMs) < Number(run.createdAtMs)) ||
      oldCredit.fingerprint === fingerprint("credited", run, output.typeID, output.quantity)) return null;
  const identity = [run.runID, Number(run.corporationID), Number(run.createdAtMs), debit.fingerprint,
    Number(debit.createdAtMs), collidedToken, Number(output.typeID), Number(output.quantity)];
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `${run.runID}:correction:v1:${digest}:mineral:${output.typeID}`;
}

module.exports = { receiptFloor, recoverCounter, isFactionCollision, correctionID };
