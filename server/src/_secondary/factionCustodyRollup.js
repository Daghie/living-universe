"use strict";

// Faction custody keeps one row per operation token, and the row is the only
// replay guard for that token. Rows for the high-volume economy families
// (refinery runs, industry jobs, mining deposits) stop being replayable once
// the run, job or deposit that presents the token is pruned from economy state,
// so this folds them into per faction/station/type totals and deletes them.
//
// Everything else is left alone: one-time grants (genesis, mining kits and
// barges, fit recovery) treat their custody row as permanent proof, and freight
// rows can still be read by a pending safe return.

const { receiptFloor } = require("./refineryIdentity");

const CONTRACT = "faction-custody-rollup/1";
const ROLLUP_GROUP = "/factionCustodyRollupByID";
const META_PATH = "/factionCustodyRollupMeta";
const FOLDABLE_STATUS = new Set(["credited", "consumed"]);
// Any of these means the row carries proof or links beyond its own token.
const RETAINED_FIELDS = ["transferPortions", "dropoffCorporationID", "planetary", "planetaryCollection",
  "safeReturn", "safeReturnCredits", "returnSettlement", "lossSettlement", "fitRecovery"];

const REFINERY = /^(LER-REPRO-\d+):(?:correction:v1:[0-9a-f]{64}:)?(?:ore|mineral):\d+(?::r\d+)?$/;
const INDUSTRY_V2 = /^living-industry-v2:\d+:\d+:([^:]+):\d+:\d+:[a-z-]+:\d+$/;
const INDUSTRY_V1 = /^living-industry:\d+:([^:]+):\d+:[a-z-]+:\d+$/;
const DEPOSIT_SUFFIX = /:(?:ore|refine):\d+(?::r\d+)?$|:refine-surplus:v1$/;
const DEPOSIT_PREFIX = /^(?:pirate-ore|gas-deposit):/;

// The economy record whose existence still lets this token be presented again.
// Unknown shapes return null and are never folded.
function sourceOf(token) {
  const text = String(token || "");
  let match = REFINERY.exec(text);
  if (match) return { collection: "reprocessingRuns", id: match[1] };
  match = INDUSTRY_V2.exec(text) || INDUSTRY_V1.exec(text);
  if (match) return { collection: "industryJobs", id: match[1] };
  const prefixed = DEPOSIT_PREFIX.test(text), suffixed = DEPOSIT_SUFFIX.test(text);
  if (prefixed || suffixed) {
    const id = text.replace(DEPOSIT_PREFIX, "").replace(DEPOSIT_SUFFIX, "");
    if (id.startsWith("LEM-")) return { collection: "miningDeposits", id };
  }
  return null;
}

function foldable(op, { nowMs, minAgeMs, sourceLive }) {
  if (!op || !FOLDABLE_STATUS.has(op.status)) return false;
  const atMs = Math.max(Number(op.createdAtMs) || 0, Number(op.updatedAtMs) || 0);
  if (!(atMs > 0) || atMs > nowMs - minAgeMs) return false;
  if (RETAINED_FIELDS.some(field => op[field] != null)) return false;
  if (!Array.isArray(op.items) || !op.items.length) return false;
  const source = sourceOf(op.token);
  return Boolean(source) && sourceLive(source.collection, source.id) === false;
}

const rollupPath = (factionID, stationID, typeID) => `${ROLLUP_GROUP}/${factionID}:${stationID}:${typeID}`;

// Adds one folded operation to its totals. `readRow`/`put` are the ledger's
// transaction-scoped accessors, so the totals and the deletion commit together.
function fold(op, { readRow, put }) {
  const atMs = Math.max(Number(op.createdAtMs) || 0, Number(op.updatedAtMs) || 0);
  const quantityField = op.status === "credited" ? "credited" : "consumed";
  for (const item of op.items) {
    const path = rollupPath(op.factionID, Number(op.stationID), Number(item.typeID));
    const row = readRow(path) || { factionID: op.factionID, stationID: Number(op.stationID), typeID: Number(item.typeID),
      credited: 0, consumed: 0, operations: 0, firstAtMs: atMs, lastAtMs: atMs };
    const total = row[quantityField] + Number(item.quantity);
    if (!Number.isSafeInteger(total)) throw Error("CUSTODY_ROLLUP_QUANTITY_OVERFLOW");
    put(path, { ...row, [quantityField]: total, operations: row.operations + 1,
      firstAtMs: Math.min(row.firstAtMs, atMs), lastAtMs: Math.max(row.lastAtMs, atMs) });
  }
}

function emptyMeta() {
  return { contract: CONTRACT, foldedOperations: 0, nextRefineryRun: 1, lastFoldedAtMs: 0 };
}

function noteFolded(meta, op, nowMs) {
  meta.foldedOperations += 1;
  meta.nextRefineryRun = Math.max(meta.nextRefineryRun, receiptFloor({ op: { token: op.token } }));
  meta.lastFoldedAtMs = nowMs;
  return meta;
}

module.exports = { CONTRACT, ROLLUP_GROUP, META_PATH, sourceOf, foldable, fold, emptyMeta, noteFolded };
