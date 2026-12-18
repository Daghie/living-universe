"use strict";

// Bits in the one-slot Int32Array that persistenceWorker.js and its worker
// thread share to coordinate owner-lease renewal. Both threads require this
// file, so the two sides of the protocol cannot drift apart.
module.exports = Object.freeze({
  // The worker's renewal keeper is inside SQLite.
  OWNER_RENEWAL_ACTIVE: 1,
  // Shutdown forbids any further renewal.
  OWNER_RENEWAL_STOP: 2,
});
