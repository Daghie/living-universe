"use strict";
// CPL follow-up for the 261108.1 port: stock stopped rounding standings, so 0.1 + 0.2 - 0.3
// (equal gains and losses) leaves a 5.5e-17 residue. LU's zero gates (hunter home-report
// admission, the living-universe friendly-standing check) must read it as zero.
const test = require("node:test");
const assert = require("node:assert/strict");
const { isPositiveStanding, isNonPositiveStanding } = require("../src/space/npc/ambientTraffic/standingSign");

test("a standing residue from equal gains and losses counts as zero for both gates", () => {
  const residue = 0.1 + 0.2 - 0.3;
  assert.notEqual(residue, 0, "the float residue is real");
  assert.equal(isPositiveStanding(residue), false);
  assert.equal(isNonPositiveStanding(residue), true);
});

test("real standings keep their sign", () => {
  assert.equal(isPositiveStanding(0.01), true);
  assert.equal(isNonPositiveStanding(-0.01), true);
  assert.equal(isNonPositiveStanding(0), true);
});

test("NaN (the full-leases sentinel) is neither positive nor non-positive, as before", () => {
  assert.equal(isPositiveStanding(NaN), false);
  assert.equal(isNonPositiveStanding(NaN), false, "no home-report exception when leases are full");
});
