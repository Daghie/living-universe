"use strict";
// B1 busy-system rule (owner, 29 Oct 2026): above the per-system cap, ships near the player,
// targeting him or fighting him are ALWAYS real; ordinary traffic waits. The reservation's
// `priority` used to be stored and never read; an involved reservation now gets a bounded
// overflow allowance beyond the cap, ordinary ones do not.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const budget = require("../src/space/npc/npcPhysicalBudget");

function reserve(id, systemID, shipCount, priority) {
  return budget.reserve({ reservationID: id, ownerKind: "t", ownerID: id, systemID, shipCount, priority });
}

test("an involved reservation fits above the per-system cap, an ordinary one is refused", () => {
  budget._testing.resetForTests({ limits: { global: 100, perSystem: 10 } });
  assert.equal(reserve("a", 1, 10, 10).success, true);
  const ordinary = reserve("b", 1, 1, 10);
  assert.deepEqual([ordinary.success, ordinary.reason], [false, "SYSTEM_LIMIT"]);
  const involved = reserve("c", 1, 3, budget.PRIORITY.INVOLVED);
  assert.equal(involved.success, true, "involved ships are always real");
  assert.equal(budget.getStatus().reservedBySystem[1], 13);
  budget._testing.resetForTests();
});

test("the overflow is bounded: a hard ceiling stays above the cap for involved ships too", () => {
  budget._testing.resetForTests({ limits: { global: 100, perSystem: 10 } });
  assert.equal(reserve("a", 1, 10, 10).success, true);
  const ceiling = budget.getOverflowAllowance(10);
  assert.equal(reserve("b", 1, ceiling, budget.PRIORITY.INVOLVED).success, true);
  const over = reserve("c", 1, 1, budget.PRIORITY.INVOLVED);
  assert.deepEqual([over.success, over.reason], [false, "SYSTEM_LIMIT"]);
  budget._testing.resetForTests();
});

test("global cap overflows the same way, and canReserve takes the same priority", () => {
  budget._testing.resetForTests({ limits: { global: 10, perSystem: 10 } });
  assert.equal(reserve("a", 1, 10, 10).success, true);
  assert.equal(budget.canReserve({ reservationID: "x", ownerKind: "t", ownerID: "x", systemID: 2, shipCount: 1, priority: 10 }), false);
  assert.equal(budget.canReserve({ reservationID: "x", ownerKind: "t", ownerID: "x", systemID: 2, shipCount: 1, priority: budget.PRIORITY.INVOLVED }), true);
  budget._testing.resetForTests();
});

test("check() says why a reservation would be refused without reserving", () => {
  budget._testing.resetForTests({ limits: { global: 4, perSystem: 2 } });
  assert.equal(reserve("a", 1, 2, 10).success, true);
  assert.equal(budget.check({ reservationID: "b", ownerKind: "t", ownerID: "b", systemID: 1, shipCount: 1, priority: 10 }).reason, "SYSTEM_LIMIT");
  assert.equal(budget.check({ reservationID: "b", ownerKind: "t", ownerID: "b", systemID: 2, shipCount: 2, priority: 10 }).success, true);
  assert.equal(budget.getStatus().reservedShips, 2);
  budget._testing.resetForTests();
});
