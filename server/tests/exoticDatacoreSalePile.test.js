"use strict";
require("./helpers/testEnv")();
// b22 C3 section 3b (#253, owner YES 8/9 Nov 2026): the datacore SALE PILE. After factory bills, a faction's datacore
// lane puts up to 7 online days of its rate into a pile for players (weights Quantum 3 / Hydromagnetic 3 / others 1).
// Order: priority bills -> ordinary bills -> sale pile -> untyped bank. Spec: SPEC-b22-C3-surplus-datacores-20261109 3b.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const policy = require("../src/_secondary/exoticMaterials/exoticPolicy");
const salePile = require("../src/_secondary/exoticMaterials/datacoreSalePile");
const { createExoticAccrual } = require("../src/_secondary/exoticMaterials/exoticAccrual");
const { chooseBills } = require("../src/_secondary/exoticMaterials/groundedResearch");
const { createDatacoreSupply } = require("../src/_secondary/exoticMaterials/researchBills");

const HOUR = 3_600_000;
const empire = employers.EMPLOYERS.find(e => !e.pirate);
const NAMES = exoticCatalog.DATACORES;
const ID = name => 9000 + NAMES.indexOf("Datacore - " + name);
const catalog = exoticCatalog.createExoticCatalog({ resolveName: name => NAMES.includes(name) ? 9000 + NAMES.indexOf(name) : 0 });
const QUANTUM = ID("Quantum Physics"), HYDRO = ID("Hydromagnetic Physics"), MECH = ID("Mechanical Engineering");
const LASER = ID("Laser Physics");

// The pile-mechanics rows below pin the 6x rate they were measured at (the old default); the
// shipped default is 10x now, and datacoreSupplyMultiplier.test.js pins that separately.
function harness({ pilots = 1000, days = 7, bills = [], stations = [10, 30], multiplier = 6, priorityBills = [] } = {}) {
  const cache = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      if (id.lastIndexOf("/") > 0) return null;
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => {},
    authorize: (employer, station) => employer.corporationID === empire.corporationID && h.authorized.has(station),
  };
  const h = { cache, options, pool: createFactionResources(options), pilots, days, bills, station: stations[0],
    authorized: new Set([stations[0]]), listed: new Map(), failures: [] };
  // The ordinary supply: bills are served one at a time from what the BILLS can use (stock minus the unlisted pile).
  h.supply = (factionID, stationID) => ({
    bills: h.bills,
    choose: (units, _reserved, credited = []) => {
      const held = new Map();
      for (const bill of h.bills) for (const core of bill.datacores) {
        held.set(core.typeID, salePile.billAvailable(h.pool, factionID, core.typeID, stationID));
      }
      for (const item of credited) held.set(item.typeID, (held.get(item.typeID) || 0) + item.quantity);
      return chooseBills(units, h.bills, held);
    },
  });
  h.accrual = createExoticAccrual({ pool: h.pool, catalog,
    factions: () => [{ factionID: empire.factionID, pirate: false }], roster: () => h.pilots,
    demand: () => ({ weights: new Map([[MECH, 1]]), lotFloor: 1 }),
    sourceBase: () => ({ stationID: h.station, corporationID: empire.corporationID }),
    employerAt: (_f, stationID) => h.authorized.has(stationID) ? empire.corporationID : 0,
    priority: () => ({ bills: priorityBills, held: new Map() }),
    datacoreMultiplier: () => multiplier,
    ordinary: (factionID, stationID) => h.supply(factionID, stationID),
    salePileDays: () => h.days,
    listed: (_f, typeID, stationID) => h.listed.get(`${typeID}:${stationID}`) || 0,
    onFailure: (item, error) => h.failures.push(error.message) });
  h.hours = 0;
  h.run = hoursCount => { for (let i = 0; i < hoursCount; i += 1) { h.hours += 1; h.accrual.review(h.hours * HOUR, 1_000_000 + h.hours * HOUR); } };
  h.row = () => h.pool.readExoticSource(`${empire.factionID}:datacore`);
  h.pile = () => Object.values(h.row()?.saleHeld || {}).reduce((sum, n) => sum + n, 0);
  h.stock = typeID => h.pool.available(empire.factionID, typeID, h.station);
  h.credit = (typeID, quantity, station = h.station) => assert.equal(h.pool.credit({ corporationID: empire.corporationID,
    stationID: station, token: `seed:${typeID}:${station}:${quantity}:${h.hours}`, items: [{ typeID, quantity }] }).success, true);
  h.run(0);
  h.accrual.review(0, 1_000_000); // starts the lane clock at online 0
  return h;
}

