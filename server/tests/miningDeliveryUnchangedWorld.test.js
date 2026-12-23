"use strict";

// Mining saves (C50), test 2: "nothing changes for pilots". 40 NPC lasers in a one-belt system, a fixed clock
// and fixed rolls, ten minutes of real scene ticks. What every miner and rock ends with is compared, byte for
// byte, with the reference recorded on the build before the fix (fixtures/miningDeliveryReference.json). The
// run itself is in helpers/miningDeliveryReference.js. These ships have no faction: a fix saves them exactly.
//
// Check any build:  node --env-file=tests/world.env --test --test-concurrency=1 tests/miningDeliveryUnchangedWorld.test.js
// Rewrite the reference ONLY from a build whose saves are unchanged:  C50_WRITE_REFERENCE=1

// The lost-write detector stays on here, whatever the lane says: a rock changed without write() is written along
// by the next save of the same row today, so the disk read-back alone does not see it.
require("./helpers/testEnv")({ durableFenceQueue: true, mutationDetector: true, testStoreV35: true });

require("./helpers/miningDeliveryReference").referenceTest({
  name: "test 2: ten minutes of 40 NPC lasers end with the same ore, cycles, lasers, holds and rocks",
  file: "miningDeliveryReference.json",
  journal: true,
});
