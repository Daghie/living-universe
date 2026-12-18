"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGroupRecovery, hasRequiredCrew } = require("../src/_secondary/capsuleerRecovery/groups");
const { HOUR_MS } = require("../src/_secondary/capsuleerRecovery");

function fixture() {
  const records = {}, flight = { flightID: "group", currentSystemID: 9 };
  let crew = [{ role: "hauler", stockDrawn: true }], fallback = { stationID: 100, systemID: 1 }, arrived = false;
  let failure = "", groups;
  const receipts = new Set(), calls = { cancel: 0, finish: 0, resume: 0, flightReads: 0, fallback: [] };
  const d = { storage: { list: () => structuredClone(records), put: (_c, id, row) => {
    if (failure === `write:${row.phase}`) { failure = ""; throw Error("interrupted write"); }
    records[id] = structuredClone(row); return structuredClone(row);
  } }, key: f => f.flightID,
  flight: () => { calls.flightReads++; return flight; }, crew: () => crew,
  requirements: () => ({ hauler: 1, escort: 1 }), task: () => ({ freightJobID: "shipment" }),
  home: () => ({ stationID: 200, systemID: 2 }), project: (_f, row) => { flight.recovery = row.phase; },
  fallback: (_f, max) => { calls.fallback.push(max); return fallback; },
  travel: () => ({ success: true, arrived, nextWakeAtMs: 1000 }), dock: () => true,
  resume: () => { calls.resume++; return true; },
  cancel: (_f, row) => { if (!receipts.has(`cancel:${row.id}`)) { receipts.add(`cancel:${row.id}`); calls.cancel++; }
    if (failure === "cancel") { failure = ""; return false; } return true; },
  returnHome: () => ({ success: true, arrived }),
  finish: (_f, row) => { if (!receipts.has(`return:${row.id}`)) { receipts.add(`return:${row.id}`); calls.finish++; }
    if (failure === "finish") { failure = ""; return false; } return true; },
  };
  const restart = () => { groups = createGroupRecovery(d); groups.load(); };
  restart();
  return { flight, records, calls, d, get groups() { return groups; }, restart,
    lose: () => groups.casualty(flight, { lossID: "death" }, 0),
    crew: value => { crew = value; }, arrive: () => { arrived = true; },
    fallback: value => { fallback = value; }, fail: value => { failure = value; } };
}

test("a busy group checkpoint retries the frozen arrival without docking twice", () => {
  const f = fixture(), put = f.d.storage.put;
  let busy = true, docks = 0;
  f.d.dock = () => { docks++; return true; };
  f.d.storage.put = (collection, id, row) => {
    const saved = put(collection, id, row);
    if (busy && row.phase === "waiting") throw Object.assign(Error("busy"), { pending: true });
    return saved;
  };
  f.lose(); f.arrive();
  f.groups.tick(100);
  assert.equal(f.records.group.phase, "waiting", "no stale blocker overwrites the staged phase");
  assert.equal(f.flight.recovery, "fallback");
  busy = false;
  f.groups.tick(1100);
  assert.equal(f.flight.recovery, "waiting");
  assert.equal(f.groups.get(f.flight).dockedAtMs, 100);
  assert.equal(docks, 1);
});

