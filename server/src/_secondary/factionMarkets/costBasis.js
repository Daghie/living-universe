"use strict";

// #255 Phase 1 (D13): what a faction paid for goods, and what each sale
// contributed. Weighted average cost per station and type, kept on the
// faction's ledger.
//
// Only purchases carry a cash cost today. Mined, produced, refined and opening
// stock entered custody without a cash price, so the ledger reports it at zero
// cost basis (the owner's Q8: the ledger stays on the cash basis). Units that
// left custody without a sale (factory use, freight) are not seen here, so the
// average divides by the larger of the tracked units and the stock on hand:
// unknown units count as zero-cost, which never overstates a contribution.

const { ensureLedger } = require("./treasury");
const { CONTRIBUTION_ROWS } = require("./policy");

const key = (stationID, typeID) => `${Number(stationID)}:${Number(typeID)}`;

function recordPurchase(account, { stationID, typeID, quantity, unitCents, provenance = "bought", nowMs }) {
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(unitCents) || unitCents < 0) {
    throw Error("COST_BASIS_INVALID");
  }
  const ledger = ensureLedger(account, nowMs);
  const row = ledger.basis[key(stationID, typeID)] ||= { units: 0, costCents: 0, provenance: {} };
  row.units += quantity;
  row.costCents += quantity * unitCents;
  row.provenance[provenance] = (row.provenance[provenance] || 0) + quantity;
  return row;
}

// The basis of `quantity` units leaving by sale, with `stockUnits` held here
// (on hand plus the units being sold). Removes them from the tracked basis.
function takeSaleBasis(account, { stationID, typeID, quantity, stockUnits, nowMs }) {
  const ledger = ensureLedger(account, nowMs);
  const row = ledger.basis[key(stationID, typeID)];
  if (!row || row.units <= 0) return 0;
  const divisor = Math.max(row.units, stockUnits, quantity);
  const basisCents = Math.round(row.costCents * Math.min(quantity, divisor) / divisor);
  row.costCents -= basisCents;
  // The divisor includes zero-cost stock mixed with purchases. Keep the
  // remaining cost spread over those remaining units, rather than deleting
  // it when this fill happens to equal the original purchased unit count.
  row.units = Math.max(0, divisor - quantity);
  if (!row.units) delete ledger.basis[key(stationID, typeID)];
  return basisCents;
}

// One row per fill (`sale`) and per listing fee (`listing`). The money columns
// of all rows sum to the cash the faction's selling changed; `basisCents` is
// reported beside them and moves no cash.
function recordContribution(account, row) {
  const ledger = ensureLedger(account, row.atMs);
  const entry = { kind: row.kind, atMs: row.atMs, stationID: row.stationID, typeID: row.typeID,
    quantity: row.quantity || 0, proceedsCents: row.proceedsCents || 0, taxCents: row.taxCents || 0,
    brokerCents: row.brokerCents || 0, basisCents: row.basisCents || 0 };
  entry.contributionCents = entry.proceedsCents - entry.taxCents - entry.brokerCents - entry.basisCents;
  const totals = ledger.contributions.totals;
  totals.units += entry.quantity;
  for (const field of ["proceedsCents", "taxCents", "brokerCents", "basisCents", "contributionCents"]) totals[field] += entry[field];
  ledger.contributions.rows.push(entry);
  if (ledger.contributions.rows.length > CONTRIBUTION_ROWS) ledger.contributions.rows.shift();
  return entry;
}

module.exports = { recordPurchase, takeSaleBasis, recordContribution };