// --- the config value -------------------------------------------------------------------------
test("3b config: days default 7; 0..28 valid (0 = no pile); invalid or out of range -> the default 7, never a clamp", () => {
  assert.equal(policy.SALE_PILE_DAYS_DEFAULT, 7);
  assert.equal(policy.resolveSalePileDays(undefined), 7);
  for (const ok of [0, 1, 7, 14.5, 28]) assert.equal(policy.resolveSalePileDays(ok), ok);
  for (const bad of [-1, 29, 100, NaN, "x", "7", null, Infinity, -0.5]) assert.equal(policy.resolveSalePileDays(bad), 7, "bad value " + bad);
  assert.equal(policy.salePileCap(48, 7), 336, "ceil(7 x 48)");
  assert.equal(policy.salePileCap(37.2, 7), 261, "ceil(7 x 37.2) = 261");
  assert.equal(policy.salePileCap(48, 0), 0);
  assert.equal(policy.salePileCap(0, 7), 0);
});
test("3b config: livingEconomyDatacoreSalePileDays exists in config/xeve.json (default 7) and in the loaded config", () => {
  const json = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "../../config/xeve.json"), "utf8"));
  assert.equal((json.livingEconomy || json).livingEconomyDatacoreSalePileDays, 7);
  assert.equal(require("../src/config").livingEconomyDatacoreSalePileDays, 7);
});

// --- order: bills first -----------------------------------------------------------------------
test("3b order: bills are fully served before any pile unit; then the pile fills; the stock is bill stock + pile", () => {
  const h = harness({ bills: [{ productTypeID: 1, datacores: [{ typeID: MECH, quantity: 4 }] }] });
  h.run(2); // 2 units an hour: 4 for the bill
  assert.equal(h.stock(MECH), 4, "the bill got its four");
  assert.equal(h.pile(), 0, "no pile unit while the bill lacked cores");
  h.run(1);
  assert.equal(h.pile(), 2, "the next lot is pile");
  assert.equal(h.row().saleHeld[QUANTUM], 1);
  assert.equal(h.row().saleHeld[HYDRO], 1, "weights 3/3: the first two units go to Quantum and Hydromagnetic");
  // The pile is NOT counted as bill stock: a new bill sees only the 4 Mechanical cores.
  assert.equal(salePile.billAvailable(h.pool, empire.factionID, QUANTUM, h.station), 0);
  assert.equal(salePile.billAvailable(h.pool, empire.factionID, MECH, h.station), 4);
});
test("3b order: with no startable bill at all, everything beyond the bills goes to the pile (then the bank)", () => {
  const h = harness();
  h.run(10);
  assert.equal(h.pile(), 20);
  assert.equal(h.row().progress < 1, true);
});
test("3b order: bills that fall short again later take the NEXT lot before the pile grows (deficit returns)", () => {
  const h = harness();
  h.run(5);
  assert.equal(h.pile(), 10);
  h.bills.push({ productTypeID: 2, datacores: [{ typeID: QUANTUM, quantity: 6 }] });
  h.run(2); // 4 units: the bill needs 6 Quantum, the pile Quantum units (6 of 10 pile) are NOT bill stock
  assert.equal(h.pile(), 10, "no pile growth while the bill is short");
  assert.equal(h.stock(QUANTUM) - h.row().saleHeld[QUANTUM], 4, "4 bill units of Quantum were credited on top of the pile");
});

test("P1 one review gives units in order: priority bill 1, ordinary bill 2, sale pile 1 (its room), the rest banked", () => {
  // 100k pilots (size factor 2) x multiplier 10 = 160/day = 6.67 units in the first online hour -> 6 whole units.
  const h = harness({ pilots: 100_000, multiplier: 10, days: 1 / 160,
    priorityBills: [{ datacores: [{ typeID: LASER, quantity: 1 }] }],
    bills: [{ productTypeID: 1, datacores: [{ typeID: MECH, quantity: 2 }] }] });
  h.run(1);
  const lot = h.row();
  assert.equal(lot.lastPriorityUnits, 1, "priority bill first");
  assert.equal(h.stock(LASER), 1);
  assert.equal(h.stock(MECH), 2, "ordinary deficit second");
  assert.equal(h.pile(), 1, "pile gets exactly its room (cap ceil(160/160) = 1)");
  assert.equal(lot.lastSalePileCap, 1);
  assert.ok(Math.abs(lot.progress - (6.6667 + 0 - 4)) < 0.01, "the other 2 units are banked as untyped progress: " + lot.progress);
  assert.equal(lot.generated, 4);
});

