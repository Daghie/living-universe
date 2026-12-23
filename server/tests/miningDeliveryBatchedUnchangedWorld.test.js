"use strict";

// Mining saves (C50b): the same reference run as miningDeliveryUnchangedWorld.test.js for the ships a batched
// save may treat differently: transient, operatorKind livingUniverse. Compared: ore per ship, cycles, laser
// state, holds, rock amounts. NOT compared: cargo revision and lastCargoCommit (they may differ there).
//
// Check any build:  node --env-file=tests/world.env --test --test-concurrency=1 tests/miningDeliveryBatchedUnchangedWorld.test.js
// Rewrite the reference ONLY from a build whose saves are unchanged:  C50_WRITE_REFERENCE=1

// The lost-write detector stays on here, whatever the lane says: a rock changed without write() is written along
// by the next save of the same row today, so the disk read-back alone does not see it.
require("./helpers/testEnv")({ durableFenceQueue: true, mutationDetector: true, testStoreV35: true });

require("./helpers/miningDeliveryReference").referenceTest({
  name: "C50b: ten minutes of 40 transient Living Universe lasers end with the same ore, cycles, lasers, holds and rocks",
  file: "miningDeliveryBatchedReference.json",
  operatorKind: "livingUniverse",
});
