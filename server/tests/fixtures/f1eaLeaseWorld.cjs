"use strict";
// F1e-a fixture: a REAL production-role gameStore (world) with a 3 s lease. Modes: steady (wait > 2x lease with the event loop free, then write+flush),
// theft (another instance takes the owner row; the keeper's renewal must fail and the game thread's next durable write must fail).
const path = require("node:path");
process.env.EVEJS_GAMESTORE_OWNER_ROLE = process.env.F1EA_ROLE || "world";
process.env.EVEJS_PERSISTENCE_OWNER_LEASE_MS = "3000";
require("../helpers/testEnv")({ persistenceDirect: true });
const store = require("../../src/gameStore");
const send = row => process.send?.(row);
const TABLE = "miningRuntimeState";
// null = the hook is absent (a tree before F1e-a): the row then fails on its own assert instead of crashing the fixture
const timerActive = () => (typeof store._persistenceOwnerRenewTimerActiveForTests === "function" ? store._persistenceOwnerRenewTimerActiveForTests() : null);
(async () => {
  store.ensureTable(TABLE);
  const fence = store.acquirePersistenceOwnerLease();
  const exp0 = Number(store._persistenceOwnerFenceForTests()?.leaseExpiresAt || fence?.leaseExpiresAt);
  send({ phase: "acquired", timerActive: timerActive(), exp0, role: process.env.EVEJS_GAMESTORE_OWNER_ROLE });
  const mode = process.env.F1EA_MODE || "steady";
  if (mode === "steady") {
    await new Promise(resolve => setTimeout(resolve, 6600));
    store.write(TABLE, "/systems/1", { entities: {}, belts: {}, moonBelts: {} });
    let flush, error = null;
    try { flush = store.flushTableSync(TABLE); } catch (e) { error = e; }
    send({ phase: "after", ok: Boolean(flush && flush.success), error: error && (error.code || error.message),
      exp1: Number(store._persistenceOwnerFenceForTests()?.leaseExpiresAt), timerActive: timerActive() });
  } else {
    const Database = require("better-sqlite3");
    const dbFile = path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "..", "gamestore.sqlite");
    const thief = new Database(dbFile, { timeout: 5000 });
    thief.prepare("UPDATE _persistence_owners SET epoch = epoch + 1, instance_id = 'thief', lease_expires_at = ? WHERE owner_role = ?")
      .run(Date.now() + 600_000, process.env.EVEJS_GAMESTORE_OWNER_ROLE);
    thief.close();
    await new Promise(resolve => setTimeout(resolve, 3500)); // the keeper renews every second: its stale renewal must be reported
    let flush, error = null;
    try { store.write(TABLE, "/systems/2", { entities: {}, belts: {}, moonBelts: {} }); flush = store.flushTableSync(TABLE); } catch (e) { error = e; }
    send({ phase: "stolen", ok: Boolean(flush && flush.success), error: error && (error.code || error.message), errorMsg: flush && flush.errorMsg });
  }
  process.exit(0);
})().catch(error => { send({ phase: "crash", error: error.stack }); process.exit(1); });
