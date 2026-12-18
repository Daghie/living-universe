"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCapsuleerRecovery, continuationPolicy, HOUR_MS } = require("../src/_secondary/capsuleerRecovery");
const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
const clone = value => structuredClone(value);

for (const code of ["PERSISTENCE_OWNER_STALE", "SQLITE_BUSY", "SQLITE_IOERR"]) {
  test(`an initial ${code} save is logged and retried without publishing effects`, t => {
    const f = fixture();
    const put = f.storage.put;
    let fail = true;
    t.mock.method(f.storage, "put", (...args) => {
      if (fail) { fail = false; throw Object.assign(Error(code), { code }); }
      return put(...args);
    });
    assert.equal(f.recovery.lose(f.pilot, f.context).success, false);
    assert.equal(f.calls.errors.length, 1);
    assert.equal(f.calls.losses, 0);
    assert.equal(f.calls.boarded, 0);
    assert.equal(f.pilot.presence, undefined);
    assert.equal(f.recovery.active(f.pilot), true, "an uncommitted recovery still blocks departure");
    f.recovery.tick(0);
    assert.equal(f.calls.losses, 1);
    assert.equal(f.pilot.presence.lossID, f.context.lossID);
    f.recovery.tick(1000);
    assert.equal(f.calls.boarded, 1);
    assert.equal(f.stock, 0);
    assert.equal(f.recovery.lose(f.pilot, f.context).replayed, true);
    assert.equal(f.calls.losses, 1);
    assert.equal(f.calls.boarded, 1);
  });
}

test("a restore save failure holds the pilot and retries its unchanged record", t => {
  const f = fixture();
  f.recovery.lose(f.pilot, f.context);
  const before = clone(f.rows.pilots);
  f.ports.recover = () => {};
  const put = f.storage.put;
  let fail = true;
  t.mock.method(f.storage, "put", (...args) => {
    if (fail) { fail = false; throw Object.assign(Error("I/O error"), { code: "SQLITE_IOERR" }); }
    return put(...args);
  });
  assert.equal(f.recovery.restore(f.pilot), true);
  assert.equal(f.calls.errors.length, 1);
  assert.deepEqual(f.rows.pilots, before);
  f.recovery.tick(0);
  assert.deepEqual(f.rows.pilots, before);
  assert.equal(f.calls.losses, 1);
});

test("an initial hold save failure keeps the task blocked until its original hold is fenced", t => {
  const f = fixture();
  const put = f.storage.put;
  let fail = true;
  t.mock.method(f.storage, "put", (...args) => {
    if (fail) { fail = false; throw Object.assign(Error("I/O error"), { code: "SQLITE_IOERR" }); }
    return put(...args);
  });
  assert.equal(f.recovery.hold("task1", { lossID: "hold-loss", ownerPilotID: f.pilot.actorID }, 500), null);
  assert.equal(f.recovery.isHeld("task1"), true);
  assert.equal(f.calls.holds, 0);
  f.recovery.tick(1000);
  assert.equal(f.rows.holds.task1.holdUntilMs, 500 + HOUR_MS);
  assert.equal(f.calls.holds, 1);
  f.recovery.tick(500 + HOUR_MS);
  assert.equal(f.recovery.isHeld("task1"), false);
  assert.equal(f.calls.released, 1);
});

