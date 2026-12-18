"use strict";

// Writes the pulse to disk. LAST, and it must be.
//
// It also carries the pulse's bookkeeping, via one port call. Those assignments
// -- lastPulseAtMs, the stock snapshot and marking the state for a full rewrite;
// clearing the last error and the failure streak is runPulse's, because only it
// knows whether any stage failed -- were loose statements between marketReprice and the persist stage, and their position
// is load-bearing twice over: after every stage that can still throw, and before
// the write that records lastPulseAtMs.
//
// Doing it here rather than in runPulse keeps that ordering guarantee inside the
// registry, where the order is declared. A stage added after this one would be
// persisted a pulse late, which is why nothing should be.

module.exports = {
  id: "statePersist",
  order: 260,
  requires: ["recordPulseSuccess", "persistState"],
  consumes: ["stockMap"],
  optionalConsumes: ["stockMap"],

  async run({ port, pass, nowMs }) {
    port.recordPulseSuccess(pass.has("stockMap") ? pass.get("stockMap") : null, nowMs);
    const saved = await port.persistState(nowMs);
    port.onPulseCheckpoint?.(saved);
  },
};
