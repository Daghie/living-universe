"use strict";

// LU 102: names what a long synchronous start spends its time on. Each step also reaches the stall watchdog
// and the block ledger under `<label>.<step>` (measurePhase). Timing only: results and errors pass through.

const { performance } = require("perf_hooks");
const ledger = require("./mainThreadBlockLedger");

function createStepTimer(label) {
  const startedAtMs = performance.now();
  const steps = [];
  const totalMs = () => performance.now() - startedAtMs;
  return {
    step(name, fn) {
      const at = performance.now();
      try { return ledger.measurePhase(`${label}.${name}`, null, fn); }
      finally { steps.push([name, performance.now() - at]); }
    },
    // The same for code that must stay in its own function: call the returned end when it is done.
    begin(name) {
      const at = performance.now();
      return () => { steps.push([name, performance.now() - at]); };
    },
    totalMs,
    // "total 120 ms: audit 40, flush 70, unnamed 10". A step run twice has two entries.
    summary() {
      const total = totalMs();
      const named = steps.reduce((sum, [, ms]) => sum + ms, 0);
      const parts = [...steps, ["unnamed", Math.max(0, total - named)]].map(([name, ms]) => `${name} ${Math.round(ms)}`);
      return `total ${Math.round(total)} ms: ${parts.join(", ")}`;
    },
  };
}

module.exports = { createStepTimer };