function fixture(options = {}) {
  const pilot = { actorID: "p1", role: options.role || "escort", corporationID: 1, shipTypeID: 10,
    homeStationID: 100, homeSystemID: 1, currentSystemID: 9, stockGeneration: 0, stockReservationID: "old", losses: 0 };
  const rows = { pilots: {}, holds: {} }, receipts = new Map();
  const calls = { losses: 0, boarded: 0, holds: 0, released: 0, travel: 0, rejoin: 0, errors: [] };
  let stock = options.stock ?? 1, writes = 0, failWrite = null, failHold = false, failRelease = false;
  const storage = {
    list: collection => clone(rows[collection]),
    put(collection, id, row) {
      writes++;
      if (failWrite?.(collection, row)) { failWrite = null; throw Error("INTERRUPTED_WRITE"); }
      rows[collection][id] = clone(row);
      return clone(row);
    },
  };
  const ports = {
    storage, key: p => `epoch:${p.actorID}`, pilot: id => id === pilot.actorID ? pilot : null,
    home: p => p.homeStationID ? { stationID: p.homeStationID, systemID: p.homeSystemID } : null,
    preparationMs: () => 1000,
    project(p, row) { p.presence = row; p.currentSystemID = row.currentSystemID; },
    settleLoss(p, row) {
      if (!receipts.has(row.lossID)) { receipts.set(row.lossID, "lost"); calls.losses++; }
      p.stockReservationID = null;
      p.stockGeneration = row.lostGeneration + 1;
      return true;
    },
    afterLoss: () => true,
    board(p, row) {
      const token = `replacement:${row.lossID}`;
      if (!receipts.has(token)) {
        if (stock === 0) return { success: false, errorMsg: "EMPTY_HOME_STOCK" };
        stock--; calls.boarded++; receipts.set(token, "issued");
      }
      p.stockReservationID = token;
      return { success: true, issueToken: token, shipTypeID: 10 };
    },
    travel(p, row, now) {
      calls.travel++;
      row.currentStationID = 0;
      row.currentSystemID = 2;
      row.mover = { missionJourney: { stage: "transit" } };
      return { success: true, arrived: now >= 5000, nextWakeAtMs: 5000 };
    },
    rejoin() { calls.rejoin++; return true; },
    holdWork(row) {
      if (failHold) throw Error("HOLD_CHECKPOINT_FAILED");
      if (!receipts.has(`hold:${row.lossID}`)) { calls.holds++; receipts.set(`hold:${row.lossID}`, "held"); }
      return true;
    },
    releaseWork(row) {
      if (failRelease) throw Error("RELEASE_CHECKPOINT_FAILED");
      if (!receipts.has(`release:${row.lossID}`)) { calls.released++; receipts.set(`release:${row.lossID}`, "released"); }
      return true;
    },
    error: (error, row) => calls.errors.push({ message: error.message, id: row.id }),
  };
  let recovery = createCapsuleerRecovery(ports);
  const context = { confirmed: true, lossID: "loss:old", entityID: 77, issueToken: "old", source: "physical",
    nowMs: 0, continuation: { taskID: "task1" } };
  return { pilot, calls, rows, storage, ports, context,
    get recovery() { return recovery; }, get stock() { return stock; }, get writes() { return writes; },
    supply() { stock++; },
    interrupt(fn) { failWrite = fn; }, holdFailure(value) { failHold = value; }, releaseFailure(value) { failRelease = value; },
    restart() { recovery = createCapsuleerRecovery(ports); recovery.restore(pilot); },
  };
}

