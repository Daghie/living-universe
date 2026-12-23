"use strict";

// Counts what one stretch of game-thread work costs in saves. Counts and bytes, never a clock.
//
//   waits          times the game thread blocked on the save worker (the ledger's "waitDirect" phase)
//   syncCalls      flushTableSync calls per caller tag (names which code asked)
//   packedBytes    bytes of JSON.stringify output on the game thread
//   handedBytes    bytes of text handed to any worker thread (the save worker's batches)
//   tableBytes     the store's own diff: rows packed and rows written, per table
//
// packedBytes and handedBytes are taken outside the store, so a fix that replaces the flush path
// is still measured.

const { Worker } = require("node:worker_threads");

let active = null;

const originalPost = Worker.prototype.postMessage;
function textBytes(value, depth = 0) {
  if (typeof value === "string") return Buffer.byteLength(value);
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (!value || typeof value !== "object" || depth > 4) return 0;
  let sum = 0;
  for (const item of Array.isArray(value) ? value : Object.values(value)) sum += textBytes(item, depth + 1);
  return sum;
}
Worker.prototype.postMessage = function postMessage(message, transferList) {
  if (active) active.handedBytes += textBytes(message);
  return originalPost.call(this, message, transferList);
};

function measure(work) {
  const store = require("../../src/gameStore");
  const ledger = require("../../src/utils/mainThreadBlockLedger");
  const counts = { waits: 0, waitsByLabel: {}, syncCalls: {}, packedBytes: 0, handedBytes: 0, tableBytes: {} };
  const originalStringify = JSON.stringify;
  const originalPhase = ledger.recordPhase;
  const originalRows = ledger.recordFlushRows;
  const originalSync = store.flushTableSync;
  JSON.stringify = function stringify(...args) {
    const text = originalStringify.apply(this, args);
    if (typeof text === "string") counts.packedBytes += text.length;
    return text;
  };
  ledger.recordPhase = function recordPhase(phase, label, ...rest) {
    if (phase === "waitDirect") {
      counts.waits += 1;
      counts.waitsByLabel[label] = (counts.waitsByLabel[label] || 0) + 1;
    }
    return originalPhase.call(this, phase, label, ...rest);
  };
  ledger.recordFlushRows = function recordFlushRows(table, rows, bytes, partial, extra) {
    const entry = counts.tableBytes[table] || (counts.tableBytes[table] = { packed: 0, written: 0 });
    entry.packed += bytes;
    entry.written += extra?.writtenBytes || 0;
    return originalRows.call(this, table, rows, bytes, partial, extra);
  };
  store.flushTableSync = function flushTableSync(table, options) {
    const caller = options?.caller || `untagged:${table}`;
    counts.syncCalls[caller] = (counts.syncCalls[caller] || 0) + 1;
    return originalSync.call(this, table, options);
  };
  active = counts;
  try {
    work();
  } finally {
    active = null;
    JSON.stringify = originalStringify;
    ledger.recordPhase = originalPhase;
    ledger.recordFlushRows = originalRows;
    store.flushTableSync = originalSync;
  }
  return counts;
}

module.exports = { measure };
