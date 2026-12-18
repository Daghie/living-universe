const fs = require("node:fs");
const path = require("node:path");
const { Worker, threadId } = require("node:worker_threads");

const SLOW_MS = 250;
const mainThreadBlockLedger = require("../utils/mainThreadBlockLedger");
const MAX_LOG_BYTES = 1024 * 1024;
const BUFFER_BYTES = 8192;

function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

// One writer per file. The observer and connection use separate files so
// rotation cannot race. Never put row contents or bound SQL values in these.
function appendRecord(file, record) {
  if (fs.existsSync(file) && fs.statSync(file).size >= MAX_LOG_BYTES) {
    fs.rmSync(`${file}.1`, { force: true });
    fs.renameSync(file, `${file}.1`);
  }
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}

function readSnapshot(shared) {
  const control = new Int32Array(shared, 0, 2);
  const version = Atomics.load(control, 0);
  if (version & 1) return null;
  const length = Atomics.load(control, 1);
  if (!length || length > BUFFER_BYTES - 8) return null;
  const text = Buffer.from(new Uint8Array(shared, 8, length)).toString("utf8");
  if (version !== Atomics.load(control, 0)) return null;
  return JSON.parse(text);
}

function summarize(record, event, now = monotonicMs()) {
  const elapsedMs = Math.round(now - record.startedMono);
  return {
    ...record,
    event,
    observedAt: new Date().toISOString(),
    elapsedMs,
    waitMs: Math.round((record.acquiredMono || now) - record.startedMono),
    heldMs: record.acquiredMono ? Math.round(now - record.acquiredMono) : 0,
    commitMs: record.commitMono ? Math.round(now - record.commitMono) : 0,
    leaseRemainingMs: Number.isFinite(record.leaseExpiresAt)
      ? record.leaseExpiresAt - Date.now() : undefined,
  };
}

