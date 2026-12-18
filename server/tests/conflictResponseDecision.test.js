"use strict";
// b25 (raid-mix report): the response decision line names why a raid went unanswered, from counters the one
// response search already passes through. Production diagnostics, independent of any test-only switch.
const test = require("node:test"), assert = require("node:assert/strict");
const { detailOf, createCounters, formatDecision } = require("../src/_secondary/conflictResponseDecision");

test("detail words: dispatched, capped, no road, none in time, capability", () => {
  assert.equal(detailOf({ success: true }), "dispatched");
  assert.equal(detailOf({ searchCapped: true, permitted: 3 }), "readiness-capped");
  assert.equal(detailOf({ permitted: 0, lowsec: true }), "no-permitted-wing");
  assert.equal(detailOf({ permitted: 0, lowsec: false }), "no-permitted-wing");
  assert.equal(detailOf({ permitted: 2, inTime: 0, late: 0, lowsec: true }), "no-legal-road-or-not-ready");
  assert.equal(detailOf({ permitted: 2, inTime: 0, late: 2, tooFar: true, lowsec: true }), "none-in-time");
  assert.equal(detailOf({ permitted: 2, inTime: 1, late: 1, tooFar: true, lowsec: true }), "capability");
  assert.equal(detailOf({ permitted: 2, tooFar: true, lowsec: false }), "none-in-time");
  assert.equal(detailOf({ permitted: 2, lowsec: false }), "capability");
});

test("counters count each wing once and the late / in-time checks", () => {
  const c = createCounters(), a = { flightID: "a" }, b = { flightID: "b" };
  c.permitted(a); c.permitted(a); c.permitted(b); c.late(); c.inTime();
  assert.deepEqual(c.snapshot(), { permitted: 2, late: 1, inTime: 1 });
});

test("the line keeps the old text first and appends the fields", () => {
  assert.equal(formatDecision({ encounterID: "LUC-1", virtual: true,
    result: { success: false, status: "unavailable", reason: "NO_ELIGIBLE_CAPABLE_SECURITY_FLIGHT" },
    counts: { permitted: 3, inTime: 1, late: 2 }, lowsec: true, tooFar: true }),
  "[LivingConflict] response decision encounter=LUC-1 virtual=true result=unavailable " +
    "reason=NO_ELIGIBLE_CAPABLE_SECURITY_FLIGHT detail=capability lowsec=true candidates=3 inTime=1 late=2");
  assert.equal(formatDecision({ encounterID: "LUC-2", virtual: false, result: { success: true, flightID: "navy" } }),
    "[LivingConflict] response decision encounter=LUC-2 virtual=false result=dispatched reason=flight=navy " +
    "detail=dispatched lowsec=false candidates=0 inTime=0 late=0");
});

test("a miss with no permitted wing carries which rule refused the wings", () => {
  assert.equal(formatDecision({ encounterID: "LUC-4", virtual: true,
    result: { success: false, status: "unavailable", reason: "NO_ELIGIBLE_CAPABLE_SECURITY_FLIGHT" },
    counts: { permitted: 0, inTime: 0, late: 0 }, lowsec: true,
    refusals: { wings: 90, faction: 40, evidence: 0, area: 30, range: 20, route: 0, hostility: 0, busy: 0 } }),
  "[LivingConflict] response decision encounter=LUC-4 virtual=true result=unavailable " +
    "reason=NO_ELIGIBLE_CAPABLE_SECURITY_FLIGHT detail=no-permitted-wing lowsec=true candidates=0 inTime=0 late=0 " +
    "refused=faction:40,area:30,range:20 wings=90");
  assert.match(formatDecision({ encounterID: "LUC-5", result: { success: false }, refusals: { wings: 0 } }),
    / refused=none wings=0$/);
});
