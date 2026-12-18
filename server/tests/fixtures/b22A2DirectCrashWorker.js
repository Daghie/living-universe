"use strict";
// b22 A2 step 3: crash fixture for the direct lane. Batch 1 (shipDirt, 3 rows) commits and is
// acknowledged; batch 2 (shipKillCounters, 3 rows) is the one the worker transaction is killed in
// (EVEJS_TEST_DIRECT_KILL=in-txn:shipKillCounters) or after (after-commit:shipKillCounters).
require("../helpers/testEnv")({ persistenceDirect: true });
const store = require("../../src/gameStore");
const first = "shipDirt", second = "shipKillCounters";
store.ensureTable(first); store.ensureTable(second);
store.flushTableSync(first); store.flushTableSync(second);
for (let i = 0; i < 3; i++) store.write(first, `/a${i}`, { n: i });
const one = store.flushTableSync(first);
console.log(`BATCH1 ${JSON.stringify({ success: one.success })}`);
for (let i = 0; i < 3; i++) store.write(second, `/b${i}`, { n: i });
console.log("INTERRUPT direct batch 2 about to be submitted");
const two = store.flushTableSync(second);
console.log(`BATCH2 ${JSON.stringify({ success: two.success })}`);
process.exit(0);
