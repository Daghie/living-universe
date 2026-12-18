"use strict";
// go1q 74 (owner 6 Dec 2026): a phantom raw-ice row is 600 blocks, not 60 (the Orca-volume cap was
// 60,000 m3 and an ice block is 1,000 m3). RED on the base tree: 60. Ice products share kind "ice"
// but are not blocks and keep the bulk 6 M ISK / 60,000 m3 caps; other kinds are unchanged.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { normalizePolicy } = require("../src/_secondary/phantomBids/policy");
const { rollCycle } = require("../src/_secondary/phantomBids/generator");

function universeOf(item) {
  const range = { rangeID: 465, kind: "ice", hasNonSpecial: true, items: [item] };
  if (item.typeID === 1230) Object.assign(range, { rangeID: 1, kind: "ore" });
  return { version: 1, ranges: [range], rangeByID: new Map([[range.rangeID, range]]) };
}
function roll(item) {
  return rollCycle({ salt: "go1q74", station: { stationID: 60003760, security: 0.9, class: "hub" }, cycleNo: 0,
    universe: universeOf(item), policy: normalizePolicy({ rangesPerStation: [1, 1], itemShare: [1, 1], maxItemsPerRange: 40 }),
    localRangeIDs: new Set([465, 1]), forceActive: true });
}

test("policy defaults: ice-block caps are 600,000 m3 and 72 M ISK; the general caps stay 60,000 / 6 M", () => {
  const policy = normalizePolicy({});
  assert.equal(policy.rowVolumeCapM3ByKind.ice, 600_000);
  assert.equal(policy.valueCapIskByKind.ice, 72_000_000);
  assert.equal(policy.rowVolumeCapM3, 60_000);
  assert.equal(policy.valueCapIsk.bulk, 6_000_000);
});

// N6 (15 Dec): 600 blocks stays where the value allows (price <= 25 M / 600 = 41.7 k); dearer ice is capped by value
// (phantomBidsDaemonRule.test.js), because the market daemon refuses a row over 25 M with more than 2 units.
test("a raw ice-block row buys 600 blocks (base tree: 60)", () => {
  const rolled = roll({ typeID: 16264, base: 30_000, ceiling: 40_000, class: "common", grade: "common", volume: 1_000 });
  assert.equal(rolled.rows.length, 1);
  assert.equal(rolled.rows[0].quantity, 600, "600 blocks, not 60");
  assert.equal(rolled.rows[0].quantity * 1_000, 600_000, "exactly the per-kind volume cap");
});

test("an ice PRODUCT keeps the bulk caps (not the 600-block lane)", () => {
  const rolled = roll({ typeID: 16272, base: 38, ceiling: 53.2, class: "common", grade: "common", volume: 0.4 });
  const row = rolled.rows[0];
  assert.ok(row.quantity > 100_000, `product row is volume-capped, not 600: ${row.quantity}`);
  assert.ok(row.quantity * 0.4 <= 60_000, "still inside the general volume cap");
  assert.ok(row.quantity * row.price <= 6_000_100, "still inside the bulk 6 M ISK cap");
});

test("a non-ice kind keeps the 60,000 m3 cap", () => {
  const rolled = roll({ typeID: 1230, base: 10, ceiling: 12, class: "common", grade: "common", volume: 0.1 });
  const row = rolled.rows[0];
  assert.ok(row.quantity * 0.1 <= 60_000, `ore row ${row.quantity} x 0.1 <= 60,000 m3`);
  assert.ok(row.quantity > 100_000, "still a bulk ore row");
});
