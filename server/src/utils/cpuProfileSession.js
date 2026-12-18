"use strict";

// Inspector sessions share the isolate's profiler. Pause and kill diagnostics
// must never start/stop one another's capture. Connecting opens no TCP port.
let owner = null;

function startCpuProfileSession() {
  if (owner) return Promise.resolve(null);
  const claim = {};
  owner = claim;
  let session;
  const release = () => {
    try { session?.disconnect(); } catch (_) { /* already disconnected */ }
    if (owner === claim) owner = null;
  };
  return new Promise((resolve, reject) => { try {
    const { Session } = require("node:inspector");
    session = new Session();
    session.connect();
    const post = method => new Promise((resolve, reject) => {
      session.post(method, (error, result) => error ? reject(error) : resolve(result));
    });
    const fail = error => { release(); reject(error); };
    // Callback chaining starts before synchronous bootstrap imports, as the
    // existing pause profiler does. Awaiting each post would miss that work.
    session.post("Profiler.enable", error => {
      if (error) { fail(error); return; }
      session.post("Profiler.setSamplingInterval", { interval: 2000 }, intervalError => {
        if (intervalError) { fail(intervalError); return; }
        session.post("Profiler.start", startError => {
          if (startError) { fail(startError); return; }
          let stopping;
          resolve({ stop() {
            if (!stopping) stopping = post("Profiler.stop")
              .then(result => result.profile).finally(release);
            return stopping;
          } });
        });
      });
    });
  } catch (error) {
    release();
    reject(error);
  } });
}

// Keep JSON encoding and disk output off the simulation thread. Shutdown
// awaits the worker's exit, including a refused or failed file write.
function writeCpuProfile(file, profile) {
  const { Worker } = require("node:worker_threads");
  return new Promise((resolve, reject) => {
    const worker = new Worker(require("node:path").join(__dirname, "cpuProfileWriter.js"), {
      workerData: { file, profile },
    });
    let failure;
    worker.on("message", message => { if (message.error) failure = new Error(message.error); });
    worker.on("error", error => { failure = error; });
    worker.on("exit", code => failure || code ? reject(failure || new Error(`CPU profile writer exited ${code}`)) : resolve());
  });
}

module.exports = { startCpuProfileSession, writeCpuProfile };
