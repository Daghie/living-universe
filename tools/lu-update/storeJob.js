"use strict";

// One long call into SQLite (copying a whole store, checking a whole store) keeps its thread busy until it ends: no
// timer fires, no lock is renewed, no line is printed. Such a call runs here in a thread of its own. It ends with the
// process; it writes only the file it was given.
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const JOBS = Object.freeze({
  copySqlite: (...args) => require("./backup.js").copySqlite(...args),
  quickCheck: (...args) => require("./backup.js").quickCheck(...args),
});

/** runStoreJob(name, args, { keeper }) -> the job's result. If the keeper loses a lock, the result is thrown away. */
async function runStoreJob(job, args, { keeper = null } = {}) {
  if (!Object.hasOwn(JOBS, job)) throw new Error(`Unknown store job ${job}`);
  let worker;
  const work = new Promise((resolve, reject) => {
    let answer = null, failure = null;
    worker = new Worker(__filename, { workerData: { luStoreJob: { job, args } } });
    worker.once("message", (value) => { answer = value; });
    worker.once("error", (error) => { failure = error; });
    worker.once("exit", (code) => {
      if (failure) reject(failure);
      else if (!answer) reject(new Error(`The database job stopped without a result (exit ${code}).`));
      else if (answer.error) { const { message, ...details } = answer.error; reject(Object.assign(new Error(message), details)); }
      else resolve(answer.result);
    });
  });
  work.catch(() => {});
  try {
    return await (keeper ? Promise.race([work, keeper.lost]) : work);
  } catch (error) {
    // SQLite ends its call before the thread can stop; whoever cleans up must not meet a file still being written.
    await worker.terminate();
    throw error;
  }
}

module.exports = { runStoreJob }; // before the job: backup.js, loaded by it, asks for this module again

if (!isMainThread && workerData?.luStoreJob) {
  const { job, args } = workerData.luStoreJob;
  try { parentPort.postMessage({ result: JOBS[job](...args) }); }
  catch (error) { parentPort.postMessage({ error: { message: error.message, ...(error.code ? { code: error.code } : {}), ...(error.errcode ? { errcode: error.errcode } : {}) } }); }
}