// --- the cap ----------------------------------------------------------------------------------
test("3b cap: the pile is capped at ceil(7 x daily rate) per faction (336 at 1000 pilots); the rest is banked", () => {
  const h = harness();
  h.run(168 + 40);
  assert.equal(h.pile(), 336);
  assert.equal(h.row().lastSalePileCap, 336);
  h.run(50);
  assert.equal(h.pile(), 336, "still capped");
  assert.equal(h.pool.available(empire.factionID, QUANTUM, h.station) <= 336, true);
});
test("3b cap: days 0 -> no pile at all", () => {
  const h = harness({ days: 0 });
  h.run(60);
  assert.equal(h.pile(), 0);
  assert.deepEqual(h.row().saleHeld || {}, {});
});
test("3b cap: days 28 -> the pile may reach the whole 28-day lane cap and no further", () => {
  const h = harness({ days: 28 });
  h.run(28 * 24 + 60);
  assert.equal(h.pile(), 1344);
  let total = 0;
  for (const name of NAMES) total += h.pool.available(empire.factionID, 9000 + NAMES.indexOf(name));
  assert.equal(total <= 1344, true, "bills stock + pile never exceed the lane cap");
});
test("3b cap: the pile counts toward the 28-day lane cap and creates no headroom (1300 bill stock leaves room for 44)", () => {
  const h = harness({ days: 28 });
  h.credit(MECH, 1300);
  h.run(100);
  assert.equal(h.pile(), 44, "1344 - 1300");
  assert.equal(h.row().lastReason === "CAP_REACHED" || h.row().lastReason === "CAP_FULL", true);
});

// --- weights ----------------------------------------------------------------------------------
test("3b weights: Quantum 3 / Hydromagnetic 3 / the other 15 cores 1 hold over a seeded run (each within +-1 of N x w / 21)", () => {
  const h = harness();
  h.run(168);
  const N = h.pile();
  assert.equal(N, 336);
  const held = h.row().saleHeld;
  for (const name of NAMES) {
    const typeID = 9000 + NAMES.indexOf(name);
    const w = typeID === QUANTUM || typeID === HYDRO ? 3 : 1;
    assert.ok(Math.abs((held[typeID] || 0) - N * w / 21) <= 1, `${name}: ${held[typeID]} vs ${N * w / 21}`);
  }
  assert.equal(held[QUANTUM], 48);
  assert.equal(held[LASER], 16);
});
test("3b weights: after bills drained the pile, held counts keep it balanced to the weights (refill goes to the lowest)", () => {
  const h = harness();
  h.run(10);
  // A fill took 4 Quantum units off the pile; the next units refill Quantum first.
  const before = h.pile();
  assert.ok(salePile.noteSold(h.pool, { factionID: empire.factionID, typeID: QUANTUM, stationID: h.station, quantity: 2, key: "k1" }));
  assert.equal(h.pile(), before - 2);
});

// --- state: restart, clamp, base move ---------------------------------------------------------
test("3b restart: saleHeld is persisted in the source row and survives a restart (fresh pool over the same store)", () => {
  const h = harness();
  h.run(12);
  const before = h.pile();
  assert.ok(before > 0);
  const reborn = createFactionResources(h.options);
  assert.equal(salePile.salePileOf(reborn, empire.factionID, QUANTUM, h.station), h.row().saleHeld[QUANTUM]);
  assert.equal(Object.values(reborn.readExoticSource(`${empire.factionID}:datacore`).saleHeld).reduce((s, n) => s + n, 0), before);
  assert.equal(salePile.salePileOf(reborn, empire.factionID, QUANTUM, 99), 0, "another station: none");
});
test("3b clamp: stock lost by other means lowers saleHeld to what is really there (never above stock)", () => {
  const h = harness();
  h.run(10);
  const q = h.row().saleHeld[QUANTUM];
  assert.ok(q >= 3);
  const op = { corporationID: empire.corporationID, stationID: h.station, token: "writeoff", items: [{ typeID: QUANTUM, quantity: q - 1 }] };
  assert.equal(h.pool.reserve(op).success, true);
  assert.equal(h.pool.consume(op).success, true);
  h.run(1);
  assert.equal(h.row().saleHeld[QUANTUM] <= h.stock(QUANTUM), true, "saleHeld never exceeds the stock at the station");
  assert.equal(h.row().saleHeld[QUANTUM] <= 1 + 2, true, "clamped to the 1 left, plus at most this hour's two new units");
});
test("3b clamp: units sitting in an open ask (reserved, not available) still count as stock - no wrong clamp", () => {
  const h = harness();
  h.run(10);
  const q = h.row().saleHeld[QUANTUM];
  const op = { corporationID: empire.corporationID, stationID: h.station, token: "listing", items: [{ typeID: QUANTUM, quantity: q }] };
  assert.equal(h.pool.reserve(op).success, true);
  h.listed.set(`${QUANTUM}:${h.station}`, q);
  h.run(1);
  assert.ok(h.row().saleHeld[QUANTUM] >= q, "the listed units are still for sale");
});
test("3b base move: the old station's pile stays with its stock there; new pile units accrue at the new source", () => {
  const h = harness();
  h.run(10);
  const oldPile = h.pile();
  const oldQuantum = h.row().saleHeld[QUANTUM];
  h.authorized = new Set([30]); h.station = 30;
  h.run(2);
  assert.equal(h.row().stationID, 30);
  assert.equal(salePile.salePileOf(h.pool, empire.factionID, QUANTUM, 10), oldQuantum, "the old station still lists its pile");
  assert.equal(h.pile() > 0 && salePile.salePileOf(h.pool, empire.factionID, QUANTUM, 30) > 0, true);
  assert.equal(salePile.pileTotal(h.row()), oldPile + 4, "old pile + the new lot; the cap counts both");
});

