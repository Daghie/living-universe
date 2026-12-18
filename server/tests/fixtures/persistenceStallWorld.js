"use strict";

// Production-role fixture, separate from the subsystem gates in testEnv.
// Keep the real main-thread health gate while preventing a background keeper
// from masking a synchronous, fake-clock COMMIT stall in this test process.
module.exports = function configureWorldStallFixture() {
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = "world";
  process.env.EVEJS_PERSISTENCE_WORKER = "0";
};
