"use strict";

// #272 b20 commit 3 (SPEC-b20-272-retirement-fence, LU Perf scope ruling option A,
// IPL A1-A5): the ports LUR lends its synchronous checkpoint to share a per-tick
// budget (LU Perf FINAL ruling, IPL K1/K2). Per tick at most two (port, flight)
// chains: the first-come token and the oldest ticket. A chain gets every
// checkpoint it asks for that tick (a two-checkpoint step finishes); any other
// key is refused quietly (false, nothing flushed), its port gets a ticket and
// retries on a later pass. Tickets reserve nothing and are never dropped.
// Exempt callers and anything outside a pass are never refused.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCheckpointBudget } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");

// The busy worker of helpers/retirementFenceBurst.js, reduced to time: a sync
// checkpoint waits the rest of the batch in flight, then the worker is free.
function busyPersist({ holdMs = 2_000, costMs = 50 } = {}) {
  let nowMs = 0, busyUntilMs = 0;
  const ticks = [];
  let current = null;
  return {
    persist() {
      current.sync += 1;
      current.blockedMs += Math.max(0, busyUntilMs - nowMs) + costMs;
      busyUntilMs = nowMs;
      return true;
    },
    begin(atMs) {
      nowMs = atMs;
      if (nowMs >= busyUntilMs) busyUntilMs = nowMs + holdMs;
      current = { sync: 0, blockedMs: 0, holders: new Set() };
      ticks.push(current);
      return current;
    },
    ticks,
  };
}

function logSink() {
  const lines = [];
  return { lines, info: line => lines.push(String(line)), warn: line => lines.push(String(line)) };
}

// A port step that needs two checkpoints in one call (haulerMoveup complete,
// refit projection + clear, collection fence + finish, journey project + complete).
function twoCheckpointStep(budget, port, flightID, nowMs, onCheckpoint) {
  budget.note(port, flightID);
  if (!budget.checkpoint(port, nowMs)) return false;
  onCheckpoint?.(port, flightID);
  budget.note(port, flightID);
  if (!budget.checkpoint(port, nowMs)) return false;
  onCheckpoint?.(port, flightID);
  return true;
}

test("P1 20 sheltering wings behind a held worker: <= 2 port chains per tick, no livelock", () => {
  const worker = busyPersist({ holdMs: 2_000 });
  const log = logSink();
  const budget = createCheckpointBudget({ persist: () => worker.persist(), log });
  const pending = new Set(Array.from({ length: 20 }, (_, index) => `wing-${index + 1}`));
  const done = new Map();
  let tick = 0;
  while (pending.size > 0 && tick < 40) {
    tick += 1;
    const current = worker.begin(tick * 1_000);
    budget.beginTick();
    for (const flightID of [...pending]) {
      const finished = twoCheckpointStep(budget, "miningSiteFence", flightID, tick * 1_000,
        (_port, id) => current.holders.add(id));
      if (finished) { pending.delete(flightID); done.set(flightID, (done.get(flightID) || 0) + 1); }
    }
    budget.endTick();
  }
  assert.equal(pending.size, 0, "the burst drains (<= 40 ticks)");
  assert.ok(tick <= 40);
  for (const current of worker.ticks) {
    assert.ok(current.holders.size <= 2, "<= 2 non-exempt chains per tick (token + one ticket)");
    assert.ok(current.sync <= 4, "<= 4 sync checkpoints per tick");
    assert.ok(current.blockedMs <= 2_000 + 500, `blocked per tick <= one worker batch + 0.5 s (${current.blockedMs})`);
  }
  assert.ok([...done.values()].every(count => count === 1), "every step finished exactly once");
});

test("P2 a refused checkpoint flushes nothing and the retry reaches the same end state", () => {
  let flushes = 0;
  const budget = createCheckpointBudget({ persist: () => { flushes += 1; return true; }, log: logSink() });
  budget.beginTick();
  assert.equal(twoCheckpointStep(budget, "collections", "trip-0", 1), true, "the token");
  budget.note("journeyRecovery", "journey-0");
  assert.equal(budget.checkpoint("journeyRecovery", 1), false, "no ticket yet: refused, ticket given");
  budget.endTick();
  budget.beginTick();
  assert.equal(twoCheckpointStep(budget, "haulerMoveup", "flight-a", 2), true, "the token");
  assert.equal(twoCheckpointStep(budget, "journeyRecovery", "journey-0", 2), true, "the oldest ticket");
  const before = flushes;
  assert.equal(twoCheckpointStep(budget, "haulerMoveup", "flight-b", 2), false, "a third chain is refused");
  assert.equal(flushes, before, "a refusal flushes nothing");
  assert.equal(budget.isBudgetRefusal("haulerMoveup"), true);
  budget.endTick();
  budget.beginTick();
  assert.equal(twoCheckpointStep(budget, "haulerMoveup", "flight-b", 3), true, "the retry finishes next tick");
  assert.equal(budget.isBudgetRefusal("haulerMoveup"), false);
  budget.endTick();
  assert.equal(flushes, before + 2);
});

