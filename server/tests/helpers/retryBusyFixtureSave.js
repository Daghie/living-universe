"use strict";

// #423: shared-disk starvation is a fixture wait, without changing the production
// 5 s sync fence. Keep its flags: FLUSH_ERROR alone also covers real write errors.
const { performance } = require("node:perf_hooks");
const { setImmediate: nextTurn } = require("node:timers/promises");
const FIXTURE_WAIT_MS = 15_000;
const MAX_ATTEMPTS = 3; // the original body plus at most two complete fixture replays
const retryable = row => row.busy === true || row.timedOut === true;

function createFixtureSaveRetry(t, {
  database = require("../../src/gameStore"), timeoutMs = FIXTURE_WAIT_MS,
  resetFixture, resetTables = [],
} = {}) {
  let failures = [];
  const flush = database.flushTableSync;
  t.mock.method(database, "flushTableSync", function (...args) {
    const result = flush.apply(this, args);
    if (result?.success === false) failures.push({ ...result, table: args[0] });
    return result;
  });
  if (typeof database.flushAllSync === "function") {
    const flushAll = database.flushAllSync;
    t.mock.method(database, "flushAllSync", function (...args) {
      const result = flushAll.apply(this, args);
      if (result?.success === false) {
        const failed = (result.results || []).filter(row => row.success === false);
        failures.push(...failed);
        // The restart fixture asserts success directly. Surface only flagged
        // waits as their original code; every genuine failure keeps that assert.
        if (failed.length && failed.every(retryable)) throw new Error(failed[0].errorMsg);
      }
      return result;
    });
  }
  return async function runFixture(action) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      failures = [];
      try {
        const result = action();
        if (result?.success !== false) return result;
        // flushAllSync calls its internal flush, so take the flags from its rows.
        failures = (result.results || [result]).filter(row => row.success === false);
        if (!failures.length || !failures.every(retryable)) {
          throw new Error(`fixture save failed: ${JSON.stringify(result)}`);
        }
      } catch (error) {
        // Stock fences throw only the code; correlate it with this attempt's
        // actual failed flush, rather than retrying every FLUSH_ERROR exception.
        if (!failures.length || !failures.every(retryable) ||
            !failures.some(row => row.errorMsg === error.message)) throw error;
      }
      // The body has its node:test timeout; CPU work does not spend the I/O wait
      // budget. At most two ack/clear waits of 15 s, and three complete bodies.
      const deadline = performance.now() + timeoutMs;
      const remaining = deadline - performance.now();
      const pending = JSON.stringify(failures);
      const expired = () => new Error(`fixture save stayed busy past ${timeoutMs} ms: ${pending}`);
      if (attempt === MAX_ATTEMPTS) throw new Error(`fixture save stayed busy after ${MAX_ATTEMPTS} attempts: ${pending}`);
      if (remaining <= 0) throw expired();
      console.log(`#423 fixture wait before attempt ${attempt + 1}/${MAX_ATTEMPTS}; ` +
        `${t.name}; ${Math.ceil(remaining)} ms remain of ${timeoutMs} ms; pending=${pending}`);
      let timer, waiting = true;
      try {
        await Promise.race([
          (async () => {
            await Promise.all([...new Set(failures.map(row => row.table))]
              .map(table => database.waitForTableFlush(table)));
            await nextTurn();
            if (!waiting || performance.now() >= deadline) throw expired(); // no late clear after a timed-out wait
            if (resetFixture) {
              await resetFixture();
              await Promise.all(resetTables.map(table => database.waitForTableFlush(table)));
              await nextTurn(); // the fixture clear is durable before a new body starts
            }
          })(),
          new Promise((resolve, reject) => { timer = setTimeout(() => reject(expired()), remaining); }),
        ]);
      } finally { waiting = false; clearTimeout(timer); }
      if (performance.now() >= deadline) throw expired();
      console.log(`#423 fixture replay ${attempt}/${MAX_ATTEMPTS - 1}; ${t.name}; acknowledged=${pending}`);
    }
  };
}

module.exports = { createFixtureSaveRetry };
