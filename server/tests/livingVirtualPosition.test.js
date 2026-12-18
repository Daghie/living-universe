"use strict";
// B1 real presence: where a virtual flight is, read from its virtualTravel timing alone. The
// segments are the ones estimateInSystemTravel prices: powered undock, ingress (arrival at the
// gate), align, warp, destination dwell. Nothing here knows about scenes or hulls.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const position = require("../src/space/npc/ambientTraffic/livingVirtualPosition");

const START = 1_000_000;
function travel(over = {}) {
  return {
    startedAtMs: START, arrivesAtMs: START + 50_000, durationMs: 50_000, baseDurationMs: 50_000,
    totalMs: 50_000, poweredUndockMs: 0, ingressMs: 11_500, alignMs: 8_500, warpMs: 22_000,
    destinationDwellMs: 8_000, ...over,
  };
}

test("a crossing leg is at the incoming gate for ingress and align, then in warp, then at the outgoing gate", () => {
  const t = travel();
  assert.deepEqual(position.locate("virtual_crossing", t, START + 1_000),
    { kind: "atAnchor", anchor: "from", segment: "ingress", remainingMs: 49_000, segmentRemainingMs: 10_500 });
  assert.equal(position.locate("virtual_crossing", t, START + 15_000).segment, "align");
  const warp = position.locate("virtual_crossing", t, START + 20_000 + 11_000);
  assert.equal(warp.kind, "inWarp");
  assert.equal(warp.warpRemainingMs, 11_000);
  assert.equal(warp.remainingMs, 19_000);
  assert.equal(warp.fraction, 0.5);
  const dwell = position.locate("virtual_crossing", t, START + 45_000);
  assert.deepEqual([dwell.kind, dwell.anchor, dwell.segment], ["atAnchor", "to", "dwell"]);
  assert.equal(dwell.segmentRemainingMs, 5_000);
});

test("a departure leg is at the station through undock and align, in warp, then at its gate", () => {
  const t = travel({ poweredUndockMs: 6_000, ingressMs: 0, alignMs: 4_000, warpMs: 20_000,
    destinationDwellMs: 8_000, totalMs: 38_000, durationMs: 38_000, baseDurationMs: 38_000 });
  assert.equal(position.locate("virtual_departure", t, START + 5_000).segment, "undock");
  assert.equal(position.locate("virtual_departure", t, START + 8_000).segment, "align");
  assert.equal(position.locate("virtual_departure", t, START + 10_000 + 5_000).kind, "inWarp");
  assert.deepEqual(position.locate("virtual_departure", t, START + 33_000).anchor, "to");
});

test("a jump transit is at the incoming gate the whole time and is cloaked for the first cloakMs", () => {
  const t = { startedAtMs: START, durationMs: 25_000, baseDurationMs: 25_000, totalMs: 25_000 };
  const early = position.locate("virtual_transit", t, START + 1_000, { cloakMs: 3_000 });
  assert.deepEqual([early.kind, early.anchor, early.cloakedMs], ["atAnchor", "to", 2_000]);
  const late = position.locate("virtual_transit", t, START + 20_000, { cloakMs: 3_000 });
  assert.deepEqual([late.kind, late.anchor, late.cloakedMs], ["atAnchor", "to", 0]);
});

test("time scaled for unobserved travel is read back in estimate time", () => {
  // A 50 s estimate played at 5x lasts 10 s of wall time; 3 s in, 15 s of estimate have run: align.
  const t = travel({ durationMs: 10_000, baseDurationMs: 50_000, arrivesAtMs: START + 10_000 });
  const here = position.locate("virtual_crossing", t, START + 3_000);
  assert.equal(here.segment, "align");
  assert.equal(here.remainingMs, 7_000, "remaining is wall time");
});

test("a leg with no estimate cannot be placed", () => {
  assert.deepEqual(position.locate("virtual_crossing", { startedAtMs: START, durationMs: 60_000 }, START + 1), { kind: "unknown" });
  assert.deepEqual(position.locate("virtual_crossing", null, START), { kind: "unknown" });
});

test("elapsed time for a physical progress point inverts locate", () => {
  const t = travel();
  const prefix = t.poweredUndockMs + t.ingressMs + t.alignMs;
  assert.equal(position.elapsedAtWarpRemaining("virtual_crossing", t, 5_000), prefix + t.warpMs - 5_000);
  assert.equal(position.elapsedAtWarpRemaining("virtual_crossing", t, 999_999), prefix, "never before the warp starts");
  assert.equal(position.elapsedAtWarpRemaining("virtual_crossing", t, 0), prefix + t.warpMs);
  assert.equal(position.elapsedAtSegmentEnd("virtual_crossing", t, "ingress"), t.ingressMs);
  assert.equal(position.elapsedAtSegmentEnd("virtual_crossing", t, "align"), t.ingressMs + t.alignMs);
});
