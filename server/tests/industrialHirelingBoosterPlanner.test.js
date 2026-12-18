"use strict";
require("./helpers/testEnv")();

// Where a hired mining crew's booster parks (industrialHirelingBoosterPlanner):
// pure planning over rocks, miners and boosters, with no scene and no clock.

const test = require("node:test");
const assert = require("node:assert/strict");
const { PLANNER, planBoosters, reachForHull, rockReach } = require("../src/services/industrialHirelings/industrialHirelingBoosterPlanner");

const at = (x, y = 0, z = 0) => ({ x, y, z });
const rock = (id, x, ore = 1000, y = 0) => ({ id, position: at(x, y), ore });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const ORCA = reachForHull("Orca");
const PORPOISE = reachForHull("Porpoise");
const RORQUAL = reachForHull("Rorqual");

test("reach by hull: Orca and Rorqual further than a Porpoise, other hulls none", () => {
  assert.ok(ORCA > PORPOISE && PORPOISE > 0);
  assert.equal(RORQUAL, ORCA);
  assert.equal(reachForHull("Hulk"), 0);
  assert.ok(rockReach(PORPOISE) > 0, "a Porpoise still covers some rocks after the miners' standoff");
});

test("no boosters: no plan, and nothing steered", () => {
  const plan = planBoosters({ rocks: [rock(1, 0)], miners: [{ id: 10, position: at(0) }], boosters: [], nowMs: 0 });
  assert.deepEqual(plan.boosters, []);
  assert.deepEqual(plan.steer, []);
});

test("no rocks: the booster stays where it is", () => {
  const plan = planBoosters({ rocks: [], miners: [], boosters: [{ id: 1, position: at(500), reach: ORCA }], nowMs: 0 });
  assert.equal(plan.boosters.length, 1);
  assert.equal(plan.boosters[0].move, false);
  assert.equal(plan.boosters[0].anchor, null);
});

test("single cluster: parks at the ore-weighted centre and never moves again", () => {
  const rocks = [rock(1, 0, 3000), rock(2, 6000, 1000), rock(3, 3000, 0)];
  const first = planBoosters({ rocks, miners: [], boosters: [{ id: 1, position: at(-20000), reach: ORCA }], nowMs: 0 });
  assert.equal(first.boosters[0].move, true);
  assert.equal(first.boosters[0].anchor.x, 1500, "weighted by ore; the empty rock does not count");
  // Most of the ore mined out, long after: still no move.
  const later = planBoosters({
    rocks: [rock(2, 6000, 10)],
    miners: [],
    boosters: [{ id: 1, position: at(1500), reach: ORCA }],
    state: first.state,
    nowMs: 3 * 60 * 60_000,
  });
  assert.equal(later.boosters[0].move, false);
  assert.equal(later.boosters[0].reason, "settled");
});

test("wide belt: the booster takes the richest cluster, in reach of every rock of it", () => {
  const radius = rockReach(PORPOISE);
  const west = [rock(1, -40000, 500), rock(2, -39000, 500)];
  const east = [rock(3, 40000, 2000), rock(4, 41000, 2000), rock(5, 42000, 2000)];
  const plan = planBoosters({ rocks: [...west, ...east], miners: [], boosters: [{ id: 1, position: at(0), reach: PORPOISE }], nowMs: 0 });
  const { anchor, move } = plan.boosters[0];
  assert.equal(move, true);
  for (const r of east) assert.ok(dist(anchor, r.position) <= radius, `rock ${r.id} in reach`);
});

test("wide belt: miners already working a cluster tip an even choice towards them", () => {
  const rocks = [rock(1, -40000), rock(2, 40000)];
  const miners = [{ id: 10, position: at(44000) }, { id: 11, position: at(36000) }];
  const plan = planBoosters({ rocks, miners, boosters: [{ id: 1, position: at(0), reach: ORCA }], nowMs: 0 });
  assert.ok(plan.boosters[0].anchor.x > 0);
});

test("depletion: holds while ore in reach lasts, moves on once it falls below the threshold", () => {
  const near = [rock(1, 0, 1000), rock(2, 2000, 1000)];
  const far = [rock(3, 80000, 600), rock(4, 81000, 600)];
  const booster = (x) => [{ id: 1, position: at(x), reach: PORPOISE }];
  // The near cluster is the richer one at first, and the miners are there.
  const miners = [{ id: 10, position: at(1000) }];
  const first = planBoosters({ rocks: [...near, ...far], miners, boosters: booster(0), nowMs: 0 });
  const home = first.boosters[0].anchor;
  assert.ok(dist(home, at(1000)) < rockReach(PORPOISE));
  // Half the ore gone: hold.
  const half = planBoosters({ rocks: [rock(1, 0, 500), rock(2, 2000, 500), ...far], miners, boosters: booster(home.x), state: first.state, nowMs: PLANNER.MIN_DWELL_MS + 1 });
  assert.equal(half.boosters[0].move, false);
  assert.equal(half.boosters[0].reason, "holding");
  // Below a quarter: plan the next point and go.
  const low = planBoosters({ rocks: [rock(1, 0, 200), ...far], miners, boosters: booster(home.x), state: half.state, nowMs: PLANNER.MIN_DWELL_MS + 2 });
  assert.equal(low.boosters[0].move, true);
  assert.ok(low.boosters[0].anchor.x > 70000, "on to the far cluster");
});