test("P3 refusals are quiet: at most one budget line per tick", () => {
  const log = logSink();
  const budget = createCheckpointBudget({ persist: () => true, log });
  for (let tick = 1; tick <= 5; tick += 1) {
    budget.beginTick();
    for (let index = 0; index < 30; index += 1) {
      budget.note("shipFetchTravel", `capsule-${index}`);
      budget.checkpoint("shipFetchTravel", tick);
    }
    budget.endTick();
  }
  assert.equal(log.lines.length, 1, `one aggregated line per 10 s (${log.lines.length})`);
  assert.ok(log.lines.every(line => line.includes("checkpoint budget")));
});

test("P4 fairness: two every-tick ports each get the token at least every 2nd tick", () => {
  const budget = createCheckpointBudget({ persist: () => true, log: logSink() });
  const wins = { upgrades: [], collections: [] };
  for (let tick = 1; tick <= 12; tick += 1) {
    budget.beginTick();
    // Same call order every tick: without fairness the first port always wins.
    for (const port of ["upgrades", "collections"]) {
      budget.note(port, `${port}-flight`);
      if (budget.checkpoint(port, tick)) wins[port].push(tick);
    }
    budget.endTick();
  }
  for (const [port, ticks] of Object.entries(wins)) {
    for (let index = 1; index < ticks.length; index += 1) {
      assert.ok(ticks[index] - ticks[index - 1] <= 2, `${port} waits at most one tick (${ticks})`);
    }
    assert.ok(ticks.length >= 6, `${port} succeeds every 2nd tick`);
  }
});

test("P4 a fetch wave behind 20 sheltering wings still departs within N ticks", () => {
  const budget = createCheckpointBudget({ persist: () => true, log: logSink() });
  let departedAt = 0;
  for (let tick = 1; tick <= 8 && !departedAt; tick += 1) {
    budget.beginTick();
    for (let index = 1; index <= 20; index += 1) twoCheckpointStep(budget, "miningSiteFence", `wing-${index}`, tick);
    budget.note("shipFetchTravel", "capsule-1");
    if (budget.checkpoint("shipFetchTravel", tick)) departedAt = tick;
    budget.endTick();
  }
  assert.ok(departedAt > 0 && departedAt <= 3, `the fetch departs (tick ${departedAt})`);
});

test("A1 exempt callers and calls outside a pass are never refused and take no token", () => {
  let flushes = 0;
  const budget = createCheckpointBudget({ persist: () => { flushes += 1; return true; }, log: logSink() });
  budget.note("haulerMoveup", "boot-flight");
  assert.equal(budget.checkpoint("haulerMoveup", 0), true, "outside a pass (boot, events) = sync as today");
  budget.beginTick();
  assert.equal(budget.exempt(() => {
    budget.note("miningRefits", "genesis-flight");
    return budget.checkpoint("miningRefits", 1) && budget.checkpoint("miningRefits", 1);
  }), true, "an exempt scope is never refused");
  budget.note("haulerMoveup", "flight-a");
  assert.equal(budget.checkpoint("haulerMoveup", 1), true, "and took no token");
  budget.endTick();
  assert.equal(flushes, 4);
});

test("A2/A3 tickets: one per port, oldest first, never dropped, no reservation, no carry-over", () => {
  const budget = createCheckpointBudget({ persist: () => true, log: logSink() });
  budget.beginTick();
  budget.note("collections", "trip-1");
  assert.equal(budget.checkpoint("collections", 1), true, "the token");
  for (let index = 0; index < 100; index += 1) {
    budget.note("journeyRecovery", `journey-${index}`);
    budget.checkpoint("journeyRecovery", 1);
  }
  budget.note("shipFetchTravel", "capsule-1");
  assert.equal(budget.checkpoint("shipFetchTravel", 1), false);
  assert.equal(budget.ticketCount(), 2, "one ticket per port, bounded by the port count");
  budget.endTick();
  // The oldest ticket's port stays away: nothing is reserved, the token is first-come.
  for (let tick = 2; tick <= 40; tick += 1) {
    budget.beginTick();
    budget.note("collections", "trip-1");
    assert.equal(budget.checkpoint("collections", tick), true, "no reservation while a ticket's port is away");
    budget.note("shipFetchTravel", "capsule-1");
    assert.equal(budget.checkpoint("shipFetchTravel", tick), false, "only the oldest ticket redeems");
    budget.endTick();
  }
  assert.equal(budget.ticketCount(), 2, "a ticket is never dropped");
  budget.beginTick();
  budget.note("collections", "trip-1");
  assert.equal(budget.checkpoint("collections", 41), true);
  budget.note("journeyRecovery", "journey-7");
  assert.equal(budget.checkpoint("journeyRecovery", 41), true, "the oldest ticket redeems when its port returns");
  budget.endTick();
  budget.beginTick();
  budget.note("collections", "trip-1");
  assert.equal(budget.checkpoint("collections", 42), true);
  budget.note("shipFetchTravel", "capsule-1");
  assert.equal(budget.checkpoint("shipFetchTravel", 42), true, "then the next ticket");
  budget.endTick();
  assert.equal(budget.ticketCount(), 0);
});