function createWriteDiagnostics(database, options = {}) {
  const role = process.env.EVEJS_GAMESTORE_OWNER_ROLE || "standalone";
  const setting = process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS;
  const enabled = options.enabled ?? (setting === "1" ||
    (setting !== "0" && ["world", "wallet", "scheduler", "maintenance"].includes(role)));
  if (!enabled) return null;
  const directory = `${database}.diagnostics`;
  const identity = `${process.pid}-${threadId}-${Date.now()}`;
  const shared = new SharedArrayBuffer(BUFFER_BYTES);
  const control = new Int32Array(shared, 0, 2);
  const bytes = new Uint8Array(shared, 8);
  let active = null;
  let sequence = 0;
  let warned = false;
  let observer;
  let pending = 0;
  let dropped = 0;
  let closed = false;
  let exited = false;
  let closePromise;
  function warn(error) {
    if (warned) return;
    warned = true;
    try { process.stderr.write(`[SQLiteDiagnostics] capture unavailable: ${error.message}\n`); }
    catch (_) { /* Diagnostics must never alter persistence results. */ }
  }
  function safely(action) {
    try { return action(); } catch (error) { warn(error); return undefined; }
  }
  function publish() {
    safely(() => {
      const encoded = active ? Buffer.from(JSON.stringify(active)) : null;
      if (encoded && encoded.length > bytes.length) throw new Error("diagnostic context too large");
      Atomics.add(control, 0, 1);
      if (encoded) bytes.set(encoded);
      Atomics.store(control, 1, encoded ? encoded.length : 0);
      Atomics.add(control, 0, 1);
    });
  }
  safely(() => {
    observer = new Worker(path.join(__dirname, "writeDiagnostics.worker.js"), {
      workerData: { shared, file: path.join(directory, `${identity}-active.jsonl`),
        completedFile: path.join(directory, `${identity}-completed.jsonl`), slowMs: SLOW_MS },
    });
    observer.on("message", () => { pending = Math.max(0, pending - 1); });
    observer.on("error", error => { closed = true; warn(error); });
    observer.on("exit", () => { closed = true; exited = true; });
    observer.unref();
  });

  function queueRecord(record) {
    if (closed || !observer) return;
    if (pending >= 64) { dropped++; return; }
    safely(() => {
      record.droppedRecords = dropped;
      observer.postMessage({ record });
      pending++;
      dropped = 0;
    });
  }

  function recordSave(operation, table, elapsedMs, phases) {
    if (elapsedMs < SLOW_MS) return;
    queueRecord({ event: "slow-save", database, pid: process.pid, threadId, role,
      observedAt: new Date().toISOString(), operation, table, elapsedMs,
      savePhases: { diffMs: phases.diff || 0, journalInsertMs: phases["journal INSERT"] || 0,
        commitMs: phases.COMMIT || 0, workerWaitMs: phases["wait-for-worker"] || 0 } });
  }

  function transaction(connection, operation, details, callback) {
    // Accept metadata only; never serialize a fence's instance ID or payload.
    const metadata = {};
    for (const key of ["table", "operationId", "upsertCount", "deleteCount", "ownerRole", "ownerEpoch", "leaseExpiresAt", "npcPath"]) {
      const value = details[key];
      if (typeof value === "string") metadata[key] = value.slice(0, 256);
      else if (typeof value === "number" && Number.isFinite(value)) metadata[key] = value;
    }
    return {
      immediate() {
        const parent = active;
        const root = !parent;
        active = parent ? { ...parent, currentOperation: operation, ...metadata } : {
          database, pid: process.pid, threadId, role, sequence: ++sequence,
          operation, ...metadata, startedAt: new Date().toISOString(),
          startedMono: monotonicMs(), acquiredMono: null, commitMono: null,
          phase: "waiting",
        };
        publish();
        let failure;
        try {
          return connection.transaction(() => {
            if (root) {
              active.acquiredMono = monotonicMs();
              active.phase = "holding";
              publish();
            }
            try { return callback(); }
            finally {
              if (root) {
                active.commitMono = monotonicMs();
                active.phase = "finishing";
                publish();
              }
            }
          }).immediate();
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          if (root) {
            const summary = summarize(active, failure ? "failed" : "completed");
            const phases = mainThreadBlockLedger.savePhases();
            summary.savePhases = {
              diffMs: phases?.diff || 0,
              journalInsertMs: operation === "enqueuePersistenceOperation" ? Math.max(0, summary.elapsedMs - summary.commitMs) : 0,
              commitMs: summary.commitMs,
              workerWaitMs: phases?.["wait-for-worker"] || 0,
            };
            if (summary.elapsedMs >= SLOW_MS || failure) {
              summary.errorCode = failure && failure.code;
              summary.stack = new Error("SQLite transaction caller").stack;
              // Bound queued evidence even when the observer is blocked on storage.
              // Dropping diagnostics must never delay ownership fencing.
              queueRecord(summary);
            }
          }
          active = parent;
          publish();
        }
      },
    };
  }

  // R0 diag (n1, EVEJS_DELETE_KEY_CLASSES=1, diag-only): the numeric batch fields, the per-class group maps (key prefix ->
  // count, from the X3 diag), each class's bytes / fast / stock / created counts, and the 5 largest upserted documents
  // {class, bytes, nodes, path, ms}. Class prefixes only: never a row key or an id (a key is cut at the row separator).
  const BATCH_NUMBERS = ["npcBatchChunks", "npcFinalRows", "npcFinalBytes", "npcFinalMs", "npcScanMs", "rowsMovedByFC", "npcAdds",
    "npcTrainMs", "npcGapMs", "npcLookupMs", "npcPlanFallbacks", "r0DiagMs",
    "npcClosures", "npcBigClosures", "npcLooseClosureRows", "npcScanIds", "npcMemberReads", "npcMemberReadMs"];
  const GROUP_MAPS = ["deleteGroups", "upsertGroups"];
  const GROUP_DETAILS = "upsertGroupsDetail";
  function annotate(details) {
    if (!active) return;
    // The original whitelist literal stays first and unchanged: the N-9 row pins it.
    for (const key of ["table", "upsertCount", "deleteCount", "upsertBytes", "inPlaceFastDocs", "inPlaceStockDocs", "inPlaceCreatedDocs", "upsertMs", "deleteMs"]) {
      const value = details[key];
      if (typeof value === "string") active[key] = value.slice(0, 256);
      else if (typeof value === "number" && Number.isFinite(value)) active[key] = value;
    }
    // R0/T2 numeric fields (the npc chunk train's totals) in a second list, so the pinned literal above stays as N-9 reads it.
    for (const key of BATCH_NUMBERS) {
      const value = details[key];
      if (typeof value === "number" && Number.isFinite(value)) active[key] = value;
    }
    for (const key of GROUP_MAPS) {
      const groups = details[key];
      if (!groups || typeof groups !== "object" || Array.isArray(groups)) continue;
      const clean = {};
      for (const [name, count] of Object.entries(groups).slice(0, 8)) if (Number.isFinite(count)) clean[String(name).slice(0, 64)] = count;
      active[key] = clean;
    }
    const detail = details[GROUP_DETAILS];
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      const clean = {};
      for (const [name, row] of Object.entries(detail).slice(0, 24)) {
        if (!row || typeof row !== "object") continue;
        const kept = {};
        for (const field of ["docs", "bytes", "fastDocs", "stockDocs", "createdDocs"]) {
          if (Number.isFinite(row[field])) kept[field] = row[field];
        }
        clean[String(name).slice(0, 64)] = kept;
      }
      active[GROUP_DETAILS] = clean;
    }
    const top = details.topDocs;
    if (Array.isArray(top)) {
      active.topDocs = top.slice(0, 5).filter(row => row && typeof row === "object").map(row => ({
        class: String(row.class == null ? "" : row.class).slice(0, 64),
        bytes: Number.isFinite(row.bytes) ? row.bytes : 0,
        nodes: Number.isFinite(row.nodes) ? row.nodes : 0,
        path: String(row.path == null ? "" : row.path).slice(0, 16),
        ms: Number.isFinite(row.ms) ? row.ms : 0,
      }));
    }
    publish();
  }

  // R0 diag (n1, R37 R-2): a small standalone record the observer writes OUTSIDE any transaction - the per-document node walk
  // of topDocs runs after the commit, so the strict hour scores transaction holds net of diagnostics. Class prefixes and
  // numbers only, same rule as annotate.
  function record(details) {
    if (!closed && observer && details && typeof details === "object") {
      queueRecord({ event: "diag-record", database, pid: process.pid, threadId, role,
        observedAt: new Date().toISOString(), ...details });
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    active = null;
    publish();
    if (!observer || exited) return Promise.resolve();
    // Drain on normal close, but do not let a stuck diagnostic write hold up
    // shutdown indefinitely. Callers may await this for file cleanup.
    closePromise = new Promise(resolve => {
      const timeout = setTimeout(() => {
        observer.unref();
        void observer.terminate().catch(warn);
        resolve();
      }, 1000);
      observer.once("exit", () => { clearTimeout(timeout); resolve(); });
      observer.ref();
      safely(() => observer.postMessage({ close: true, droppedRecords: dropped }));
    });
    return closePromise;
  }
  return { transaction, annotate, record, recordSave, close };
}

module.exports = { createWriteDiagnostics, readSnapshot, summarize, appendRecord, monotonicMs };
