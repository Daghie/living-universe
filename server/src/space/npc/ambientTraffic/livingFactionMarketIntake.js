"use strict";
const { failItem } = require("../../../_secondary/economyFailureIsolation");
const { isPending } = require("../../../_secondary/persistencePending");

const path = require("path");
const {
  CONFLICT_STATUS, bumpCollisionEpoch, identityErrorMessage, isIdentityCollision,
  makeAdjustmentID, quarantineConflict,
} = require(path.join(__dirname, "livingEconomyStockAdjustmentIdentity"));

// How many salted re-mints an intake gets before it is declared unreconcilable.
// Each one is a real withdrawal attempt against fresh stock, so the ceiling is
// low: the point is to clear a token the daemon already spent, not to grind.
const INTAKE_COLLISION_SALT_LIMIT = 3;

// An intent whose settlement throws (a missing definition, a faulty credit) is set
// aside for a while instead of holding one of the pulse's slots every pulse.
// In memory only: a restart tries it again at once, which is the right default.
// Keyed by token, because pendingIntakes() hands back fresh objects each call.
const INTAKE_FAULT_BACKOFF_MS = 60_000;
const faultedUntil = new Map();

// The token is the intake's identity in the faction ledger and must not move.
// The salt rides on the *adjustment* ID instead, so a wedged intake can reach
// the daemon under a name it has not committed while its custody record, its
// receipts and its store key all stay where they were.
function intakeAdjustmentID(intent) {
  const epoch = Math.trunc(Number(intent.adjustmentCollisionEpoch) || 0);
  return epoch > 0 ? makeAdjustmentID(intent.token, "r", epoch) : intent.token;
}

// A saved intent precedes the physical withdrawal. Both the daemon withdrawal
// and the faction credit have replay tokens, so either handoff can restart.
async function processIntake({ ledger, catalog, stockMap, adjustStock, nowMs, reportFailure, limit = 24 }) {
  const pool = ledger.factionResources;
  const pending = pool.pendingIntakes();
  for (const token of faultedUntil.keys()) if (!pending[token]) faultedUntil.delete(token);
  let count = 0;
  async function settle(intent) {
    const item = intent.items[0];
    const station = catalog.getStation(intent.stationID), good = catalog.getGood(item.typeID);
    if (!station || !good) throw new Error("FACTION_MARKET_INTENT_DEFINITION_MISSING");
    const withdrawn = await adjustStock({ adjustmentID: intakeAdjustmentID(intent), station, good,
      deltaQuantity: -item.quantity, reason: "Transfer public NPC stock into faction custody", stockMap });
    if (withdrawn.success) {
      pool.creditIntake(intent);
      delete pending[intent.token];
      return true;
    }
    // Anything else — the daemon being down, a lagging stock row — is worth
    // retrying unchanged on the next pulse. An identity collision is not: the
    // token is spent, so retrying it unchanged is what wedged this pipeline.
    if (!isIdentityCollision(withdrawn)) return false;
    if (Math.trunc(Number(intent.adjustmentCollisionEpoch) || 0) >= INTAKE_COLLISION_SALT_LIMIT) {
      quarantineConflict(intent, nowMs, { lastError: identityErrorMessage(withdrawn) });
    } else {
      bumpCollisionEpoch(intent, nowMs);
    }
    pool.saveIntake(intent);
    return false;
  }
  for (const intent of Object.values(pending)) {
    try {
      // A quarantined intake is a record to be looked at, not work to be done.
      if (intent.status === CONFLICT_STATUS) continue;
      if (faultedUntil.get(intent.token) > nowMs) continue;
      if (count++ >= limit) break;
      await settle(intent);

    } catch (error) {
      // b31 P3b F4 (R19): a pending fence is retried on the next pulse, not set aside for a minute.
      if (!isPending(error)) faultedUntil.set(intent.token, nowMs + INTAKE_FAULT_BACKOFF_MS);
      failItem(ledger, "factionMarketIntake", intent, error, nowMs, reportFailure);
    }
  }
}
module.exports = { processIntake, INTAKE_COLLISION_SALT_LIMIT, INTAKE_FAULT_BACKOFF_MS, intakeAdjustmentID };