test("an earlier loss settling after a newer hold on the same task leaves the newer hold alone", () => {
  const f = fixture({ role: "miner" });
  f.recovery.hold("task1", { lossID: "loss:b", ownerPilotID: "b" }, 500);
  assert.equal(f.calls.holds, 1);
  const newer = f.recovery.hold("task1", { lossID: "loss:a", ownerPilotID: "a" }, 100);
  assert.deepEqual([newer.lossID, newer.phase, newer.holdUntilMs], ["loss:b", "held", 500 + HOUR_MS]);
  assert.equal(f.calls.holds, 1, "the task is not unassigned a second time");
  f.recovery.tick(100 + HOUR_MS); assert.equal(f.recovery.isHeld("task1"), true);
  f.recovery.tick(500 + HOUR_MS); assert.equal(f.recovery.isHeld("task1"), false);
  assert.equal(f.calls.released, 1);
  // A genuinely later loss still restarts the hour after the task reopened.
  f.recovery.hold("task1", { lossID: "loss:c", ownerPilotID: "c" }, 600 + HOUR_MS);
  assert.equal(f.recovery.isHeld("task1"), true); assert.equal(f.calls.holds, 2);
});
// #615: two pilots lost together on one task (same lostAtMs, different losses).
function pairOnOneTask(options) {
  const f = fixture({ role: "miner", stock: 2, ...options });
  const p2 = { ...clone(f.pilot), actorID: "p2", stockReservationID: "old2" };
  const first = f.ports.pilot;
  f.ports.pilot = id => id === "p2" ? p2 : first(id);
  const context2 = { ...f.context, lossID: "loss:p2", entityID: 78, issueToken: "old2" };
  return { f, p2, context2 };
}
test("two pilots lost together on one task share its hold: the task is held once (#615)", () => {
  const { f, p2, context2 } = pairOnOneTask();
  f.recovery.lose(f.pilot, f.context);
  f.recovery.lose(p2, context2);
  assert.equal(f.calls.holds, 1, "the second loss at the same time does not re-apply the hold");
  assert.equal(f.rows.holds.task1.lossID, f.context.lossID);
  assert.deepEqual([f.pilot.presence.phase, p2.presence.phase], ["home", "home"]);
});
test("two pilots lost together on one task leave settling while hold saves wait on a busy worker (#615)", t => {
  const { f, p2, context2 } = pairOnOneTask();
  // holdWork's durable persist hands the worker a batch; until the next pass a
  // further hold write is cached but its fence is pending (store put contract).
  let busy = false;
  const holdWork = f.ports.holdWork;
  f.ports.holdWork = row => { busy = true; return holdWork(row); };
  const put = f.storage.put;
  t.mock.method(f.storage, "put", (collection, id, row, options) => {
    const saved = put(collection, id, row, options);
    if (collection === "holds" && row.phase === "held" && busy) {
      throw Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true });
    }
    return saved;
  });
  f.recovery.lose(f.pilot, f.context);
  f.recovery.lose(p2, context2);
  for (let pass = 1; pass <= 5; pass++) { busy = false; f.recovery.tick(pass * 1000); }
  assert.deepEqual([f.pilot.presence.phase, p2.presence.phase].map(phase => phase === "settling"), [false, false],
    "neither pilot is stuck in settling");
  assert.equal(f.calls.holds, 1);
  assert.equal(f.recovery.isHeld("task1"), true);
});
for (const role of ["miner", "mining_support", "ice_miner", "salvager", "shuttle", "courier", "market_operator"]) {
  test(`${role}: unassign and durably hold the task for an hour`, () => {
    const f = fixture({ role });
    f.recovery.lose(f.pilot, f.context);
    assert.equal(f.pilot.presence.phase, "home");
    assert.equal(f.recovery.isHeld("task1"), true);
    assert.equal(f.calls.holds, 1);
    f.recovery.tick(HOUR_MS - 1);
    assert.equal(f.calls.released, 0);
    f.restart(); f.recovery.tick(HOUR_MS);
    assert.equal(f.calls.released, 1);
    assert.equal(f.recovery.isHeld("task1"), false);
    f.recovery.lose(f.pilot, f.context);
    assert.equal(f.calls.holds, 1);
    assert.equal(f.calls.released, 1);
  });
}
for (const [role, policy] of [["hauler", "next_job"], ["manufacturer", "workplace"], ["escort", "rejoin"],
  ["police", "rejoin"], ["raider", "rejoin"], ["highsec_pirate", "rejoin"], ["combat", "rejoin"], ["traffic", "rejoin"]]) {
  test(`${role}: recovery selects ${policy}`, () => assert.equal(continuationPolicy({ role }), policy));
}
test("pirate supply casualties hold their extraction task, including its escort", () => {
  assert.equal(continuationPolicy({ role: "escort" }, { extraction: true }), "hold_task");
});
test("clone appears at the frozen home before finite boarding; later home moves apply to the next death", () => {
  const f = fixture();
  f.recovery.lose(f.pilot, f.context);
  assert.equal(f.pilot.currentSystemID, 1);
  assert.equal(f.pilot.presence.currentStationID, 100);
  assert.equal(f.calls.boarded, 0);
  f.pilot.homeStationID = 200; f.pilot.homeSystemID = 2;
  f.restart();
  assert.equal(f.pilot.presence.homeStationID, 100);
  f.recovery.tick(1000);
  assert.equal(f.calls.boarded, 1);
  f.recovery.tick(5000);
  const issueToken = f.pilot.stockReservationID;
  f.recovery.lose(f.pilot, { ...f.context, lossID: "loss:replacement", issueToken, nowMs: 6000 });
  assert.equal(f.pilot.presence.homeStationID, 200);
  assert.equal(f.calls.losses, 2);
});
test("empty or disabled finite supply keeps the same clone home across restart", () => {
  const f = fixture({ stock: 0 });
  f.recovery.lose(f.pilot, f.context);
  f.recovery.tick(1000); f.restart(); f.recovery.tick(61_000);
  assert.equal(f.pilot.presence.currentStationID, 100);
  assert.equal(f.recovery.get(f.pilot).blocker, "EMPTY_HOME_STOCK");
  assert.equal(f.calls.boarded, 0);
  assert.equal(f.stock, 0);
  f.supply(); f.recovery.wake(f.pilot, 62_000); f.recovery.tick(62_000);
  assert.equal(f.calls.boarded, 1);
  assert.equal(f.stock, 0);
});
test("boarding waits log once, log changed blockers, and reset only after boarding", t => {
  const f = fixture({ stock: 0 });
  let blocker = "CAPSULEER_WAITING_FOR_FINITE_FIT";
  const board = f.ports.board;
  t.mock.method(f.ports, "board", (...args) => blocker ? { success: false, errorMsg: blocker } : board(...args));
  const messages = () => f.calls.errors.map(error => error.message);
  f.recovery.lose(f.pilot, f.context);
  assert.deepEqual(messages(), []);
  f.recovery.tick(1000);
  assert.deepEqual(messages(), [blocker]);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 61_000);
  f.recovery.tick(61_000); f.recovery.tick(121_000);
  assert.deepEqual(messages(), [blocker]);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 181_000, "log suppression keeps every retry and checkpoint");
  blocker = "MINING_REFIT_EQUIPMENT_MISSING";
  f.recovery.tick(181_000); f.recovery.tick(241_000);
  assert.deepEqual(messages(), ["CAPSULEER_WAITING_FOR_FINITE_FIT", blocker]);
  assert.equal(f.recovery.get(f.pilot).blocker, blocker, "the saved blocker remains visible");
  f.supply(); blocker = null;
  f.recovery.tick(301_000);
  assert.equal(f.calls.boarded, 1);
  assert.equal(f.recovery.get(f.pilot).phase, "complete");
  const issueToken = f.pilot.stockReservationID;
  blocker = "CAPSULEER_WAITING_FOR_FINITE_FIT";
  f.recovery.lose(f.pilot, { ...f.context, lossID: "loss:replacement", issueToken, nowMs: 302_000 });
  f.recovery.tick(303_000); f.recovery.tick(363_000);
  assert.deepEqual(messages(), [blocker, "MINING_REFIT_EQUIPMENT_MISSING", blocker]);
  f.recovery.clear(); f.recovery.tick(423_000); f.recovery.tick(483_000);
  assert.deepEqual(messages(), [blocker, "MINING_REFIT_EQUIPMENT_MISSING", blocker], "owner reload continues the saved wait");
});
test("a saved boarding wait stays quiet across restart but reports a changed blocker", t => {
  const f = fixture({ stock: 0 });
  f.recovery.lose(f.pilot, f.context); f.recovery.tick(1000);
  assert.deepEqual(f.calls.errors.map(error => error.message), ["EMPTY_HOME_STOCK"]);
  f.restart(); f.recovery.tick(61_000);
  assert.deepEqual(f.calls.errors.map(error => error.message), ["EMPTY_HOME_STOCK"]);
  t.mock.method(f.ports, "board", () => ({ success: false, errorMsg: "CAPSULEER_WAITING_FOR_FINITE_FIT" }));
  f.recovery.tick(121_000);
  assert.deepEqual(f.calls.errors.map(error => error.message), ["EMPTY_HOME_STOCK", "CAPSULEER_WAITING_FOR_FINITE_FIT"]);
  f.restart(); f.recovery.tick(181_000); f.recovery.tick(241_000);
  assert.deepEqual(f.calls.errors.map(error => error.message), ["EMPTY_HOME_STOCK", "CAPSULEER_WAITING_FOR_FINITE_FIT"]);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 301_000);
  assert.equal(f.calls.boarded, 0);
});
test("a thrown boarding blocker is suppressed without hiding failed recovery checkpoints", t => {
  const f = fixture({ stock: 0 });
  t.mock.method(f.ports, "board", () => { throw Error("CAPSULEER_WAITING_FOR_FINITE_FIT"); });
  f.recovery.lose(f.pilot, f.context);
  f.recovery.tick(1000);
  f.interrupt((collection, row) => collection === "pilots" && row.blocker === "CAPSULEER_WAITING_FOR_FINITE_FIT");
  f.recovery.tick(61_000);
  assert.deepEqual(f.calls.errors.map(error => error.message), ["CAPSULEER_WAITING_FOR_FINITE_FIT", "INTERRUPTED_WRITE"]);
  f.recovery.tick(121_000);
  assert.equal(f.calls.errors.length, 2);
  assert.equal(f.calls.boarded, 0);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 181_000);
});
test("pilots sharing the same boarding blocker each log their own wait", t => {
  const f = fixture({ stock: 0 });
  const other = { ...f.pilot, actorID: "p2", stockReservationID: "old2" };
  t.mock.method(f.ports, "pilot", id => id === "p1" ? f.pilot : id === "p2" ? other : null);
  f.recovery.lose(f.pilot, f.context);
  f.recovery.lose(other, { ...f.context, lossID: "loss:other", issueToken: "old2" });
  f.recovery.tick(1000); f.recovery.tick(61_000); f.recovery.tick(121_000);
  assert.deepEqual(f.calls.errors, [
    { message: "EMPTY_HOME_STOCK", id: "epoch:p1" },
    { message: "EMPTY_HOME_STOCK", id: "epoch:p2" },
  ]);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 181_000);
  assert.equal(f.recovery.get(other).nextWakeAtMs, 181_000);
});
test("an issue committed before an interrupted lifecycle write is adopted once", () => {
  const f = fixture(); f.recovery.lose(f.pilot, f.context);
  f.interrupt((collection, row) => collection === "pilots" && row.phase === "travelling");
  f.recovery.tick(1000);
  assert.equal(f.calls.boarded, 1);
  f.restart(); f.recovery.tick(61_000);
  assert.equal(f.calls.boarded, 1);
  assert.equal(f.calls.losses, 1);
  assert.equal(f.stock, 0);
  assert.equal(f.pilot.presence.phase, "complete");
});
test("hold intents survive interrupted owner writes and never shorten or renew the hour", () => {
  const f = fixture({ role: "miner" }); f.holdFailure(true);
  f.recovery.lose(f.pilot, f.context);
  assert.equal(f.recovery.isHeld("task1"), true);
  f.restart(); f.holdFailure(false); f.recovery.tick(121_000);
  assert.equal(f.calls.holds, 1);
  assert.equal(f.rows.holds.task1.holdUntilMs, HOUR_MS);
  f.releaseFailure(true); f.recovery.tick(HOUR_MS);
  assert.equal(f.recovery.isHeld("task1"), true);
  f.restart(); f.releaseFailure(false); f.recovery.tick(HOUR_MS + 60_000);
  assert.equal(f.calls.released, 1);
  assert.equal(f.recovery.isHeld("task1"), false);
});
test("missing station home blocks recovery with evidence; no guessed station or ship", () => {
  const f = fixture(); f.pilot.homeStationID = 0;
  f.recovery.lose(f.pilot, f.context); f.recovery.tick(HOUR_MS);
  assert.equal(f.recovery.get(f.pilot).blocker, "CAPSULEER_HOME_UNRESOLVED");
  assert.equal(f.calls.boarded, 0);
});
test("grounded-world migration enters a stock wait without a loss, grant or second issue", () => {
  const f = fixture({ stock: 0 });
  f.recovery.adoptGrounded(f.pilot, f.context); f.restart(); f.recovery.tick(0);
  assert.equal(f.calls.losses, 0);
  assert.equal(f.calls.boarded, 0);
  assert.equal(f.pilot.presence.migrated, true);
});
test("deadline processing visits only due pilots among 11,000 unrelated rows and bounds reschedules", () => {
  const f = fixture();
  for (let i = 0; i < 11_000; i++) f.rows.pilots[`other:${i}`] = { id: `other:${i}`, ownerPilotID: `other:${i}`,
    version: 1, phase: "home", currentSystemID: 8, nextWakeAtMs: HOUR_MS * 24 };
  f.recovery.lose(f.pilot, f.context);
  const before = f.recovery.status();
  for (let i = 0; i < 100; i++) f.recovery.wake(f.pilot, 1000);
  assert.equal(f.recovery.status().queued, before.queued);
  f.recovery.tick(1000, { limit: 1 });
  const after = f.recovery.status();
  assert.equal(after.loadedRows, 11_000);
  assert.equal(after.dueVisits - before.dueVisits, 1);
  assert.equal(after.pilotReads - before.pilotReads, 3);
  assert.equal(after.observedVisits, 0);
});
test("migration holds a recorded casualty's task for a full hour without booking another death", () => {
  const f = fixture({ role: "miner", stock: 0 });
  f.recovery.adoptGrounded(f.pilot, { ...f.context, nowMs: 500, holdTask: true });
  f.restart(); f.recovery.tick(500);
  assert.equal(f.calls.losses, 0); assert.equal(f.calls.boarded, 0);
  assert.equal(f.calls.holds, 1); assert.equal(f.rows.holds.task1.holdUntilMs, HOUR_MS + 500);
  f.restart(); f.recovery.tick(HOUR_MS + 499); assert.equal(f.calls.released, 0);
  f.recovery.tick(HOUR_MS + 500); assert.equal(f.calls.released, 1);
});
test("storage fences only the requested row and refuses a failed durable write", () => {
  const calls = [];
  const repository = { ensureTable: () => ({ success: true }),
    read: (table, path) => { calls.push(path); return { success: true, data: { id: "p1" } }; },
    write: (table, path) => { calls.push(path); return { success: true }; },
    flushTableSync: () => ({ success: false }) };
  const storage = createRecoveryStorage(repository);
  assert.deepEqual(storage.get("pilots", "p1"), { id: "p1" });
  assert.throws(() => storage.put("pilots", "p1", { id: "p1" }), /FLUSH_FAILED/);
  // The one-time copy of the legacy rows (b22 A2 step 2) reads its marker first.
  assert.deepEqual(calls.filter(path => path !== "/migrationV1"), ["/capsuleerPilotsV1/p1", "/capsuleerPilotsV1/p1"]);
});
test("observed wakeups exclude 11,000 home waits and cap one crowded scene to eight pilot visits", () => {
  const f = fixture();
  for (let i = 0; i < 11000; i++) f.rows.pilots[`wait:${i}`] = { id: `wait:${i}`, version: 1, phase: "home", currentSystemID: 1, nextWakeAtMs: HOUR_MS };
  for (let i = 0; i < 30; i++) f.rows.pilots[`move:${i}`] = { id: `move:${i}`, ownerPilotID: `move:${i}`, version: 1,
    phase: "travelling", currentSystemID: 2, mover: { missionJourney: { stage: "travel" } }, nextWakeAtMs: HOUR_MS };
  let checks = 0;
  const options = { limit: 8, isObserved: systemID => { checks++; assert.equal(systemID, 2); return true; }, clock: () => 0 };
  f.recovery.tick(0, options); assert.equal(f.recovery.status().observedVisits, 8);
  assert.equal(f.recovery.status().dueVisits, 8); assert.ok(checks <= 9);
  f.recovery.tick(1, options); assert.equal(f.recovery.status().observedVisits, 16);
  assert.equal(f.recovery.status().dueVisits, 16); assert.ok(checks <= 18);
});

