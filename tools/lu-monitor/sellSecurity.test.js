"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { sellSecurityFilter } = require("./sellSecurity.js");

const rows = [{ id: "jita", security: 0.95 }, { id: "edge", security: 0.45 }, { id: "low", security: 0.2 },
  { id: "null", security: -0.3 }, { id: "zero", security: 0 }, { id: "unknown", security: null }, { id: "missing" }];
const keep = (query) => rows.filter(sellSecurityFilter(new URLSearchParams(query))).map((r) => r.id);

test("Pricer filter off: every buyer stays", () => {
  assert.deepEqual(keep(""), rows.map((r) => r.id));
  assert.deepEqual(keep("highOnly=0&noNull=0"), rows.map((r) => r.id), "only '1' switches a box on");
});

test("Pricer 'High-sec only' keeps rounded security 0.5+ (0.45 shows as 0.5, so it stays); low and null go", () => {
  assert.deepEqual(keep("highOnly=1"), ["jita", "edge", "unknown", "missing"]);
});

test("Pricer 'Exclude null-sec' drops 0.0 and below, keeps low-sec", () => {
  assert.deepEqual(keep("noNull=1"), ["jita", "edge", "low", "unknown", "missing"]);
});

test("Pricer both boxes ticked is the same as high-sec only; unknown security is never dropped", () => {
  assert.deepEqual(keep("highOnly=1&noNull=1"), keep("highOnly=1"));
  assert.ok(keep("highOnly=1&noNull=1").includes("unknown") && keep("highOnly=1").includes("missing"));
});