test("hysteresis: no move inside the minimum dwell while ore remains, and none for a short hop", () => {
  const rocks = [rock(1, 0, 1000), rock(2, 50000, 1000)];
  const first = planBoosters({ rocks, miners: [], boosters: [{ id: 1, position: at(0), reach: PORPOISE }], nowMs: 0 });
  const anchor = first.boosters[0].anchor;
  // Nearly mined out a minute later: still dwelling.
  const early = planBoosters({
    rocks: [rock(1, anchor.x, 10), rock(2, 50000, 1000)],
    miners: [],
    boosters: [{ id: 1, position: anchor, reach: PORPOISE }],
    state: first.state,
    nowMs: 60_000,
  });
  assert.equal(early.boosters[0].move, false);
  // Repeated passes with nothing changed: no orders, no drift.
  let state = first.state;
  for (let i = 1; i <= 20; i += 1) {
    const again = planBoosters({ rocks, miners: [], boosters: [{ id: 1, position: anchor, reach: PORPOISE }], state, nowMs: i * 10_000 });
    assert.equal(again.boosters[0].move, false, `pass ${i}`);
    assert.deepEqual(again.boosters[0].anchor, anchor);
    state = again.state;
  }
  // Depleted, but the best new point is a short hop away: stay.
  const hop = planBoosters({
    rocks: [rock(3, anchor.x + 1000, 5000)],
    miners: [],
    boosters: [{ id: 1, position: anchor, reach: PORPOISE }],
    state: { boosters: { 1: { ...first.state.boosters[1], oreAtAnchor: 1e9 } } },
    nowMs: PLANNER.MIN_DWELL_MS * 2,
  });
  assert.equal(hop.boosters[0].move, false);
  assert.equal(hop.boosters[0].reason, "too_close");
});

test("two boosters: the longer reach takes the richest cluster, the other covers a different one", () => {
  const a = [rock(1, 0, 5000), rock(2, 1000, 5000)];
  const b = [rock(3, 90000, 2000), rock(4, 91000, 2000)];
  const plan = planBoosters({
    rocks: [...a, ...b],
    miners: [],
    boosters: [{ id: 2, position: at(45000), reach: ORCA }, { id: 1, position: at(45000), reach: RORQUAL + 1000 }],
    nowMs: 0,
  });
  const byID = new Map(plan.boosters.map((x) => [x.id, x.anchor]));
  assert.ok(dist(byID.get(1), at(500)) < rockReach(RORQUAL), "Rorqual on the richer cluster");
  assert.ok(dist(byID.get(2), at(90500)) < rockReach(ORCA), "Orca on the other");
});

test("two boosters, one small field: both park by it, apart from each other", () => {
  const rocks = [rock(1, 0), rock(2, 2000)];
  const plan = planBoosters({
    rocks,
    miners: [],
    boosters: [{ id: 1, position: at(-30000), reach: RORQUAL }, { id: 2, position: at(-30000), reach: ORCA }],
    nowMs: 0,
  });
  const [p, q] = plan.boosters.map((x) => x.anchor);
  assert.ok(dist(p, q) >= PLANNER.STACK_SEPARATION_M);
  for (const r of rocks) assert.ok(dist(p, r.position) <= rockReach(RORQUAL));
});

test("steering: a miner on a rock out of reach goes to an uncrowded rock in reach, then is released", () => {
  const rocks = [rock(1, 0, 5000), rock(2, 1500, 5000), rock(3, 60000, 100)];
  const miners = [{ id: 10, position: at(0), rockID: 1 }, { id: 11, position: at(60000), rockID: 3 }];
  const first = planBoosters({ rocks, miners, boosters: [{ id: 1, position: at(0), reach: PORPOISE }], nowMs: 0 });
  assert.deepEqual(first.steer, [{ minerID: 11, rockID: 2 }], "the free rock in reach, not the one taken");
  // Not steered again while that stands.
  const again = planBoosters({ rocks, miners, boosters: [{ id: 1, position: first.boosters[0].anchor, reach: PORPOISE }], state: first.state, nowMs: 10_000 });
  assert.deepEqual(again.steer, []);
  // Its rock mined out: released to choose for itself.
  const gone = planBoosters({ rocks: [rock(1, 0, 5000), rock(3, 60000, 100)], miners, boosters: [{ id: 1, position: first.boosters[0].anchor, reach: PORPOISE }], state: again.state, nowMs: 20_000 });
  assert.deepEqual(gone.release, [11]);
  // And not steered again inside the cooldown.
  assert.deepEqual(gone.steer, []);
});

test("steering: a miner between rocks is left alone", () => {
  const rocks = [rock(1, 0), rock(2, 60000)];
  const miners = [{ id: 10, position: at(30000) }];
  const plan = planBoosters({ rocks, miners, boosters: [{ id: 1, position: at(0), reach: PORPOISE }], nowMs: 0 });
  assert.deepEqual(plan.steer, []);
});

test("a holding miner (waiting at a compressor) is never steered, and a steered one is released", () => {
  const far = Math.round(rockReach(ORCA) * 4);
  const rocks = [rock(1, 0), rock(2, 1000), rock(4, far)];
  const boosters = [{ id: 1, position: at(500), reach: ORCA }];
  const miner = (extra) => ({ id: 10, position: at(far + 5000), rockID: 4, ...extra });
  const first = planBoosters({ rocks, miners: [miner({ holding: true })], boosters, nowMs: 0 });
  assert.deepEqual(first.steer, []);
  assert.deepEqual(first.state.steered, {});
  const steered = planBoosters({ rocks, miners: [miner()], boosters, nowMs: 0 });
  assert.equal(steered.steer.length, 1);
  const held = planBoosters({ rocks, miners: [miner({ holding: true })], boosters, state: steered.state, nowMs: 1000 });
  assert.deepEqual(held.steer, []);
  assert.deepEqual(held.release, [10]);
  assert.deepEqual(held.state.steered, {});
});
