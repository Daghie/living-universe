/**
 * WORKER MEMORY PROBE
 *
 * process.memoryUsage() on the main thread reports only the main isolate's
 * heap, but RSS is process-wide. Every worker thread carries its own V8 heap
 * that lands in RSS while staying invisible to the four numbers the runtime
 * telemetry records, so a worker that grows without bound looks exactly like
 * "native memory" from the outside. That blind spot is what this module fills.
 *
 * Each worker publishes its own memoryUsage() into a SharedArrayBuffer on an
 * unref'd timer. The parent reads the slab synchronously, which keeps
 * buildSnapshot() a synchronous, allocation-cheap call and keeps the reporting
 * entirely off the worker task protocol — a diagnostic must never be able to
 * be mistaken for a task result.
 *
 * Note that rss is deliberately not recorded per worker: inside a worker it
 * still reports the whole process, so summing it across workers would be
 * meaningless. Only the per-isolate figures are stored.
 */

const SLOT_UPDATED_AT = 0;
const SLOT_HEAP_TOTAL = 1;
const SLOT_HEAP_USED = 2;
const SLOT_EXTERNAL = 3;
const SLOT_ARRAY_BUFFERS = 4;
const SLOT_COUNT = 5;

const SLAB_BYTES = SLOT_COUNT * Float64Array.BYTES_PER_ELEMENT;
const DEFAULT_REPORT_INTERVAL_MS = 2000;

// Sources are keyed by label so a pool that is torn down and recreated (tests,
// hot restart) replaces its entry instead of accumulating stale readers.
const sources = new Map();

function sharedArrayBufferAvailable() {
  return typeof SharedArrayBuffer === "function";
}

/**
 * Allocate a slab for one worker. Returns null when SharedArrayBuffer is
 * unavailable so callers can pass the value through workerData unconditionally.
 */
function createSlab() {
  if (!sharedArrayBufferAvailable()) {
    return null;
  }
  try {
    return new SharedArrayBuffer(SLAB_BYTES);
  } catch (error) {
    return null;
  }
}

/**
 * Worker side. Begins publishing this isolate's heap figures into the slab.
 * Returns a stop function; the timer is unref'd so it never holds the worker
 * open on its own.
 */
function attachReporter(slab, options = {}) {
  if (!slab) {
    return () => {};
  }
  let view;
  try {
    view = new Float64Array(slab);
  } catch (error) {
    return () => {};
  }
  if (view.length < SLOT_COUNT) {
    return () => {};
  }

  const intervalMs = Number(options.intervalMs) > 0
    ? Number(options.intervalMs)
    : DEFAULT_REPORT_INTERVAL_MS;

  const publish = () => {
    let usage;
    try {
      usage = process.memoryUsage();
    } catch (error) {
      return;
    }
    // The timestamp is written last so a reader never pairs a fresh clock with
    // stale figures. Torn reads across the other slots are acceptable here —
    // the values move slowly and this is diagnostic, not load-bearing.
    view[SLOT_HEAP_TOTAL] = usage.heapTotal || 0;
    view[SLOT_HEAP_USED] = usage.heapUsed || 0;
    view[SLOT_EXTERNAL] = usage.external || 0;
    view[SLOT_ARRAY_BUFFERS] = usage.arrayBuffers || 0;
    view[SLOT_UPDATED_AT] = Date.now();
  };

  publish();
  const timer = setInterval(publish, intervalMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  return () => clearInterval(timer);
}

/**
 * Parent side. Reads one worker's last published figures, or null when the
 * worker has not reported yet.
 */
function readSlab(slab, nowMs = Date.now()) {
  if (!slab) {
    return null;
  }
  let view;
  try {
    view = new Float64Array(slab);
  } catch (error) {
    return null;
  }
  if (view.length < SLOT_COUNT) {
    return null;
  }
  const updatedAtMs = view[SLOT_UPDATED_AT];
  if (!(updatedAtMs > 0)) {
    return null;
  }
  return {
    updatedAtMs,
    ageMs: Math.max(0, nowMs - updatedAtMs),
    heapTotalBytes: view[SLOT_HEAP_TOTAL],
    heapUsedBytes: view[SLOT_HEAP_USED],
    externalBytes: view[SLOT_EXTERNAL],
    arrayBufferBytes: view[SLOT_ARRAY_BUFFERS],
  };
}

/**
 * Register a pool under a label. The reader returns
 * { workerCount, readings } — workerCount is every live worker, readings only
 * those that have published at least once, so a spawned-but-silent worker is
 * still visible as a gap. Registration is decoupled from the telemetry module
 * so neither side has to require the other.
 */
function registerSource(label, reader) {
  if (!label || typeof reader !== "function") {
    return () => {};
  }
  sources.set(label, reader);
  return () => {
    if (sources.get(label) === reader) {
      sources.delete(label);
    }
  };
}

function clearSources() {
  sources.clear();
}

/**
 * Collect every registered pool into a flat summary plus a rolled-up total.
 * A source that throws is reported rather than allowed to break the snapshot.
 */
function collect(nowMs = Date.now()) {
  const pools = [];
  let heapTotalBytes = 0;
  let heapUsedBytes = 0;
  let externalBytes = 0;
  let arrayBufferBytes = 0;
  let workerCount = 0;
  let reportingCount = 0;

  for (const [label, reader] of sources) {
    let readings = [];
    let declared = 0;
    let error = "";
    try {
      const raw = reader(nowMs) || {};
      readings = Array.isArray(raw.readings) ? raw.readings.filter(Boolean) : [];
      declared = Number.isFinite(raw.workerCount) ? raw.workerCount : readings.length;
    } catch (readError) {
      error = readError.message || String(readError);
    }
    for (const reading of readings) {
      heapTotalBytes += reading.heapTotalBytes || 0;
      heapUsedBytes += reading.heapUsedBytes || 0;
      externalBytes += reading.externalBytes || 0;
      arrayBufferBytes += reading.arrayBufferBytes || 0;
    }
    // A worker that has spawned but never published still counts toward the
    // worker total; only its figures are missing.
    workerCount += declared;
    reportingCount += readings.length;
    pools.push({ label, error, workers: readings });
  }

  return {
    available: sharedArrayBufferAvailable(),
    poolCount: pools.length,
    workerCount,
    reportingCount,
    totals: {
      heapTotalBytes,
      heapUsedBytes,
      externalBytes,
      arrayBufferBytes,
    },
    pools,
  };
}

module.exports = {
  createSlab,
  attachReporter,
  readSlab,
  registerSource,
  clearSources,
  collect,
  SLAB_BYTES,
  DEFAULT_REPORT_INTERVAL_MS,
};