// b22 A2 step 1: a busy persistence worker (pending) retries after 1 s and is not
// an error report; a real save error keeps the 60 s retry and its report.
for (const [name, error, retryAfterMs, reports] of [
  ["busy worker", () => Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true }), 1000, 0],
  ["real error", () => Object.assign(Error("I/O error"), { code: "SQLITE_IOERR" }), 60_000, 1],
]) {
  test(`b22 A2 save retry timing: ${name} retries after ${retryAfterMs} ms`, t => {
    const f = fixture();
    const put = f.storage.put;
    let attempts = 0;
    t.mock.method(f.storage, "put", (...args) => {
      if (args[0] === "holds") { attempts++; throw error(); }
      return put(...args);
    });
    // #615: a retry re-fences the hold the busy worker left in the store cache
    // (state.js fence()), as the real store does, instead of writing it again.
    f.storage.fence = () => { attempts++; throw error(); };
    f.recovery.hold("task1", { lossID: "hold-loss", ownerPilotID: f.pilot.actorID }, 0);
    f.recovery.tick(0);                 // the queued retry fails again and reschedules itself
    const settled = attempts;
    f.recovery.tick(retryAfterMs - 1);
    assert.equal(attempts, settled, "not before its delay");
    f.recovery.tick(retryAfterMs);
    assert.equal(attempts > settled, true, "retried at its delay");
    assert.equal(f.calls.errors.length, reports);
  });
}

