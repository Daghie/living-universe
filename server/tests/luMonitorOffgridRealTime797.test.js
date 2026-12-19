"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// PR 797: the Monitor's off-grid tab reads the recorded rows on the real-time clock (a lag-shifted shallow copy) and with
// the fit placed in slots; the row stored in the runtime is never touched.

const routes = require("../src/_secondary/luMonitor/killmailViewRoutes");
const engine = require(path.join(__dirname, "..", "src", "modApi"));

const FITTING = {
  SLOT_FAMILY_FLAGS: { high: [27, 28, 29], med: [19, 20], low: [11, 12] },
  getRequiredSlotFamily: (typeID) => ({ 3001: "high", 3002: "med", 3004: "low" })[typeID] || null,
};
const DAY = 86_400_000;

function row(overrides = {}) {
  return { killRef: "e1:a1", source: "offgrid", atMs: 1_000_000, systemID: 30000142, encounterID: "e1", attackerCount: 1,
    victim: { actorID: "a1", characterID: 2_120_000_001, name: "Victim", shipTypeID: 50 },
    attackers: [{ actorID: "x", characterID: 2_120_000_002, shipTypeID: 51 }], finalBlowIndex: 0,
    fit: { items: [{ typeID: 3001, quantity: 2 }], charges: [], drones: [] }, ...overrides };
}
const seamsFor = (rows) => ({ fitting: FITTING, livingUniverse: { inspect: { listOffgridKills: () => rows } } });

test("readRows shifts atMs by the world-clock lag (stubbed simNow), shallow copy, the stored row is left as recorded", (t) => {
  const realNow = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: realNow });
  const lag = 3 * DAY;
  const clock = engine.livingSimClock;
  const original = clock.simNow;
  clock.simNow = () => realNow - lag;
  t.after(() => { clock.simNow = original; routes.resetForTest(); });
  routes.resetForTest();
  const stored = row();
  const snapshot = structuredClone(stored);
  const found = routes.offgridFor(seamsFor([stored])).read(realNow);
  assert.equal(found.available, true);
  const shown = found.rows[0];
  assert.equal(shown.atMs, 1_000_000 + lag, "the shown time is on the real-time clock");
  assert.notEqual(shown, stored, "a copy, not the stored object");
  assert.deepEqual(stored, snapshot, "the stored row is untouched (atMs and fit as recorded)");
  assert.equal(stored.fit.items[0].flag, undefined);
  assert.deepEqual(shown.fit.items.map((item) => item.flag), [27, 28], "the fit is slot-placed on the copy");
});

test("with the clock in step (no lag) the time is unchanged", (t) => {
  const realNow = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: realNow });
  const clock = engine.livingSimClock;
  const original = clock.simNow;
  clock.simNow = () => realNow;
  t.after(() => { clock.simNow = original; routes.resetForTest(); });
  routes.resetForTest();
  assert.equal(routes.offgridFor(seamsFor([row()])).read(realNow).rows[0].atMs, 1_000_000);
});

test("withSlotFlags keeps flagged items, splits qty-N into N flagged copies, overflow and no-family stay flag 0", () => {
  const fit = { items: [
    { typeID: 3001, flag: 27, quantity: 1 },          // already flagged: kept as it is
    { typeID: 3001, quantity: 2 },                    // a high-slot x2: 28, 29 (27 is taken)
    { typeID: 3001, quantity: 1 },                    // the high family is full: overflow stays 0
    { typeID: 3004, quantity: 1 },                    // low: 11
    { typeID: 3999, quantity: 2 },                    // no family: two copies, flag 0
  ], charges: [{ typeID: 7 }], drones: [] };
  const placed = routes.withSlotFlags(FITTING, fit);
  assert.deepEqual(placed.items, [
    { typeID: 3001, flag: 27, quantity: 1 },
    { typeID: 3001, flag: 28, quantity: 1 }, { typeID: 3001, flag: 29, quantity: 1 },
    { typeID: 3001, flag: 0, quantity: 1 },
    { typeID: 3004, flag: 11, quantity: 1 },
    { typeID: 3999, flag: 0, quantity: 1 }, { typeID: 3999, flag: 0, quantity: 1 },
  ]);
  assert.deepEqual(placed.charges, fit.charges, "the rest of the fit rides along");
  assert.equal(fit.items.length, 5, "the input fit is not modified");
  const allFlagged = { items: [{ typeID: 3001, flag: 27, quantity: 1 }] };
  assert.equal(routes.withSlotFlags(FITTING, allFlagged), allFlagged, "nothing to place: the same fit back");
});