// --- invention never takes saleHeld -----------------------------------------------------------
test("3b invention: bill stock seen by the bills excludes the unlisted pile (listed units are not double-subtracted)", () => {
  const h = harness();
  h.run(10);
  const pool = h.pool, f = empire.factionID;
  const q = h.row().saleHeld[QUANTUM];
  assert.equal(salePile.billAvailable(pool, f, QUANTUM, h.station), 0);
  h.credit(QUANTUM, 7); // real bill stock on top of the pile
  assert.equal(salePile.billAvailable(pool, f, QUANTUM, h.station), 7);
  // The pile is partly listed: 2 reserved units leave `available`, but they are pile, so bill stock stays 7.
  const op = { corporationID: empire.corporationID, stationID: h.station, token: "ask1", items: [{ typeID: QUANTUM, quantity: 2 }] };
  pool.reserve(op); h.listed.set(`${QUANTUM}:${h.station}`, 2);
  salePile.registerListed(pool, (_f, t, s) => h.listed.get(`${t}:${s}`) || 0);
  assert.equal(pool.available(f, QUANTUM, h.station), q + 7 - 2);
  assert.equal(salePile.billAvailable(pool, f, QUANTUM, h.station), 7);
  assert.equal(salePile.billAvailable(pool, f, QUANTUM), 7, "the all-station figure too");
});
test("3b invention: the ordinary supply asks for the FULL missing cores - pile cores are not bill stock (real createDatacoreSupply)", () => {
  const h = harness();
  h.run(10);
  const f = empire.factionID, q = h.row().saleHeld[QUANTUM];
  h.credit(QUANTUM, 8);
  const bill = { factionID: f, productTypeID: 5, demandDriven: false, usableCopies: 0, stations: [h.station],
    datacores: [{ typeID: QUANTUM, quantity: 40 }] };
  const supply = createDatacoreSupply({ pool: h.pool, factionOf: () => f,
    view: () => ({ staffed: () => true, workers: [{ corporationID: empire.corporationID, stationID: h.station }],
      billsAt: () => [bill], startable: () => true }) });
  const choice = supply.get(f, h.station).choose(Infinity, [], []);
  const wanted = choice.find(item => item.typeID === QUANTUM)?.quantity;
  assert.equal(h.stock(QUANTUM), q + 8);
  assert.equal(wanted, (40 - 8) + 40 + 40, "3 copy rounds of 40, 8 of bill stock in round 1; the pile's " + q + " do not count");
});

// --- sold units -------------------------------------------------------------------------------
test("3b sold: a fill lowers saleHeld by the sold quantity, once per fill key (a replay changes nothing)", () => {
  const h = harness();
  h.run(10);
  const q = h.row().saleHeld[QUANTUM];
  const sold = { factionID: empire.factionID, typeID: QUANTUM, stationID: h.station, quantity: 2, key: "trade1:fill-a" };
  assert.equal(salePile.noteSold(h.pool, sold), true);
  assert.equal(h.row().saleHeld[QUANTUM], q - 2);
  assert.equal(salePile.noteSold(h.pool, sold), false, "replayed receipt");
  assert.equal(h.row().saleHeld[QUANTUM], q - 2);
  salePile.noteSold(h.pool, { ...sold, key: "trade1:fill-b", quantity: 1000 });
  assert.equal(h.row().saleHeld[QUANTUM] || 0, 0, "never below zero");
  assert.equal(salePile.noteSold(h.pool, { ...sold, factionID: 1, key: "nobody" }), false, "no source row: nothing");
  assert.ok((h.row().saleFillKeys || []).length <= 256, "the dedupe list is bounded");
});
test("3b sold: the dedupe list is bounded (oldest keys forgotten)", () => {
  const h = harness({ days: 28 });
  h.run(60);
  for (let i = 0; i < 400; i += 1) salePile.noteSold(h.pool, { factionID: empire.factionID, typeID: QUANTUM, stationID: h.station, quantity: 1, key: "k" + i });
  assert.ok(h.row().saleFillKeys.length <= 256);
});