// #615 follow-up: a busy-worker retry stays quiet, but a key still pending after 60 retries in a
// row is reported once, naming what is pending (the overdue line said 'blocker=none' for 38 h).
test("a save still pending after 60 busy-worker retries is reported once, naming the pending key (#615)", t => {
  const f = fixture();
  const put = f.storage.put;
  const busy = () => Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true });
  t.mock.method(f.storage, "put", (...args) => {
    if (args[0] === "holds") throw busy();
    return put(...args);
  });
  f.storage.fence = () => { throw busy(); };
  f.recovery.hold("task1", { lossID: "hold-loss", ownerPilotID: f.pilot.actorID }, 0);
  let nowMs = 0;
  for (let i = 0; i < 58; i++) f.recovery.tick(nowMs += 1000);
  assert.equal(f.calls.errors.length, 0, "a short busy-worker wait stays quiet");
  for (let i = 0; i < 5; i++) f.recovery.tick(nowMs += 1000);
  assert.equal(f.calls.errors.length, 1, "reported once at the streak");
  assert.match(f.calls.errors[0].message, /^CAPSULEER_SAVE_STILL_PENDING:\S+:CAPSULEER_RECORD_FLUSH_FAILED$/);
  for (let i = 0; i < 120; i++) f.recovery.tick(nowMs += 1000);
  assert.equal(f.calls.errors.length, 1, "not repeated while it stays pending");
});