for (const [port, cadence] of [["miningSiteFence", 15], ["wingTacklerRefit", 60]]) test(`P5 a ${cadence} s retry port (${port}) succeeds by its 2nd attempt next to an every-tick port`, () => {
  const budget = createCheckpointBudget({ persist: () => true, log: logSink() });
  let wingRefusedAt = 0, wingMovedAt = 0, attempts = 0;
  for (let tick = 1; tick <= 3 * cadence && !wingMovedAt; tick += 1) {
    budget.beginTick();
    // The every-tick port always asks first in the pass.
    budget.note("collections", "trip-1");
    budget.checkpoint("collections", tick);
    // The slow port asks on tick 1, then only on its retry cadence.
    if (tick === 1 || (wingRefusedAt && tick === wingRefusedAt + cadence)) {
      attempts += 1;
      budget.note(port, "wing-1");
      if (budget.checkpoint(port, tick)) wingMovedAt = tick;
      else wingRefusedAt = tick;
    }
    budget.endTick();
  }
  assert.ok(wingMovedAt > 0, "the slow port moves on");
  assert.ok(attempts <= 2, `by its 2nd attempt (${attempts}, tick ${wingMovedAt})`);
});

test("P1 count: sync checkpoints per port, exempt ports included, in the one budget line", () => {
  const log = logSink();
  const budget = createCheckpointBudget({ persist: () => true, log });
  budget.beginTick();
  for (let index = 0; index < 3; index += 1) {
    budget.note("miningRefits", `wing-${index}`);
    assert.equal(budget.checkpoint("miningRefits", 1, { exempt: true }), true, "an exempt port is never refused");
  }
  for (let index = 0; index < 4; index += 1) twoCheckpointStep(budget, "miningSiteFence", `wing-${index}`, 1);
  budget.endTick();
  assert.equal(log.lines.length, 1);
  assert.match(log.lines[0], /miningRefits\(exempt\)=3/);
  assert.match(log.lines[0], /miningSiteFence=4/, "token chain + ticket chain");
  const totals = budget.counts();
  assert.equal(totals.miningRefits.exempt, 3);
  assert.equal(totals.miningSiteFence.sync, 4);
  assert.equal(totals.miningSiteFence.refused, 2);
});

// IPL 18cdfc64 + LU Mining a4095334: an oldest ticket whose port has gone quiet
// (a tackler refit waits for its next docked hold, a fetch ended, a wing was
// lost) must not block the tickets behind it. A ticket is active while its port
// asked within the last 10 s; the oldest ACTIVE ticket redeems. Never dropped.
function idleHeadBurst({ cadence, port, maxTicks }) {
  const budget = createCheckpointBudget({ persist: () => true, log: logSink() });
  let lastAsk = 0, attempts = 0, passedAt = 0;
  for (let tick = 1; tick <= maxTicks && !passedAt; tick += 1) {
    const nowMs = tick * 1_000;
    budget.beginTick(nowMs);
    budget.note("collections", "trip-1");
    budget.checkpoint("collections", nowMs); // always first, every pass
    if (tick === 1) {
      budget.note("wingTacklerRefit", "wing-t");
      assert.equal(budget.checkpoint("wingTacklerRefit", nowMs), false, "the oldest ticket, then silent");
    }
    if (tick === 1 || tick - lastAsk >= cadence) {
      attempts += 1;
      lastAsk = tick;
      budget.note(port, "late-1");
      if (budget.checkpoint(port, nowMs)) passedAt = tick;
    }
    budget.endTick();
  }
  assert.equal(budget.ticketCount(), 1, "the idle ticket is never dropped");
  return { passedAt, attempts };
}

test("P6 an idle oldest ticket does not block a ticketed fetch that loses first-come every pass", () => {
  const { passedAt } = idleHeadBurst({ cadence: 1, port: "shipFetchTravel", maxTicks: 40 });
  assert.ok(passedAt > 0 && passedAt <= 31, `the fetch passes within 31 passes (${passedAt})`);
});

test("P6 an idle oldest ticket does not cost a 15 s wing its 2nd attempt", () => {
  const { passedAt, attempts } = idleHeadBurst({ cadence: 15, port: "miningSiteFence", maxTicks: 60 });
  assert.ok(passedAt > 0, "the wing moves on");
  assert.ok(attempts <= 2, `by its 2nd attempt (${attempts}, tick ${passedAt})`);
});
