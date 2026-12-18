"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createExoticAccrual } = require("../src/_secondary/exoticMaterials/exoticAccrual");
const policy = require("../src/_secondary/exoticMaterials/exoticPolicy");

const HOUR = 3_600_000;
function fixture() {
  const rows = new Map(), balances = new Map(), credits = [];
  let bills = [{ productTypeID: 10, datacores: [{ typeID: 1, quantity: 2 }, { typeID: 2, quantity: 2 }] }];
  const pool = {
    readExoticSource: id => structuredClone(rows.get(id)),
    writeExoticSource: (id, row) => rows.set(id, structuredClone(row)),
    available: (_f, typeID) => balances.get(typeID) || 0,
    transaction: fn => fn(),
    credit(row) {
      assert.ok(!credits.some(old => old.token === row.token), "lot token is never credited twice");
      credits.push(structuredClone(row));
      for (const item of row.items) balances.set(item.typeID, (balances.get(item.typeID) || 0) + item.quantity);
    },
  };
  let covered = new Map();
  // These mechanism tests were written at the 3x rate (pre-#253); the multiplier itself is tested elsewhere.
  const build = () => createExoticAccrual({ pool, datacoreMultiplier: () => 3,
    catalog: { datacores: [1, 2, 3, 4, 5].map(typeID => ({ typeID })), decryptors: [], relicLoot: [], pirate: () => null },
    factions: () => [{ factionID: 1 }], roster: () => 1000,
    demand: (_f, lane) => ({ weights: lane === "datacore" ? new Map([[1, 1], [2, 1], [3, 1000]]) : new Map(), lotFloor: 4 }),
    priority: () => ({ bills, held: new Map([1, 2, 3, 4, 5].map(id => [id, (balances.get(id) || 0) + (covered.get(id) || 0)])) }),
    sourceBase: () => ({ stationID: 100, corporationID: 42 }), employerAt: () => 42,
  });
  let accrual = build();
  accrual.review(0, 0);
  return { balances, credits, rows, set bills(value) { bills = value; }, set covered(value) { covered = value; },
    hour(n) { return accrual.review(n * HOUR, n * HOUR); }, restart() { accrual = build(); } };
}
const cores = f => f.credits.filter(row => row.token.includes(":datacore:")).flatMap(row => row.items);
const total = f => cores(f).reduce((n, row) => n + row.quantity, 0);

test("a grounded item's complete bill precedes the usual mix without changing the daily total", () => {
  const f = fixture();
  for (let n = 1; n <= 4; n++) f.hour(n);
  assert.equal(f.balances.get(1), 2);
  assert.equal(f.balances.get(2), 2);
  assert.equal(f.balances.get(3) || 0, 0);
  for (let n = 5; n <= 24; n++) f.hour(n);
  assert.equal(total(f), policy.dailyRate("datacore", { pilots: 1000, datacoreMultiplier: 3 }));
  assert.equal(f.balances.get(3), 20, "ordinary sharing resumes after coverage");
});

test("delivered or in-flight coverage prevents another bill, including after restart and repeated review", () => {
  const f = fixture();
  f.covered = new Map([[1, 2], [2, 2]]);
  f.hour(1); f.restart(); f.hour(1); f.hour(2);
  assert.equal(total(f), 2);
  assert.deepEqual(cores(f), [{ typeID: 3, quantity: 1 }, { typeID: 3, quantity: 1 }]);
  f.covered = new Map(); // A completed failed attempt spent the same finite bill.
  for (let n = 3; n <= 6; n++) f.hour(n);
  assert.equal(f.balances.get(1), 2); assert.equal(f.balances.get(2), 2);
});

test("the aggregate cap permits only the priority deficit at the unchanged pace", () => {
  const f = fixture(), cap = policy.laneCap("datacore", { pilots: 1000, datacoreMultiplier: 3 });
  f.balances.set(3, cap);
  for (let n = 1; n <= 24; n++) f.hour(n);
  assert.equal(total(f), 4);
  assert.equal(f.balances.get(1), 2); assert.equal(f.balances.get(2), 2);
  assert.equal(f.balances.get(3), cap, "the ordinary lane gains no extra cap room");
  assert.equal(f.rows.get("1:datacore").lastCap, cap);
  assert.equal(f.rows.get("1:datacore").lastReason, "CAP_FULL");
});

test("several bills fill in supplied oldest-request order; a shared covered pair is not issued again", () => {
  const f = fixture();
  f.bills = [
    { productTypeID: 20, datacores: [{ typeID: 4, quantity: 2 }, { typeID: 5, quantity: 2 }] },
    { productTypeID: 10, datacores: [{ typeID: 1, quantity: 2 }, { typeID: 2, quantity: 2 }] },
    { productTypeID: 30, datacores: [{ typeID: 1, quantity: 2 }, { typeID: 2, quantity: 2 }] },
  ];
  for (let n = 1; n <= 8; n++) f.hour(n);
  assert.deepEqual(cores(f).map(row => row.typeID), [4, 4, 5, 5, 1, 1, 2, 2]);
  f.hour(9); assert.equal(f.balances.get(3), 1);
});