test("survivors must satisfy actual crew and cover; fits elsewhere are not reinforcement", () => {
  const pilots = [{ role: "hauler", stockDrawn: true }, { role: "escort", stockDrawn: true }];
  assert.equal(hasRequiredCrew({ hauler: 1, escort: 1 }, pilots), true);
  for (const field of ["capsuleerRecovery", "capsuleerDetached", "pendingIceDestruction"]) {
    assert.equal(hasRequiredCrew({ hauler: 1, escort: 1 }, [pilots[0], { ...pilots[1], [field]: {} }]), false);
  }
  assert.equal(hasRequiredCrew({ hauler: 2 }, pilots), false);
  const f = fixture(); f.crew(pilots); assert.equal(f.lose(), null); assert.equal(f.groups.status().queued, 0);
});
test("fallback is bounded to five jumps, then docks and starts a full hour", () => {
  const f = fixture(); f.lose(); f.groups.tick(0);
  assert.deepEqual(f.calls.fallback, [5]); assert.equal(f.groups.get(f.flight).phase, "fallback");
  f.arrive(); f.groups.tick(1000); const row = f.groups.get(f.flight);
  assert.equal(row.phase, "waiting"); assert.equal(row.cancelAtMs, HOUR_MS + 1000);
  f.groups.tick(HOUR_MS); assert.equal(f.calls.cancel, 0);
  f.groups.tick(HOUR_MS + 1000); assert.equal(f.calls.cancel, 1); assert.equal(f.calls.finish, 1);
  assert.equal(f.groups.get(f.flight).outcome, "cancelled");
});
test("reinforced crews resume the saved original task without cancellation", () => {
  const f = fixture(); f.arrive(); f.lose(); f.groups.tick(0);
  f.crew([{ role: "hauler", stockDrawn: true }, { role: "escort", stockDrawn: true }]);
  f.groups.wake(f.flight, 100); f.groups.tick(100);
  assert.equal(f.calls.resume, 1); assert.equal(f.calls.cancel, 0);
  assert.equal(f.groups.get(f.flight).outcome, "reinforced");
});
test("repeated casualties and restart preserve the original wait deadline", () => {
  const f = fixture(); f.arrive(); f.lose(); f.groups.tick(0); f.restart();
  f.groups.casualty(f.flight, { lossID: "second" }, 10_000);
  assert.equal(f.groups.get(f.flight).cancelAtMs, HOUR_MS);
  f.groups.tick(HOUR_MS); f.restart(); f.groups.tick(HOUR_MS * 2);
  assert.equal(f.calls.cancel, 1); assert.equal(f.calls.finish, 1);
});
for (const point of ["cancel", "finish", "write:returning", "write:complete"]) {
  test(`interrupted ${point} adopts cancellation and custody return receipts once`, () => {
    const f = fixture(); f.arrive(); f.lose(); f.groups.tick(0); f.fail(point); f.groups.tick(HOUR_MS);
    f.restart(); f.groups.tick(HOUR_MS + 60_000);
    assert.equal(f.groups.get(f.flight).phase, "complete");
    assert.equal(f.calls.cancel, 1); assert.equal(f.calls.finish, 1);
  });
}
test("R1 no station within five jumps cancels and starts home without a teleport", () => {
  const f = fixture(); f.fallback(null); f.lose(); f.groups.tick(0);
  assert.equal(f.groups.get(f.flight).phase, "returning");
  assert.equal(f.groups.get(f.flight).blocker, null);
  assert.equal(f.flight.currentSystemID, 9); assert.equal(f.calls.cancel, 1);
  assert.deepEqual(f.calls.fallback, [5]);
});
test("R2 no-station cancellation finishes once after the flight arrives home", () => {
  const f = fixture(); f.fallback(null); f.lose(); f.groups.tick(0);
  f.arrive(); f.groups.tick(1000);
  assert.equal(f.groups.get(f.flight).phase, "complete");
  assert.equal(f.groups.get(f.flight).outcome, "cancelled");
  assert.equal(f.calls.finish, 1);
  f.groups.tick(HOUR_MS * 2);
  assert.equal(f.calls.cancel, 1); assert.equal(f.calls.finish, 1);
  assert.deepEqual(f.calls.fallback, [5]);
});
test("R3 a saved fallback with the old no-station blocker cancels on its first visit", () => {
  const f = fixture(); f.fallback(null); f.lose();
  f.records.group.blocker = "CAPSULEER_NO_STATION_WITHIN_FIVE_JUMPS";
  f.records.group.nextWakeAtMs = 60_000; f.restart(); f.groups.tick(60_000);
  assert.equal(f.groups.get(f.flight).phase, "returning");
  assert.equal(f.groups.get(f.flight).blocker, null);
  assert.equal(f.calls.cancel, 1); assert.deepEqual(f.calls.fallback, [5]);
  assert.equal(f.flight.currentSystemID, 9);
});
test("R6 isBlocked reflects the last visit, including success and unknown flights", () => {
  const f = fixture(); f.lose();
  const travel = f.d.travel; f.d.travel = () => { throw Error("ROUTE_REFUSED"); };
  f.groups.tick(0);
  assert.equal(f.groups.isBlocked(f.flight), true);
  f.d.travel = travel; f.groups.tick(60_000);
  assert.equal(f.groups.isBlocked(f.flight), false);
  assert.equal(f.groups.isBlocked({ flightID: "unknown" }), false);
});
test("11,000 sleeping groups do not add reads to a due group's work", () => {
  const f = fixture();
  for (let i = 0; i < 11_000; i++) f.records[`sleep:${i}`] = { id: `sleep:${i}`, version: 1,
    phase: "waiting", nextWakeAtMs: HOUR_MS * 24 };
  f.restart(); f.lose(); const before = f.calls.flightReads;
  f.groups.tick(0, { limit: 1 });
  assert.equal(f.calls.flightReads - before, 1); assert.equal(f.groups.status().dueVisits, 1);
  assert.equal(f.calls.fallback.length, 1);
});

