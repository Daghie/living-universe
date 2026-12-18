"use strict";

// b31 stuck-payout ROOT GUARD (coord 6b3de283 GO; audit NOTE-b31-mining-cycle-id-reuse-audit-20261124): pruneOldState deleted a delivered mining
// deposit after 2 h (xEve) while its custody receipt stays forever, and the only 'no second deposit for this ID' guard is the deposit row itself.
// An open manifest re-delivered after the prune then re-created the deposit under the SAME ID -> FACTION_TOKEN_COLLISION.
// Smaller than 'keep every deposit with a receipt' (unbounded growth): replace the pruned row by a TOMBSTONE that keeps the ID and the cycle's
// completion time for TOMBSTONE_RETENTION_MS. It has the shape of a delivered deposit with zero values, so readers/telemetry add nothing.
// Short on purpose (R22 MUST1: rows = delivery rate x life; at 10k pilots keep it <= ~20,000): the tombstone only bridges the common 'flight row behind' window;
// a re-delivery after it expires is adopted by the A'' cycle-time guard (stored credit >= cycle completion), so a short life costs no ore.
const TOMBSTONE_RETENTION_MS = 6 * 60 * 60 * 1000;

// null when the deposit carries no cycle completion time (older rows, custody/pirate deposits): those are deleted as before.
function makeTombstone(deposit, nowMs) {
  const cycleCompletedAtMs = Math.floor(Number(deposit && deposit.cycleCompletedAtMs));
  if (!(cycleCompletedAtMs > 0) || !deposit.depositID) return null;
  return {
    depositID: deposit.depositID, status: "delivered", tombstone: true, assignedFlightID: deposit.assignedFlightID || "", cycleID: deposit.cycleID || "",
    corporationID: deposit.corporationID, resourceFamily: deposit.resourceFamily, creditRawOre: deposit.creditRawOre === true,
    ore: [], oreUnits: 0, oreVolumeM3: 0, outputs: [], outputValuations: [], creditedTypeIDs: [], grossMarketValue: 0,
    cycleCompletedAtMs, tombstonedAtMs: Number.isFinite(Number(nowMs)) ? Number(nowMs) : Number(deposit.deliveredAtMs), createdAtMs: deposit.createdAtMs, deliveredAtMs: deposit.deliveredAtMs, accountingRecordedAtMs: deposit.accountingRecordedAtMs || deposit.deliveredAtMs,
    lastUpdatedAtMs: deposit.lastUpdatedAtMs,
  };
}

// What pruneOldState does with one deposit: 'keep', 'delete', or { tombstone }.
function pruneDecision(deposit, nowMs, retentionMs) {
  if (!deposit || String(deposit.status || "") !== "delivered") return "keep";
  const deliveredAtMs = Number.isFinite(Number(deposit.deliveredAtMs)) ? Number(deposit.deliveredAtMs) : nowMs;
  // The life counts from the moment the row became a tombstone (a 24 h delivered retention must not eat a 6 h tombstone life).
  if (deposit.tombstone === true) return Number(deposit.tombstonedAtMs) < nowMs - TOMBSTONE_RETENTION_MS ? "delete" : "keep";
  if (!(deliveredAtMs < nowMs - retentionMs)) return "keep";
  const tombstone = makeTombstone(deposit, nowMs);
  return tombstone ? { tombstone } : "delete";
}

// notifyMiningArrival: create the deposit when there is none, or when the existing row is only a tombstone of an OLDER cycle under a reused ID.
// A tombstone of the SAME cycle (the cycle completed no later than it) is a re-delivery of an already delivered manifest: create nothing.
function mayCreateDeposit(existing, manifest) {
  if (!existing) return true;
  if (existing.tombstone !== true) return false;
  return Math.floor(Number(manifest && manifest.completedAtMs)) > Math.floor(Number(existing.cycleCompletedAtMs));
}

module.exports = { TOMBSTONE_RETENTION_MS, makeTombstone, pruneDecision, mayCreateDeposit };
