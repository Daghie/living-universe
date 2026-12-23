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
function debitProven(run, debit) {
  return Number(run.createdAtMs) > 0 &&
    debit?.status === "consumed" && Number(debit.corporationID) === Number(run.corporationID) &&
    debit.fingerprint === fingerprint("reserved", run, run.oreTypeID, run.oreUnits) &&
    Number(debit.createdAtMs) >= Number(run.createdAtMs);
}

function correctionID(run, output, getOperation, collidedToken = `${run.runID}:mineral:${output.typeID}`) {
  const debit = getOperation(run.corporationID, `${run.runID}:ore:${run.oreTypeID}`);
  const oldCredit = getOperation(run.corporationID, collidedToken);
  if (!debitProven(run, debit) || !(Number(output.quantity) > 0) ||
      oldCredit?.status !== "credited" ||
      !(Number(oldCredit.createdAtMs) > 0 && Number(oldCredit.createdAtMs) < Number(run.createdAtMs)) ||
      oldCredit.fingerprint === fingerprint("credited", run, output.typeID, output.quantity)) return null;
  const identity = [run.runID, Number(run.corporationID), Number(run.createdAtMs), debit.fingerprint,
    Number(debit.createdAtMs), collidedToken, Number(output.typeID), Number(output.quantity)];
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `${run.runID}:correction:v1:${digest}:mineral:${output.typeID}`;
}

// What the saved custody rows say about each mineral of a run. Never the run's
// own flags: those are what may be lost or damaged. Reads only.
//   credited     a row under one of the run's tokens holds exactly this credit;
//                `replayable` when it is under the token settlement would present
//   owed         the ore debit of this run is proven and settlement's token can pay
//   no-ore       this run took nothing
//   not-provable anything else; never paid on this evidence
// `hold`: settlement must not submit it. Either another row dated at or after the
// run shows the mineral may already be delivered (its current token may still be
// free), or the token it would present can neither pay nor be corrected.
function verdicts(run, getOperation) {
  const corporationID = run.corporationID, createdAtMs = Number(run.createdAtMs);
  const debit = getOperation(corporationID, `${run.runID}:ore:${run.oreTypeID}`);
  const ore = debit?.fingerprint !== fingerprint("reserved", run, run.oreTypeID, run.oreUnits) ? "none"
    : debitProven(run, debit) ? "proven" : "unproven";
  const epoch = Math.max(0, Math.trunc(Number(run.adjustmentCollisionEpoch) || 0));
  return (run.outputs || []).map(output => {
    const typeID = Number(output.typeID), base = `${run.runID}:mineral:${typeID}`;
    const recorded = run.mineralCorrectionIDs?.[typeID];
    const presented = recorded || (epoch > 0 ? `${base}:r${epoch}` : base);
    const tokens = new Set([base, presented]);
    for (let salt = 1; salt <= Math.max(3, epoch); salt++) tokens.add(`${base}:r${salt}`);
    // A recorded correction can be lost from the run; its identity is derivable.
    for (const token of [...tokens]) {
      const derived = correctionID(run, output, getOperation, token);
      if (derived) tokens.add(derived);
    }
    const exact = fingerprint("credited", run, typeID, output.quantity);
    const credited = new Set();
    let foreign = false;
    for (const token of tokens) {
      const row = getOperation(corporationID, token);
      if (!row) continue;
      if (row.status === "credited" && row.fingerprint === exact) credited.add(token);
      else if (!(Number(row.createdAtMs) < createdAtMs)) foreign = true;
    }
    if (credited.size) {
      return { typeID, verdict: "credited", replayable: credited.has(presented), hold: false };
    }
    let payable = !getOperation(corporationID, presented);
    if (!payable && !recorded) {
      const next = correctionID(run, output, getOperation, presented);
      payable = Boolean(next && !getOperation(corporationID, next));
    }
    const hold = foreign || !payable;
    const verdict = ore === "none" ? "no-ore" : ore === "proven" && !hold ? "owed" : "not-provable";
    return { typeID, verdict, hold };
  });
}

// Minerals settlement will not submit for a run. Memory only: it is derived from
// the custody rows again on every pass, also after a restart.
const heldOutputs = new WeakMap();
function hold(run, typeIDs) { heldOutputs.set(run, typeIDs); }
function isHeld(run, typeID) { return heldOutputs.get(run)?.has(Number(typeID)) === true; }

module.exports = { receiptFloor, recoverCounter, isFactionCollision, correctionID, verdicts, hold, isHeld };
