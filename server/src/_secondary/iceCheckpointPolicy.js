"use strict";

// b31 ice-expedition fence (coord GO 79743174, R20 audit-accepted): which durability boundaries of a known-space ice expedition may
// use the BOUNDED checkpoint (shared tick budget, `lu.checkpoint-bounded:ice-expedition`) instead of the 5 s `lu.ice-expedition` fence.
// Every boundary here is resumable: the module (livingKnownSpaceIceExpeditions.js checkpoint(), :265-281) keeps
// operation.pendingDurabilityBoundary, backs off per owner and re-asks the SAME boundary (:741-747), so a pending answer = retry.
// NOT in the list: "journey-assignment" - a false there CANCELS the assignment (cancelRequested + requestReturn), so it keeps the 5 s fence;
// unknown/future boundaries default to the 5 s fence too.
const BOUNDED_BOUNDARIES = Object.freeze([
  "cargo-destruction-loss", "return-order", "cargo-handoff", "deposit-custody",
  "cargo-recovery-journey", "mining-start", "station-credit",
]);
const bounded = new Set(BOUNDED_BOUNDARIES);
const isBoundedBoundary = boundary => bounded.has(String(boundary || ""));

module.exports = { BOUNDED_BOUNDARIES, isBoundedBoundary };