// #615 follow-up (R14): the defer() branch - a pilot's own visit whose save stays pending (key pilot:<id>),
// the branch that hid #615 - reports once after 60 pending visits in a row, counted since its last landed fence.
function pendingPilot(t) {
  const f = fixture();
  f.recovery.lose(f.pilot, f.context);
  const busy = () => Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true });
  const control = { land: false };
  const put = f.storage.put;
  t.mock.method(f.storage, "put", (...args) => {
    if (args[0] === "pilots") throw busy();
    return put(...args);
  });
  f.storage.fence = () => { if (control.land) { control.land = false; return; } throw busy(); };
  return { f, control };
}

test("a pilot save still pending after 60 visits in a row is reported once through defer (#615)", t => {
  const { f } = pendingPilot(t);
  // After lose() the pilot is 'home' until readyAtMs (1000): its first visit, and first pending save, is at 1000.
  let nowMs = 1000;
  for (let i = 0; i < 59; i++, nowMs += 1000) f.recovery.tick(nowMs);
  assert.equal(f.calls.errors.length, 0, "59 pending visits stay quiet");
  f.recovery.tick(nowMs); nowMs += 1000;
  assert.equal(f.calls.errors.length, 1, "the 60th pending visit reports");
  assert.match(f.calls.errors[0].message, /^CAPSULEER_SAVE_STILL_PENDING:pilot:\S+:CAPSULEER_RECORD_FLUSH_FAILED$/);
  for (let i = 0; i < 120; i++, nowMs += 1000) f.recovery.tick(nowMs);
  assert.equal(f.calls.errors.length, 1, "once per loss, not again while it stays pending");
});

