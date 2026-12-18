"use strict";

// Owner-felt hitch (24 Nov, coord GO item 1): the runtime lends a synchronous checkpoint to a few budget ports (createCheckpointBudget). The
// station-collections port waited up to 5 s on the game thread (lu.checkpoint:budget.collections, 1902 ms at 10k). Its module
// (_secondary/manufacturerTransport/collection.js) is RESUMABLE (read, not driven by a row): fence() returns false and does not record the fence, so advance()
// fences the trip again next tick; finish() on a false checkpoint puts the trip row back and returns false and is replayed next tick (the settleTransfer step
// before it is token-idempotent); onTrip fires only on success. So a PENDING bounded answer is a retry, never a lost or doubled collection.
// Ports listed here wait from the shared tick budget (checkpointBounded, label lu.checkpoint-bounded:budget.<port>); every other port keeps the 5 s fence.
// F2b (G1-B5 diag): haulerMoveup and miningRefits were the two npc fences that waited a whole 5 s sync fence behind their own table batch
// (lu.checkpoint:budget.haulerMoveup 1244 ms / budget.miningRefits 1145 ms post-boot). Both are INTENT-REPLAY modules: a false checkpoint leaves
// actor.haulerMoveupIntent / miningRefitIntent in place and returns pending, and the exchange/refit replays from the intent (stock tokens are
// idempotent), so a PENDING bounded answer is a retry, never a lost or doubled move-up/refit (tests/f2bBoundedPorts.test.js + haulerMoveupStock +
// multiRoleMiningRefits behaviour rows).
const BOUNDED_PORTS = Object.freeze(["collections", "haulerMoveup", "miningRefits"]);

const isBoundedPort = port => BOUNDED_PORTS.includes(port);

module.exports = { BOUNDED_PORTS, isBoundedPort };
