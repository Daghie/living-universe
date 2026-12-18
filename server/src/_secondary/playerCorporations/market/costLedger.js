"use strict";

// The corp's costs, recorded where they are paid (corp selling v2, V-9, plan
// 2.9). The corp journal cannot tell them apart: job wages and the reprocessing
// tax share one entry type (player donation, lib/jobs/wages and
// lib/jobs/reprocessTax), and a lost hull never touches the wallet. So each
// cost is recorded here when it is paid:
//
//   wage          a member's wage for a delivered corp job (what the corp wallet paid)
//   fee           a corp job's install fee (eve.js's totalCost, paid by the corp wallet)
//   reprocessTax  the reprocessing tax the corp funded (a reversal is recorded negative)
//   hull          a member's lost hull, at its replacement value (the catalog price)
//
// each tagged whether it belongs to the sale pipeline (a sale build, its
// materials, their reprocessing), so the sustainability cap (lib/market/
// saleGoals) can leave the pipeline's own costs out. Costs are kept 7 days, in
// hourly buckets per corp at /costLedger/<corpID>: { buckets: { [hour]: { sale,
// other, byKind: { [kind]: ISK } } }, keys: [key] }. A key is recorded once
// (payments retry under their own keys); the last KEYS_KEPT keys are kept.
//
//   record(corpID, { key, kind, isk, sale }) -> true when recorded
//   totals(corpID) -> { sale, other, total, byKind } over the last 7 days

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const BUCKET_MS = 60 * 60 * 1000;
const KEYS_KEPT = 1000;
const KINDS = Object.freeze(["wage", "fee", "reprocessTax", "hull"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const roundIsk = (value) => Math.round((Number(value) || 0) * 100) / 100;

function createCostLedger(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const memory = new Map();
  const pathOf = (corpID) => `/costLedger/${corpID}`;
  const oldestHour = () => Math.floor(now() / BUCKET_MS) - Math.ceil(WINDOW_MS / BUCKET_MS) + 1;

  function read(corpID) {
    if (!repo) return memory.get(corpID) || null;
    try {
      const result = repo.read(table, pathOf(corpID));
      const data = result && result.success ? result.data : null;
      return data && typeof data === "object" && data.buckets ? data : null;
    } catch (error) {
      if (log) log.warn(`[costs] corp=${corpID} ledger unreadable: ${error.message}`);
      return null;
    }
  }

  function write(corpID, value) {
    if (!repo) {
      memory.set(corpID, value);
      return true;
    }
    try {
      const result = repo.write(table, pathOf(corpID), value);
      return !(result && result.success === false);
    } catch (error) {
      if (log) log.warn(`[costs] corp=${corpID} ledger not saved: ${error.message}`);
      return false;
    }
  }

  function record(corporationID, entry = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const key = String(entry.key || "");
    const isk = roundIsk(entry.isk);
    if (!corpID || !key || !KINDS.includes(entry.kind) || !isk) return false;
    const stored = read(corpID) || { buckets: {}, keys: [] };
    const keys = Array.isArray(stored.keys) ? stored.keys : [];
    if (keys.includes(key)) return false;
    const from = oldestHour();
    const buckets = {};
    for (const [hour, bucket] of Object.entries(stored.buckets || {})) if (Number(hour) >= from) buckets[hour] = bucket;
    const hour = String(Math.floor(now() / BUCKET_MS));
    // A copy: read() hands out the store's cached row, which must change only by a write.
    const bucket = { sale: 0, other: 0, ...(buckets[hour] || {}) };
    const side = entry.sale ? "sale" : "other";
    bucket[side] = roundIsk((Number(bucket[side]) || 0) + isk);
    bucket.byKind = { ...(bucket.byKind || {}), [entry.kind]: roundIsk((Number(bucket.byKind && bucket.byKind[entry.kind]) || 0) + isk) };
    buckets[hour] = bucket;
    return write(corpID, { buckets, keys: [...keys, key].slice(-KEYS_KEPT) });
  }

  function totals(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = { sale: 0, other: 0, total: 0, byKind: {} };
    const stored = corpID ? read(corpID) : null;
    const from = oldestHour();
    for (const [hour, bucket] of Object.entries((stored && stored.buckets) || {})) {
      if (Number(hour) < from || !bucket) continue;
      out.sale += Number(bucket.sale) || 0;
      out.other += Number(bucket.other) || 0;
      for (const [kind, isk] of Object.entries(bucket.byKind || {})) out.byKind[kind] = roundIsk((out.byKind[kind] || 0) + (Number(isk) || 0));
    }
    out.sale = roundIsk(out.sale);
    out.other = roundIsk(out.other);
    out.total = roundIsk(out.sale + out.other);
    return out;
  }

  return Object.freeze({ record, totals });
}

module.exports = { BUCKET_MS, KINDS, WINDOW_MS, createCostLedger };