test("a landed fence restarts the pending count: 59 pending, a landed fence, 59 pending -> no report (#615)", t => {
  const { f, control } = pendingPilot(t);
  let nowMs = 1000;                    // the first visit (see the row above)
  for (let i = 0; i < 59; i++, nowMs += 1000) f.recovery.tick(nowMs);
  control.land = true;                 // this visit's fence lands; its next save is pending again (count 1)
  f.recovery.tick(nowMs); nowMs += 1000;
  for (let i = 0; i < 58; i++, nowMs += 1000) f.recovery.tick(nowMs);
  assert.equal(f.calls.errors.length, 0, "59 since the landed fence: quiet");
  f.recovery.tick(nowMs);
  assert.equal(f.calls.errors.length, 1, "the 60th pending visit since it reports");
});

// Queue row 86a (b): a boarding wait whose blocker save answers 'pending' used to
// retry at PENDING_RETRY_MS (1 s), rewriting the same row ~once a second per stuck
// pilot (3902 pending retries / 10 min observed). The cached row is flushed by the
// store queue, so the wait moves to the ordinary 60 s retry: one write per minute.
test("a pending blocker save parks the pilot on the 60 s retry, not a 1 s write loop", t => {
  const f = fixture({ stock: 0 });
  const busy = () => Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true });
  const put = f.storage.put;
  let blockerWrites = 0;
  t.mock.method(f.storage, "put", (collection, id, row, options) => {
    if (collection === "pilots" && row && row.blocker) { blockerWrites++; throw busy(); }
    return put(collection, id, row, options);
  });
  let boards = 0;
  const board = f.ports.board;
  t.mock.method(f.ports, "board", (...args) => { boards++; return board(...args); });
  f.recovery.lose(f.pilot, f.context);
  f.recovery.tick(1000);                    // the first boarding visit: EMPTY_HOME_STOCK, then a pending save
  assert.equal(blockerWrites, 1);
  const visited = boards;
  for (let i = 1; i <= 59; i++) f.recovery.tick(1000 + i * 1000);
  assert.equal(boards, visited, "no boarding visit during the 60 s wait");
  assert.equal(blockerWrites, 1, "the same blocker row is not rewritten once per second");
  f.recovery.tick(61_000);
  assert.equal(boards, visited + 1, "the next visit is the 60 s retry");
});