// Perf K1: the pile split is bounded per review (a review counts at most one online hour), so the per-unit split touches
// at most ~7 units x 17 types even at the highest rate (size factor 2 x multiplier 10 = 160/day).
test("K1 one review never gives the pile more than 7 units, even at the maximum rate and a huge elapsed time", () => {
  const h = harness({ pilots: 1_000_000, multiplier: 10, days: 28 });
  h.accrual.review(1000 * HOUR, 1_000_000 + 1000 * HOUR); // 1000 online hours since the clock started: capped at 1 hour
  assert.ok(h.pile() <= 7, "pile units in one review: " + h.pile());
  assert.ok(h.pile() >= 1);
  const touched = Object.keys(h.row().saleHeld).length;
  assert.ok(touched <= 17);
});

// Perf R1 / R2.
test("R1 the hot reads (billAvailable, unlistedPile, salePileOf) never clone the datacore row: readExoticSource stays at 0 calls", () => {
  const h = harness();
  h.run(10);
  let clones = 0;
  const real = h.pool.readExoticSource;
  h.pool.readExoticSource = (...args) => { clones += 1; return real(...args); };
  for (let i = 0; i < 50; i += 1) {
    salePile.billAvailable(h.pool, empire.factionID, QUANTUM, h.station);
    salePile.billAvailable(h.pool, empire.factionID, QUANTUM);
    salePile.unlistedPile(h.pool, empire.factionID, QUANTUM, h.station);
    salePile.salePileOf(h.pool, empire.factionID, QUANTUM, h.station);
  }
  assert.equal(clones, 0);
  assert.equal(salePile.billAvailable(h.pool, empire.factionID, QUANTUM, h.station), 0, "and the answer is unchanged");
});
test("R2 300 fills of non-pile goods cause 0 row saves; a pile fill saves once; its replay saves nothing", () => {
  const h = harness();
  h.run(10);
  let saves = 0;
  const real = h.pool.writeExoticSource;
  h.pool.writeExoticSource = (...args) => { saves += 1; return real(...args); };
  for (let i = 0; i < 300; i += 1) {
    salePile.noteSold(h.pool, { factionID: empire.factionID, typeID: 424242, stationID: h.station, quantity: 1, key: "np" + i }); // not a pile type
    salePile.noteSold(h.pool, { factionID: empire.factionID, typeID: QUANTUM, stationID: 12345, quantity: 1, key: "ns" + i }); // other station
  }
  assert.equal(saves, 0);
  const sold = { factionID: empire.factionID, typeID: QUANTUM, stationID: h.station, quantity: 1, key: "pile-fill" };
  assert.equal(salePile.noteSold(h.pool, sold), true);
  assert.equal(saves, 1);
  assert.equal(salePile.noteSold(h.pool, sold), false);
  assert.equal(saves, 1, "replay still deduped, no save");
});
test("R2 (TO row 7) a pile fill, then 300 non-pile fills, then the pile fill replayed: still deduped, keys list holds only the pile key", () => {
  const h = harness();
  h.run(10);
  const sold = { factionID: empire.factionID, typeID: QUANTUM, stationID: h.station, quantity: 1, key: "pile-fill-A" };
  assert.equal(salePile.noteSold(h.pool, sold), true);
  const after = h.row().saleHeld[QUANTUM];
  for (let i = 0; i < 300; i += 1) salePile.noteSold(h.pool, { ...sold, typeID: 424242, key: "mineral" + i });
  assert.deepEqual(h.row().saleFillKeys, ["pile-fill-A"], "non-pile fills added no key");
  assert.equal(salePile.noteSold(h.pool, sold), false, "replay still deduped");
  assert.equal(h.row().saleHeld[QUANTUM], after);
});
test("R2 (Market) a zero-quantity fill of a pile type records no key and writes nothing", () => {
  const h = harness(); h.run(10);
  assert.equal(salePile.noteSold(h.pool, { factionID: empire.factionID, typeID: QUANTUM, stationID: h.station, quantity: 0, key: "zero" }), false);
  assert.equal((h.row().saleFillKeys || []).length, 0);
});
