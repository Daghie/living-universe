"use strict";
// PUB6 (public issue #6): a research flight stuck at empty_return re-fenced a synchronous checkpoint every pass and its
// journey visit was dropped from the scheduler (returnPending branch did not reschedule), so it never left holding.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { collectionFixture } = require("./helpers/manufacturerCollection");

const stock = [{ typeID: 10, quantity: 2 }, { typeID: 11, quantity: 3 }, { typeID: 12, quantity: 2 },
  { typeID: 20, quantity: 20 }, { typeID: 30, quantity: 20 }];

// Drives the real collection + real journeys to the first empty_return pass: the wanted cores vanish after departure.
function emptyReturn() {
  const f = collectionFixture(); f.credit(stock);
  let now = f.until(() => f.flight.missionJourney?.status === "arrived" && f.flight.manufacturerTrip?.status === "outbound", 1);
  f.flight.manufacturerTrip.datacores = [{ typeID: 999, quantity: 1 }];
  let checkpoints = 0; f.checkpoint(() => { checkpoints++; return true; });
  f.service.tick(now);
  assert.equal(f.flight.manufacturerTrip.status, "empty_return");
  assert.equal(f.flight.missionJourney.pending?.returning, true, "the return order is issued once");
  assert.equal(checkpoints, 1, "the new empty_return status is fenced durably exactly once before the order");
  f.persist();   // the end-of-tick save: the stuck state (pending.returning, journey arrived) is what a restart finds
  return { f, now, count: () => checkpoints };
}

test("R1 a stuck empty_return flight does not re-fence a checkpoint every pass (2 flights x 60 passes bounded)", () => {
  // Two flights: the fixture has one; run the stuck state twice, each over 60 passes without a journey visit (the lost-visit state).
  let total = 0;
  for (let n = 0; n < 2; n++) {
    const { f, now, count } = emptyReturn(); const before = count();
    let orders = 0; const original = f.journeys.returnHome; f.journeys.returnHome = (...args) => { orders++; return original(...args); };
    for (let pass = 1; pass <= 60; pass++) f.service.tick(now + pass * 1000);
    assert.equal(orders, 0, `the pending return order is not re-issued every pass (got ${orders})`);
    assert.equal(count() - before, 0, `60 passes with an unchanged state add no checkpoint (got ${count() - before})`);
    total += count();
  }
  assert.ok(total <= 4, `2 flights persist a bounded number of checkpoints (pinned <= 4, got ${total})`);
});

test("R1b after a restart the fence is rebuilt with exactly one checkpoint, not one per pass", () => {
  const { f, now, count } = emptyReturn();
  f.restart(now); const before = count();
  for (let pass = 1; pass <= 60; pass++) f.service.tick(now + pass * 1000);
  assert.equal(count() - before, 1, `exactly one checkpoint after restart (got ${count() - before})`);
});

test("R2 a journey visit held by returnPending reschedules itself and consumes the order once unblocked", () => {
  const { f, now } = emptyReturn();
  f.restart(now);                                   // fences cleared: blocked() is true until the collection fences again
  assert.equal(f.service.blocked(f.flight), true);
  const scheduledBefore = f.scheduled.length;
  assert.equal(f.journeys.tick({}, f.flight, now + 1000), true);
  assert.equal(f.flight.nextTransitionAtMs, now + 2000);
  assert.equal(f.scheduled.length, scheduledBefore + 1, "the held visit is queued again");
  assert.equal(f.flight.missionJourney.status, "arrived", "still held while blocked");
  f.service.tick(now + 2000);                       // fence rebuilt
  assert.equal(f.service.blocked(f.flight), false);
  f.journeys.tick({}, f.flight, now + 3000);
  assert.equal(f.flight.missionJourney.status, "returning", "pending order consumed");
});

// Scheduler model of the runtime: a flight is visited only while queued; a visit that returns true without a schedule drops it.
function simulate(f, now, { journeyFirst = true, passes = 200 } = {}) {
  let queued = true; const seen = f.scheduled.length; let seenAt = seen;
  for (let pass = 0; pass < passes && !f.flight.lastManufacturerTrip; pass++, now += 1000) {
    const visit = () => { if (queued && f.flight.missionJourney && now >= (Number(f.flight.nextTransitionAtMs) || 0)) {
      queued = false; f.journeys.tick({}, f.flight, now);
      if (f.scheduled.length > seenAt) { queued = true; seenAt = f.scheduled.length; } } };
    if (journeyFirst) { visit(); f.service.tick(now); } else { f.service.tick(now); visit(); }
    if (!f.flight.missionJourney && f.flight.manufacturerTrip) queued = true;   // docked return: collection/idle path owns it
    if (f.flight.missionJourney && f.flight.missionJourney.status === "returning") queued = true;  // returning legs reschedule via the journey's own timers
  }
  return now;
}

test("R3/R4 a visit that lands on an absent/refused fence is not lost: the trip finishes 'empty' (scheduler model)", () => {
  for (const journeyFirst of [true, false]) {
    const { f, now } = emptyReturn();
    f.restart(now);
    let refused = 3; let checkpoints = 0;
    f.checkpoint(() => { checkpoints++; return refused-- <= 0; });   // the first fences are refused by the budget
    simulate(f, now + 1000, { journeyFirst });
    assert.equal(f.flight.lastManufacturerTrip?.status, "empty", `journeyFirst=${journeyFirst}: ${JSON.stringify(f.flight.manufacturerTrip)} ${JSON.stringify(f.flight.missionJourney)}`);
    assert.ok(checkpoints <= 5, `bounded checkpoints (got ${checkpoints})`);
  }
});

test("R5 cargo statuses and the unfenced empty_return stay blocked; a fenced empty_return is not", () => {
  const { f, now } = emptyReturn();
  assert.equal(f.service.blocked(f.flight), false, "fenced empty_return");
  for (const status of ["planned", "loading", "delivering"]) {
    const saved = f.flight.manufacturerTrip.status; f.flight.manufacturerTrip.status = status;
    assert.equal(f.service.blocked(f.flight), true, `${status} blocked even when fenced`);
    f.flight.manufacturerTrip.status = saved;
  }
  f.restart(now);
  assert.equal(f.service.blocked(f.flight), true, "unfenced after a restart");
});

test("self-heal: a saved world with a stuck empty_return flight returns home after restart", () => {
  const { f, now } = emptyReturn();
  // persisted stuck state: pending order set, flight not queued; boot reschedules from nextTransitionAtMs
  f.restart(now);
  simulate(f, now + 1000, { journeyFirst: true });
  assert.equal(f.flight.lastManufacturerTrip?.status, "empty");
  assert.equal(f.flight.manufacturerTrip, undefined, "trip row closed");
});
