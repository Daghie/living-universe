"use strict";
const { simNow } = require("./livingSimClock");
const { isPending, pendingError } = require("../../../_secondary/persistencePending");
const { createHash } = require("node:crypto");
const MAX_WAITING = 4096;
// Each runtime owns only its outstanding checkpoints. Inspect at most one other
// pending owner per call, so abandoned rows do not require a collection scan.
const waiting = new WeakMap();

function fingerprint(records, readRecord) {
  let missing = false;
  const encoded = JSON.stringify(records.map(record => {
    const row = readRecord(record.collection, record.id);
    if (row == null) missing = true;
    return [record.collection, record.id, row];
  }));
  return { missing, value: encoded.length > 10240
    ? `${encoded.length}:${createHash("sha256").update(encoded).digest("hex")}` : encoded };
}

function pruneAbandoned(owner, currentKey, readRecord) {
  let next = owner.cursor?.next();
  if (!next || next.done) { owner.cursor = owner.keys.entries(); next = owner.cursor.next(); }
  if (next.done || next.value[0] === currentKey) return;
  const [key, entry] = next.value;
  if (entry.records.some(record => {
    const row = readRecord(record.collection, record.id);
    return row == null || row.status === "cancelled" || row.state === "cancelled";
  })) owner.keys.delete(key);
}

// W111 (go1q22): the last source-record fingerprint this owner acknowledged durable, per key, so a
// re-persist of a state that changed nothing since its own ack is a cheap refence instead of a fresh
// forced write. Bounded (an evicted entry only means the old force behaviour). The comparison still
// goes through the persist call: a refence with a clean economy answers true at once, and a dirty or
// in-flight one waits for a batch taken AFTER the receipt - never a claim about an old ack.
const MAX_DURABLE = 128;
function rememberDurable(owner, key, value) {
  const map = owner.durable;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_DURABLE) map.delete(map.keys().next().value);
}

function checkpoint({ markRecord, markMeta, markClocks, persist, epoch,
  readRecord = () => undefined, warn = () => {} }, details) {
  const key = JSON.stringify([details.adjustmentIDs || details.adjustmentID || null, details.sourceRecords || []]);
  let owner = waiting.get(persist);
  if (owner && owner.epoch !== epoch) { waiting.delete(persist); owner = null; }
  if (owner) pruneAbandoned(owner, key, readRecord);
  const records = details.sourceRecords || [];
  let current;
  try { current = fingerprint(records, readRecord); }
  catch (error) { owner?.keys.delete(key); throw error; }
  const owed = owner?.keys.get(key);
  // Unchanged either against a pending batch (poll its ack) or against a state this owner already
  // acknowledged durable (a cheap refence/no-op). Without the second arm every retry re-persisted
  // its already-durable steps with a fresh 250 ms fence, so a recovery that needed several steps
  // had to win several fences in a row - the field's fill-recovery livelock (go1q22 ops :683/:684/:685).
  const unchanged = owed
    ? !current.missing && owed.fingerprint === current.value
    : !current.missing && owner?.durable.get(key) === current.value;
  // Overflow is about a NEW write when too many are pending; an unchanged durable no-op is not one.
  const overflow = !owed && !unchanged && owner?.keys.size >= MAX_WAITING;
  if (overflow) {
    owner.overflows++;
    const nowMs = Date.now();
    if (nowMs - owner.warnedAtMs >= 60000) {
      warn(`[LivingEconomy] pending checkpoint identity limit=${MAX_WAITING}; count=${owner.overflows}; caller=economy.source-overflow-438`);
      owner.warnedAtMs = nowMs;
    }
  }
  if (!unchanged) {
    for (const record of records) {
      if (record.id) markRecord(record.collection, record.id);
    }
    markMeta();
    markClocks();
  }
  try {
    const result = persist(simNow(), { force: !unchanged, durable: true, retryable: true,
      refence: Boolean(unchanged), ...(overflow ? { defaultWait: true, caller: "economy.source-overflow-438" } : {}) });
    if (isPending(result)) throw pendingError(result);
    if (result !== true) throw new Error("FACTION_SOURCE_CHECKPOINT_FAILED");
    if (!owner) {
      owner = { epoch, keys: new Map(), durable: new Map(), cursor: null, overflows: 0, warnedAtMs: -Infinity };
      waiting.set(persist, owner);
    }
    owner.keys.delete(key);
    rememberDurable(owner, key, current.value);
  } catch (error) {
    if (!isPending(error)) owner?.keys.delete(key);
    else if (!overflow) {
      if (!owner) {
        owner = { epoch, keys: new Map(), durable: new Map(), cursor: null, overflows: 0, warnedAtMs: -Infinity };
        waiting.set(persist, owner);
      }
      owner.keys.set(key, { fingerprint: current.value,
        records: records.map(({ collection, id }) => ({ collection, id })) });
    }
    throw error;
  }
}
module.exports = { checkpoint };
