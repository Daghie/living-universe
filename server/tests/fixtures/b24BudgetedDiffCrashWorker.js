"use strict";
// b24 D1.4 crash fixture. Phase "seed" saves 3 mining systems at quantity 400 (the previous durable
// state). Phase "cursor" changes every rock to 300, runs ONE budgeted diff slice (the cursor is
// still open, nothing submitted), then either SIGKILLs itself (B24_CURSOR_END=kill) or exits
// normally (B24_CURSOR_END=exit: the exit handler's flushAllSync finishes the cursor as one batch).
// Phase "read" loads the store again and prints every rock's quantity. Reads go through gameStore.
require("../helpers/testEnv")({ persistenceDirect: true, budgetedDiffSliceBytes: 65536 });
const store = require("../../src/gameStore");
// The server's own exit hook (last-chance flushAllSync), as in persistenceWorldProcess.js.
require("../../src/gameStore/ownerProcessShutdown").installOwnerProcessShutdown(store);
const fixture = require("../helpers/miningRowFixture");

const TABLE = "miningRuntimeState";
const SYSTEMS = [30004101, 30004102, 30004103];
const phase = process.env.B24_PHASE;
store.ensureTable(TABLE);

function rockIDs(systemID) {
  const entities = store.read(TABLE, `/systems/${systemID}/entities`).data || {};
  return Object.keys(entities);
}

if (phase === "seed") {
  for (const systemID of SYSTEMS) store.write(TABLE, `/systems/${systemID}`, fixture.system(systemID, 4, 500, 2));
  const saved = store.flushTableSync(TABLE);
  console.log(`SEEDED ${JSON.stringify({ success: saved.success })}`);
  process.exit(0);
} else if (phase === "cursor") {
  for (const systemID of SYSTEMS) {
    for (const id of rockIDs(systemID)) {
      store.write(TABLE, `/systems/${systemID}/entities/${id}/remainingQuantity`, 300);
    }
  }
  // b25: B24_CURSOR_OPEN=handoff opens the cursor the way the belt-generation handoff does.
  if (process.env.B24_CURSOR_OPEN === "handoff") {
    store.flushTableAsync(TABLE, { queue: true, syncFallback: false, budgeted: true });
  } else {
    store._runFlushTimerForTests(TABLE);
  }
  const cursor = store._diffCursorStateForTests(TABLE);
  console.log(`EVIDENCE cursor ${JSON.stringify(cursor)}`);
  if (!cursor || cursor.active !== true) {
    console.log("NO CURSOR");
    process.exit(3);
  }
  if (process.env.B24_CURSOR_END === "kill") {
    console.log("INTERRUPT between budgeted diff slices");
    process.kill(process.pid, "SIGKILL");
  } else {
    console.log("EXIT between budgeted diff slices");
    process.exit(0);
  }
} else if (phase === "read") {
  const counts = {};
  for (const systemID of SYSTEMS) {
    const entities = store.read(TABLE, `/systems/${systemID}/entities`).data || {};
    for (const rock of Object.values(entities)) {
      counts[rock.remainingQuantity] = (counts[rock.remainingQuantity] || 0) + 1;
    }
  }
  console.log(`QUANTITIES ${JSON.stringify(counts)}`);
  process.exit(0);
}
