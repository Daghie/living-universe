"use strict";

// The cap for a test's spawnSync or execFileSync child process. spawnSync blocks the runner, so
// --test-timeout cannot stop a hung child: each child needs a cap of its own. The cap is a hang
// guard, not a performance budget, and a healthy run never waits for it. A child that takes 1-4 s
// alone overran 25 s in a loaded fast lane (manufacturerTransportPersistence, 2026-10-24: 5 of 32
// copies run at once failed with ETIMEDOUT); with 120 s, 96 copies under the same load passed.
const CHILD_TIMEOUT_MS = 120_000;

module.exports = { CHILD_TIMEOUT_MS };
