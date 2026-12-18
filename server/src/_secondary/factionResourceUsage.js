"use strict";

const HOUR = 3_600_000;
const HOURS = 168;
const REVISION = 2;
const clone = value => JSON.parse(JSON.stringify(value));

// This writer runs INSIDE the stock transaction that creates the source receipt.
// Its caller's custody token deduplicates the debit/credit and these buckets
// together. No extra ever-growing receipt table or custody scan on a pulse.
function createResourceUsage({ read, put }) {
  function onlineMs() { return Number(read("/factionUsageClock")?.onlineMs || 0); }
  function upgrade(row) {
    if (row.measurementRevision === REVISION) return row;
    // v1 counted reservations, including those later cancelled. Their online
    // consumption rate cannot be recovered from wall-clock receipt timestamps.
    // Preserve refining rates; bootstrap rebuilds actual old use as legacy data.
    row = clone(row);
    for (const bucket of Object.values(row.buckets || {})) bucket.used = 0;
    row.legacyUsed = 0;
    row.measurementRevision = REVISION;
    return row;
  }
  function upgradeRows(rows) {
    for (const row of rows) if (row.measurementRevision !== REVISION) {
      put(`/factionUsageByID/${row.factionID}:${row.stationID}:${row.typeID}`, upgrade(row));
    }
  }
  function record(op, legacy = false) {
    const reason = String(op.reason || "");
    const kind = reason.startsWith("NPC industry input reservation ") ? "used"
      : reason.startsWith("Reprocessing yield ") ? "refined" : null;
    if (!kind || (kind === "used" ? op.status !== "consumed" : op.status !== "credited")) return false;
    const hour = Math.floor(onlineMs() / HOUR);
    for (const item of op.items) {
      const id = `/factionUsageByID/${op.factionID}:${op.stationID}:${item.typeID}`;
      const row = upgrade(clone(read(id) || { factionID: op.factionID, stationID: op.stationID,
        typeID: item.typeID, buckets: {}, legacyUsed: 0, legacyRefined: 0 }));
      if (legacy) row[kind === "used" ? "legacyUsed" : "legacyRefined"] += item.quantity;
      else {
        for (const stamp of Object.keys(row.buckets)) if (Number(stamp) < hour - HOURS + 1) delete row.buckets[stamp];
        const bucket = row.buckets[hour] ||= { used: 0, refined: 0 };
        bucket[kind] = Math.min(Number.MAX_SAFE_INTEGER, bucket[kind] + item.quantity);
      }
      row.updatedAtMs = op.updatedAtMs || op.createdAtMs;
      put(id, row);
    }
    return true;
  }
  // lastWall belongs to this loaded authority, and is deliberately not restored.
  // The first pulse after a restart adds no offline time. A delayed pulse counts
  // at most a minute, so a suspended host cannot create several days of samples.
  let lastWall = null;
  function advance(nowMs) {
    const previous = read("/factionUsageClock") || { onlineMs: 0 };
    const elapsed = lastWall === null ? 0 : Math.max(0, Math.min(60_000, nowMs - lastWall));
    lastWall = nowMs;
    const clock = { revision: REVISION, onlineMs: previous.onlineMs + elapsed, observedAtMs: nowMs };
    if (elapsed || !previous.revision) put("/factionUsageClock", clock);
    return clock;
  }
  return { record, advance, onlineMs, upgradeRows };
}

function rates(row, onlineMs) {
  const hour = Math.floor(onlineMs / HOUR), windowMs = Math.max(0, onlineMs - Math.max(0, hour - HOURS + 1) * HOUR);
  let used = 0, refined = 0;
  for (const [stamp, bucket] of Object.entries(row?.buckets || {})) {
    if (Number(stamp) < hour - HOURS + 1 || Number(stamp) > hour) continue;
    used += Number(bucket.used || 0); refined += Number(bucket.refined || 0);
  }
  // An empty/brief sample is labelled bootstrap by the policy. Zero use must
  // never shrink its burst, and no online evidence means unknown rate.
  return { used, refined, windowMs, usedPerDay: windowMs > 0 ? used * 86_400_000 / windowMs : null,
    refinedPerDay: windowMs > 0 ? refined * 86_400_000 / windowMs : null };
}
module.exports = { createResourceUsage, rates, HOUR, HOURS, REVISION };
