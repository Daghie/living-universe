"use strict";

// Port 261126.2 (r92 fill2, coord 5911dbb1 / R32): an operator-log rate limit for a line that repeats every retry. The first `first`
// lines per key are printed; after that at most one per `intervalMs` per key. The count of lines held back is kept and handed to the
// next allowed line, so nothing is lost silently. Wall clock on purpose (an operator log, not world time). Bounded: at most `maxKeys` keys.
function createLogRateLimit({ first = 5, intervalMs = 60_000, now = Date.now, maxKeys = 4096 } = {}) {
  const keys = new Map(); // key -> { printed, lastAtMs, suppressed }
  return {
    // -> { allow, suppressed }: when allow, `suppressed` is the number held back since the previous printed line of this key.
    check(key) {
      const nowMs = now();
      let row = keys.get(key);
      if (!row) {
        if (keys.size >= maxKeys) keys.delete(keys.keys().next().value);
        row = { printed: 0, lastAtMs: -Infinity, suppressed: 0 };
        keys.set(key, row);
      }
      if (row.printed < first || nowMs - row.lastAtMs >= intervalMs) {
        const suppressed = row.suppressed;
        row.printed += 1; row.lastAtMs = nowMs; row.suppressed = 0;
        return { allow: true, suppressed };
      }
      row.suppressed += 1;
      return { allow: false, suppressed: 0 };
    },
    forget(key) { keys.delete(key); },
    get size() { return keys.size; },
    setClock(fn) { now = fn; },
  };
}

module.exports = { createLogRateLimit };
