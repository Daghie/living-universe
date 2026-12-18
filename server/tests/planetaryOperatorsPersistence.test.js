"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

// Every child opens only the attested disposable store from testEnv. This
// exercises the real SQLite row groups and owner flush across process restarts.
function run(body) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", "-e", `
    const assert = require('node:assert/strict');
    const pool = require(${JSON.stringify(path.resolve(__dirname, "../src/space/npc/ambientTraffic/livingCorporationStock"))})
      .createCorporationStockLedger({ authorizeFactionBase: () => true }).factionResources;
    const { EMPLOYERS } = require(${JSON.stringify(path.resolve(__dirname, "../src/services/corporation/empireEmployers"))});
    const employer = EMPLOYERS[0], factionID = employer.factionID;
    const catalog = require(${JSON.stringify(path.resolve(__dirname, "../src/_secondary/planetaryOperators/catalog"))}).defaultCatalog();
    const WATER = catalog.byName('Water'), NANITES = catalog.byName('Nanites'), HOUR = 3600000;
    const spec = (planetID, lane = 0, product = WATER) => ({ factionID, planetID, lane, planetTypeID: 11, systemID: 3001,
      berthStationID: 77, typeID: product.typeID, operatorKey: 'allocation:' + factionID + ':shuttle:0', staffed: true, capUnits: 1000 });
    const rates = { unitsPerHour: 6000, p0Cost: WATER.p0Cost, capUnits: 1000, maxWindowMs: 30 * 24 * HOUR, staffed: true };
    const pickup = (planetID, quantity, token) => ({ corporationID: employer.corporationID, planetID, stationID: 77,
      destinationStationID: 20, items: [{ typeID: WATER.typeID, quantity }], token, nowMs: HOUR });
    ${body}
    process.exit(0);
  `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
}

test("SQLite restart credits offline time once and keeps pre-existing station PI stock", () => {
  run(`
    pool.credit({ corporationID: employer.corporationID, stationID: 20, token: 'historical-PI-stock', items: [{ typeID: WATER.typeID, quantity: 123 }] });
    const { laneID } = pool.planetary.upsertLane(spec(4001), 0);
    assert.equal(pool.planetary.getLane(laneID).available, 0);
    pool.planetary.accrue(laneID, HOUR, rates);
  `);
  for (let i = 0; i < 2; i++) run(`
    const id = pool.planetary.laneKey(factionID, 4001, 0);
    pool.planetary.accrue(id, 25 * HOUR, { ...rates, capUnits: 500, bootAtMs: 25 * HOUR });
    assert.equal(pool.planetary.getLane(id).available, 500);
    assert.equal(pool.planetary.listReceipts(factionID).filter(row => row.laneID === id && row.kind === 'planetary-offline-accrual').length, 1);
    assert.equal(pool.available(factionID, WATER.typeID, 20), 123);
  `);
});

test("SQLite restart preserves the pickup's product, cancellation and outstanding-lane counts", () => {
  run(`
    const { laneID } = pool.planetary.upsertLane(spec(4002), 0);
    pool.planetary.accrue(laneID, HOUR, rates);
    pool.haulPlanetary(pickup(4002, 40, 'repoint-pickup'));
    pool.planetary.upsertLane(spec(4002, 0, NANITES), HOUR);
  `);
  run(`
    const id = pool.planetary.laneKey(factionID, 4002, 0);
    assert.equal(pool.planetary.getLane(id).typeID, WATER.typeID);
    assert.equal(pool.planetary.getLane(id).inTransit, 40);
    pool.cancelTransfer(pickup(4002, 40, 'repoint-pickup'));
  `);
  run(`
    pool.cancelTransfer(pickup(4002, 40, 'repoint-pickup'));
    const row = pool.planetary.getLane(pool.planetary.laneKey(factionID, 4002, 0));
    // Owner decision (4 Oct 2026): the cancelled cargo is unloaded at the pickup station.
    assert.equal(row.typeID, WATER.typeID); assert.equal(row.available, 0); assert.equal(row.inTransit, 0);
    assert.equal(pool.available(factionID, WATER.typeID, 77), 40);
    assert.equal(pool.available(factionID, NANITES.typeID), 0);
  `);
});

test("SQLite restart reconciles lost, delivered and one-hour-held returning carrier portions exactly once", () => {
  const portion = `const job = pickup(4003, 80, 'split-pickup');
    const portion = (id, quantity, disposition, at = HOUR) => ({ ...job, originalItems: job.items,
      portionID: id, items: [{ typeID: WATER.typeID, quantity }], disposition,
      arrivedStationID: disposition === 'returned' ? 77 : disposition === 'delivered' ? 20 : 0, nowMs: at });`;
  run(`
    for (const lane of [0, 1]) { const { laneID } = pool.planetary.upsertLane(spec(4003, lane), 0); pool.planetary.accrue(laneID, HOUR, rates); }
    ${portion}
    pool.haulPlanetary(job);
    pool.settleTransferPortion(portion('lost', 20, 'lost'));
    pool.settleTransferPortion(portion('returned', 30, 'returned'));
    pool.settleTransferPortion(portion('delivered', 30, 'delivered'));
  `);
  run(`
    ${portion}
    assert.equal(pool.releaseTransferPortion(portion('returned', 30, 'returned', 2 * HOUR - 1)).success, false);
    pool.releaseTransferPortion(portion('returned', 30, 'returned', 2 * HOUR));
  `);
  run(`
    ${portion}
    for (const [id, quantity, disposition] of [['lost', 20, 'lost'], ['returned', 30, 'returned'], ['delivered', 30, 'delivered']])
      assert.equal(pool.settleTransferPortion(portion(id, quantity, disposition)).replayed, true);
    assert.equal(pool.releaseTransferPortion(portion('returned', 30, 'returned', 3 * HOUR)).replayed, true);
    const rows = [0, 1].map(lane => pool.planetary.getLane(pool.planetary.laneKey(factionID, 4003, lane)));
    // Owner decision (4 Oct 2026): the returned 30 are unloaded at the pickup station, not the planet.
    assert.deepEqual(rows.map(row => row.available), [0, 0]);
    assert.deepEqual(rows.map(row => row.inTransit), [0, 0]);
    assert.equal(pool.available(factionID, WATER.typeID, 20), 153); // 123 historical + 30 delivered
    assert.equal(pool.available(factionID, WATER.typeID, 77), 70); // 40 cancelled in the test above + 30 returned
  `);
});

for (const failure of ["write", "before-flush", "after-flush"]) for (const disposition of ["cancelled", "delivered"]) {
  test(`PI ${disposition} survives ${failure} interruption without releasing lane custody twice`, () => {
    const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
    const employer = require("../src/services/corporation/empireEmployers").EMPLOYERS[0];
    const product = require("../src/_secondary/planetaryOperators/catalog").defaultCatalog().byName("Water");
    let cache = new Map(), disk = new Map(), fail = null;
    const copy = value => value == null ? value : structuredClone(value);
    const deps = {
      read: id => {
        if (cache.has(id)) return copy(cache.get(id));
        const rows = [...cache].filter(([key]) => key.startsWith(id + "/"));
        return rows.length ? Object.fromEntries(rows.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
      },
      write: (id, row) => {
        if (fail === "write") { fail = null; return false; }
        cache.set(id, copy(row)); return true;
      },
      remove: id => { cache.delete(id); return true; }, authorize: () => true,
      flush: () => {
        if (fail === "before-flush") { fail = null; throw Error("flush failed before commit"); }
        disk = new Map([...cache].map(([id, row]) => [id, copy(row)]));
        if (fail === "after-flush") { fail = null; throw Error("flush reply lost after commit"); }
      },
    };
    let pool = createFactionResources(deps);
    const { laneID } = pool.planetary.upsertLane({ factionID: employer.factionID, planetID: 4004, lane: 0,
      planetTypeID: 11, systemID: 3001, berthStationID: 77, typeID: product.typeID,
      operatorKey: "operator", staffed: true, capUnits: 1000 }, 0);
    pool.planetary.accrue(laneID, 3600000, { unitsPerHour: 6000, p0Cost: product.p0Cost, capUnits: 1000, staffed: true });
    const job = { corporationID: employer.corporationID, planetID: 4004, stationID: 77, destinationStationID: 20,
      token: "interrupted-pickup", items: [{ typeID: product.typeID, quantity: 40 }], nowMs: 3600000 };
    pool.haulPlanetary(job);
    const settle = () => disposition === "cancelled" ? pool.cancelTransfer(job) : pool.settleTransfer({ ...job, delivered: true });
    fail = failure;
    assert.throws(settle);
    for (let i = 0; i < 2; i++) {
      cache = new Map([...disk].map(([id, row]) => [id, copy(row)])); pool = createFactionResources(deps);
      assert.equal(settle().success, true);
      assert.equal(pool.planetary.getLane(laneID).inTransit, 0);
      assert.equal(pool.planetary.getLane(laneID).available, 0);
      assert.equal(pool.available(employer.factionID, product.typeID, 20), disposition === "delivered" ? 40 : 0);
      // Owner decision (4 Oct 2026): a cancelled pickup is unloaded at the pickup station, once.
      assert.equal(pool.available(employer.factionID, product.typeID, 77), disposition === "cancelled" ? 40 : 0);
    }
  });
}
