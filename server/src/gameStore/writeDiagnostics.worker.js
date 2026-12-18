const { workerData, parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { readSnapshot, summarize, appendRecord, monotonicMs } = require("./writeDiagnostics");

let lastSequence = -1;
let lastReport = 0;
let warned = false;
function warn(error) {
  if (warned) return;
  warned = true;
  try { process.stderr.write(`[SQLiteDiagnostics] observer capture failed: ${error.message}\n`); }
  catch (_) { /* Capture errors cannot affect database operations. */ }
}
try { fs.mkdirSync(path.dirname(workerData.file), { recursive: true }); }
catch (error) { warn(error); }

parentPort.on("message", message => {
  if (message.close) {
    if (message.droppedRecords) {
      try { appendRecord(workerData.completedFile, { event: "dropped", droppedRecords: message.droppedRecords }); }
      catch (error) { warn(error); }
    }
    clearInterval(timer);
    parentPort.close();
    return;
  }
  try { appendRecord(workerData.completedFile, message.record); }
  catch (error) { warn(error); }
  finally { parentPort.postMessage("written"); }
});
// This thread keeps observing while its owning thread is blocked inside SQLite
// or serializing a large write. It never opens the database itself.
const timer = setInterval(() => {
  try {
    const record = readSnapshot(workerData.shared);
    if (!record) return;
    const now = monotonicMs();
    if (now - record.startedMono < workerData.slowMs) return;
    if (record.sequence === lastSequence && now - lastReport < 5000) return;
    const summary = summarize(record, "active", now);
    summary.processRssBytes = process.memoryUsage.rss();
    summary.systemFreeBytes = os.freemem();
    appendRecord(workerData.file, summary);
    lastSequence = record.sequence;
    lastReport = now;
  } catch (error) {
    warn(error);
  }
}, 250);
