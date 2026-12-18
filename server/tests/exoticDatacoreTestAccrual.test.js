"use strict";
require("./helpers/testEnv")();
// b24 proof run: EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER speeds up the REAL datacore accrual (same
// review, same bills-first order, same lot credits), so a 4 h run can see a faction datacore sale pile and ask.
// Test-only: honoured in a source checkout only (testOnlyEnv), no effect at all when unset.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const policy = require("../src/_secondary/exoticMaterials/exoticPolicy");
const salePile = require("../src/_secondary/exoticMaterials/datacoreSalePile");
const { createExoticAccrual } = require("../src/_secondary/exoticMaterials/exoticAccrual");
const { chooseBills } = require("../src/_secondary/exoticMaterials/groundedResearch");

const HOUR = 3_600_000;
const empire = employers.EMPLOYERS.find(e => !e.pirate);
const NAMES = exoticCatalog.DATACORES;
const catalog = exoticCatalog.createExoticCatalog({ resolveName: name => NAMES.includes(name) ? 9000 + NAMES.indexOf(name) : 0 });
const MECH = 9000 + NAMES.indexOf("Datacore - Mechanical Engineering");
const STATION = 10;

// Owner run settings: multiplier 10, pile days 28, 1000 pilots -> 80 datacores per online day (~13 in 4 h).
// The factories' bills want 1,000 Mechanical Engineering, so at the real speed every unit goes to the bills.
function run({ speed, hours = 4 } = {}) {
  const cache = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  const pool = createFactionResources({
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      if (id.lastIndexOf("/") > 0) return null;
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => {},
    authorize: (employer, station) => employer.corporationID === empire.corporationID && station === STATION,
  });
  const bills = [{ productTypeID: 1, datacores: [{ typeID: MECH, quantity: 1_000 }] }];
  const credits = [];
  const realCredit = pool.credit.bind(pool);
  pool.credit = request => { credits.push(request); return realCredit(request); };
  const accrual = createExoticAccrual({ pool, catalog,
    factions: () => [{ factionID: empire.factionID, pirate: false }], roster: () => 1_000,
    demand: () => ({ weights: new Map([[MECH, 1]]), lotFloor: 1 }),
    sourceBase: () => ({ stationID: STATION, corporationID: empire.corporationID }),
    employerAt: (_f, stationID) => stationID === STATION ? empire.corporationID : 0,
    priority: () => ({ bills: [], held: new Map() }),
    datacoreMultiplier: () => 10, salePileDays: () => 28,
    ordinary: (factionID, stationID) => ({ bills, choose: (units, _reserved, credited = []) => {
      const held = new Map([[MECH, salePile.billAvailable(pool, factionID, MECH, stationID)]]);
      for (const item of credited) held.set(item.typeID, (held.get(item.typeID) || 0) + item.quantity);
      return chooseBills(units, bills, held);
    } }),
    ...(speed === undefined ? {} : { accrualSpeed: () => speed }),
    onFailure: (_item, error) => { throw error; } });
  accrual.review(0, 1_000_000);
  for (let minute = 5; minute <= hours * 60; minute += 5) accrual.review(minute * 60_000, 1_000_000 + minute * 60_000);
  const row = pool.readExoticSource(`${empire.factionID}:datacore`);
  const pile = Object.values(row.saleHeld || {}).reduce((sum, n) => sum + n, 0);
  const stock = NAMES.map((_, i) => pool.available(empire.factionID, 9000 + i, STATION)).reduce((a, b) => a + b, 0);
  const credited = credits.flatMap(c => c.items).reduce((sum, item) => sum + item.quantity, 0);
  return { row, pile, stock, credited, credits, status: accrual.status() };
}

test("unset: the real accrual, bills take everything, no sale pile in 4 h (why the run needs the speed-up)", () => {
  const plain = run();
  assert.ok(plain.row.generated >= 12 && plain.row.generated <= 14, `~13 datacores in 4 h, got ${plain.row.generated}`);
  assert.equal(plain.pile, 0);
  assert.deepEqual(run({ speed: 1 }).row.generated, plain.row.generated, "speed 1 is exactly the real accrual");
});

test("speed 100: the same accrual path credits a sale pile through real lot credits (nothing written directly)", () => {
  const fast = run({ speed: 100 });
  assert.ok(fast.row.generated > 1_000, `bills (1,000) filled first, got ${fast.row.generated}`);
  assert.ok(fast.pile > 0, "the excess went to the sale pile");
  assert.equal(fast.credited, fast.row.generated, "every unit came through pool.credit lots");
  assert.equal(fast.stock, fast.row.generated, "stock equals the credited lots: no goods from elsewhere");
  assert.ok(fast.credits.every(c => /^exotic:\d+:datacore:\d+$/.test(c.token)), "the real lot tokens");
  assert.ok(fast.pile <= policy.salePileCap(80, 28), "the pile cap is the real one (not scaled)");
  assert.equal(fast.row.lastRatePerDay, 80, "the reported rate is the real rate");
});

test("the env gate: unset -> 1 with no log; source checkout -> the value; install -> refused", () => {
  const NAME = policy.DATACORE_ACCRUAL_TEST_ENV;
  assert.equal(NAME, "EVEJS_LIVING_ECONOMY_DATACORE_ACCRUAL_TEST_MULTIPLIER");
  const lines = [];
  const read = (env, exists) => { policy.resetDatacoreAccrualTestForTests();
    return policy.datacoreAccrualTestMultiplier({ env, exists, warn: line => lines.push(line) }); };
  assert.equal(read({}, () => true), 1);
  assert.equal(lines.length, 0, "unset logs nothing");
  assert.equal(read({ [NAME]: "50" }, () => true), 50);
  assert.equal(read({ [NAME]: "50" }, () => false), 1, "no .git: refused");
  assert.match(lines.at(-1), /refused: test-only/);
  assert.equal(read({ [NAME]: "0" }, () => true), 1, "malformed: refused");
  assert.equal(read({ [NAME]: "1001" }, () => true), 1, "above 1000: refused");
  policy.resetDatacoreAccrualTestForTests();
  lines.length = 0;
  assert.equal(policy.datacoreAccrualTestMultiplier({ env: { [NAME]: "7" }, exists: () => true, warn: l => lines.push(l) }), 7);
  assert.equal(policy.datacoreAccrualTestMultiplier({ env: {}, exists: () => true, warn: l => lines.push(l) }), 7,
    "decided once per process");
  assert.equal(lines.length, 1, "one log line per process");
  policy.resetDatacoreAccrualTestForTests();
});