// The one-hour resume limit: a group that cannot get back to its job is cancelled and flies home.
function resuming(f, resume) {
  f.arrive(); f.lose(); f.groups.tick(0);
  f.crew([{ role: "hauler", stockDrawn: true }, { role: "escort", stockDrawn: true }]);
  f.d.resume = resume; f.groups.wake(f.flight, 100);
}
test("a trip back to the route is a normal wait on the travel result's wake time, not an error", () => {
  const f = fixture(), errors = []; f.d.error = e => errors.push(e);
  let steps = 0; resuming(f, () => ++steps < 4 ? { waiting: true, nextWakeAtMs: 100 + steps * 2000 } : true);
  f.groups.tick(100); let row = f.groups.get(f.flight);
  assert.deepEqual([row.phase, row.blocker, row.nextWakeAtMs], ["resuming", null, 2100]);
  f.groups.tick(2100); f.groups.tick(4100); f.groups.tick(6100);
  assert.deepEqual([f.groups.get(f.flight).outcome, steps, errors.length], ["reinforced", 4, 0]);
});
test("a permanent refusal cancels after one hour and the group flies home", () => {
  const f = fixture(), notes = []; f.d.resumeRefusal = () => "route_missing"; f.d.resumeLimit = (_f, r, reason) => notes.push(reason);
  resuming(f, () => false);
  for (let t = 100; t < HOUR_MS + 100; t += 60_000) f.groups.tick(t);
  assert.equal(f.groups.get(f.flight).phase, "resuming"); assert.equal(f.calls.cancel, 0);
  f.groups.tick(HOUR_MS + 100); f.groups.tick(HOUR_MS + 100);
  const row = f.groups.get(f.flight);
  assert.deepEqual([row.phase, row.outcome, f.calls.cancel, f.calls.finish, notes], ["complete", "cancelled", 1, 1, ["route_missing"]]);
});
test("a resume that succeeds in the last moment is reinforced, never cancelled", () => {
  const f = fixture(); resuming(f, (_f, _r, now) => now >= HOUR_MS + 100);
  f.groups.tick(100); f.groups.tick(HOUR_MS + 100);
  assert.deepEqual([f.groups.get(f.flight).outcome, f.calls.cancel], ["reinforced", 0]);
});
test("a saved resuming row without a deadline gets one hour from its first visit, not an instant cancel", () => {
  const f = fixture(); resuming(f, () => false); f.groups.tick(100);
  delete f.records[Object.keys(f.records)[0]].resumeDeadlineAtMs; f.restart();
  const late = 5 * HOUR_MS; f.groups.wake(f.flight, late); f.groups.tick(late);
  assert.equal(f.calls.cancel, 0); assert.equal(f.groups.get(f.flight).resumeDeadlineAtMs, late + HOUR_MS);
  f.groups.tick(late + 60_000); assert.equal(f.calls.cancel, 0);
  f.groups.tick(late + HOUR_MS); f.groups.tick(late + HOUR_MS);
  assert.deepEqual([f.calls.cancel, f.groups.get(f.flight).outcome], [1, "cancelled"]);
});
test("a restart in the middle of a resume-limit cancellation finishes it once", () => {
  const f = fixture(); resuming(f, () => false); f.groups.tick(100);
  f.fail("cancel"); f.groups.tick(HOUR_MS + 100); assert.equal(f.groups.get(f.flight).phase, "cancelling");
  f.restart(); f.fail("write:complete"); f.groups.tick(HOUR_MS + 200_000);
  f.restart(); f.groups.tick(HOUR_MS + 400_000);
  assert.deepEqual([f.groups.get(f.flight).outcome, f.calls.cancel, f.calls.finish], ["cancelled", 1, 1]);
});

test("a casualty keeps the direct save when the bounded fence would be pending", () => {
  const f = fixture(), put = f.d.storage.put;
  let bounded = 0;
  f.d.storage.put = (collection, id, row, options) => {
    if (options?.bounded === true) { bounded++; throw Object.assign(Error("CAPSULEER_RECORD_FLUSH_FAILED"), { pending: true }); }
    return put(collection, id, row);
  };
  let row;
  assert.doesNotThrow(() => { row = f.lose(); }, "no retry path: the caller never sees a pending throw");
  assert.equal(row.phase, "fallback");
  assert.equal(f.records.group.phase, "fallback");
  assert.equal(f.flight.recovery, "fallback", "the row is projected onto the flight");
  assert.equal(bounded, 0, "casualty never uses the bounded fence");
});
