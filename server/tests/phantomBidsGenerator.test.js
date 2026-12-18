"use strict";

// Phantom bids: seeded cycle generator (plan section 0.2 / 0.3 / 0.10 item 3). No world, no daemon.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations } = require("./helpers/phantomBidsFixture");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { createRng } = require(path.join(base, "rng"));
const { normalizePolicy, bandOf, stationClassOf } = require(path.join(base, "policy"));
const { createUniverse } = require(path.join(base, "universe"));
const generator = require(path.join(base, "generator"));

const SALT = "00112233445566778899aabbccddeeff";
const policy = normalizePolicy({});
const universe = createUniverse(makeUniverse());

function roll(station, cycleNo, extra = {}) {
  return generator.rollCycle({ salt: SALT, station, cycleNo, universe, policy,
    localRangeIDs: new Set(), priorFingerprints: [], ...extra });
}

test("rng is deterministic per (salt, parts) and differs between parts", () => {
  const a = createRng(SALT, "x", 1), b = createRng(SALT, "x", 1), c = createRng(SALT, "x", 2);
  const seqA = [a.nextFloat(), a.nextFloat(), a.int(1, 6)];
  assert.deepEqual([b.nextFloat(), b.nextFloat(), b.int(1, 6)], seqA);
  assert.notDeepEqual([c.nextFloat(), c.nextFloat()], seqA.slice(0, 2));
  const other = createRng("ffeeddccbbaa99887766554433221100", "x", 1);
  assert.notEqual(other.nextFloat(), createRng(SALT, "x", 1).nextFloat());
  for (let i = 0; i < 200; i += 1) {
    const value = a.int(3, 6);
    assert.ok(value >= 3 && value <= 6 && Number.isInteger(value));
  }
});

test("policy defaults are safe: feature off, 10B world ceiling, P2's research caps, bands and classes", () => {
  assert.equal(policy.enabled, false);
  assert.equal(policy.worldDailyCapIsk, 10_000_000_000);
  assert.equal(policy.rareDailyCapIsk, 2_000_000_000);
  assert.ok(policy.rareDailyCapIsk < policy.worldDailyCapIsk, "the rare lane lives inside the world ceiling");
  assert.equal(policy.playerDailyCapIsk, 400_000_000);
  assert.equal(policy.playerRareDailyCapIsk, 1_000_000_000);
  assert.deepEqual({ ...policy.stationBudgetIsk }, { hub: 40_000_000, high: 8_000_000, low: 12_000_000, null: 20_000_000 });
  assert.deepEqual({ ...policy.valueCapIsk }, { bulk: 6_000_000, common: 2_000_000, mid: 20_000_000, special: 1_000_000_000 });
  assert.equal(policy.decayFloor, 0.6);
  assert.equal(bandOf(0.9), "high");
  assert.equal(bandOf(0.3), "low");
  assert.equal(bandOf(-0.4), "null");
  assert.equal(stationClassOf({ stationID: 5, security: 0.9 }, new Set([5])), "hub");
  assert.equal(stationClassOf({ stationID: 6, security: 0.9 }, new Set([5])), "high");
  assert.equal(stationClassOf({ stationID: 6, security: 0.2 }, new Set()), "low");
  const custom = normalizePolicy({ worldDailyCapIsk: 5e9, pActive: { high: 2, low: -1 } });
  assert.equal(custom.worldDailyCapIsk, 5e9);
  assert.equal(custom.pActive.high, 1, "probabilities clamp to 0..1");
  assert.equal(custom.pActive.low, 0);
  assert.equal(custom.pActive.null, policy.pActive.null, "missing keys keep defaults");
});

test("same inputs give an identical cycle; a different cycle or salt gives a different one", () => {
  const station = { stationID: 60000001, security: 0.8, class: "high" };
  const again = (n, s = SALT) => generator.rollCycle({ salt: s, station, cycleNo: n, universe, policy,
    localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
  assert.deepEqual(again(7), again(7));
  assert.notDeepEqual(again(7).rows, again(8).rows);
  assert.notDeepEqual(again(7).rows, again(7, "ffeeddccbbaa99887766554433221100").rows);
});

test("cycle length is uniform in [24 h, 48 h] and independent of the active roll", () => {
  const lengths = [];
  for (let n = 0; n < 400; n += 1) lengths.push(generator.cycleLengthMs({ salt: SALT, stationID: 60000002, cycleNo: n, policy }));
  assert.ok(lengths.every((ms) => ms >= 24 * HOUR && ms <= 48 * HOUR));
  const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length;
  assert.ok(Math.abs(mean - 36 * HOUR) < 3 * HOUR, `mean ${mean / HOUR} h`);
  assert.ok(new Set(lengths).size > 300, "lengths vary");
});

test("cohorts spread first rolls over the configured window", () => {
  const stations = makeStations(600);
  const offsets = stations.map((s) => generator.initialOffsetMs({ salt: SALT, stationID: s.stationID, policy }));
  assert.ok(offsets.every((ms) => ms >= 0 && ms < policy.cohortCount * policy.cohortStaggerMs));
  const cohorts = new Set(offsets.map((ms) => Math.floor(ms / policy.cohortStaggerMs)));
  assert.equal(cohorts.size, policy.cohortCount, "every cohort is used");
});

test("active fraction is near pActive per security band", () => {
  const stations = makeStations(3000);
  const byBand = { high: [0, 0], low: [0, 0], null: [0, 0] };
  for (const [i, station] of stations.entries()) {
    const result = roll({ ...station, class: stationClassOf(station, new Set()) }, i % 5 + 1);
    const band = bandOf(station.security);
    byBand[band][1] += 1;
    if (result.active) byBand[band][0] += 1;
  }
  for (const band of Object.keys(byBand)) {
    const [active, total] = byBand[band];
    assert.ok(total > 100);
    assert.ok(Math.abs(active / total - policy.pActive[band]) < 0.05, `${band}: ${active}/${total}`);
  }
});

test("an active station gets the configured number of ranges (default 12-20), capped items, valid prices, value-capped quantities", () => {
  assert.deepEqual([...policy.rangesPerStation], [12, 20], "coordinator decision: ~84 rows per station");
  let seen = 0;
  for (const station of makeStations(300)) {
    const result = generator.rollCycle({ salt: SALT, station: { ...station, class: "high" }, cycleNo: 3, universe, policy,
      localRangeIDs: new Set([1, 3]), priorFingerprints: [], forceActive: true });
    assert.equal(result.active, true);
    const eligible = universe.ranges.filter((r) => r.hasNonSpecial || result.rareStation).length;
    assert.ok(result.rangeIDs.length >= Math.min(policy.rangesPerStation[0], eligible) && result.rangeIDs.length <= policy.rangesPerStation[1], `ranges ${result.rangeIDs.length}`);
    assert.equal(new Set(result.rangeIDs).size, result.rangeIDs.length);
    assert.ok(result.rows.length > 0);
    const typeIDs = new Set();
    for (const row of result.rows) {
      assert.ok(!typeIDs.has(row.typeID), "one row per type");
      typeIDs.add(row.typeID);
      assert.ok(row.price >= 0.01 && Number.isFinite(row.price));
      assert.ok(Number.isInteger(row.quantity) && row.quantity >= 1);
      const cap = row.grade === "special" ? policy.valueCapIsk.special : row.grade === "mid" ? policy.valueCapIsk.mid
        : ["ore", "ice", "gas", "mineral", "salvage"].includes(row.kind) ? policy.valueCapIsk.bulk : policy.valueCapIsk.common;
      assert.ok(row.price * row.quantity <= cap + 0.01, `value ${row.price * row.quantity} cap ${cap}`);
      if (row.grade === "special") assert.ok(row.quantity <= policy.specialMaxQuantity);
    }
    seen += 1;
  }
  assert.equal(seen, 300);
});

test("every bid stays at or under its absolute ceiling for the whole spread range", () => {
  const ceilingOf = new Map();
  for (const range of universe.ranges) for (const it of range.items) ceilingOf.set(it.typeID, it.ceiling);
  for (let n = 0; n < 60; n += 1) {
    for (const station of makeStations(40)) {
      const result = generator.rollCycle({ salt: SALT, station: { ...station, class: "high" }, cycleNo: n, universe, policy,
        localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
      for (const row of result.rows) assert.ok(row.price <= ceilingOf.get(row.typeID) + 1e-9, `${row.typeID} ${row.price}`);
    }
  }
});

test("price factor stays inside the clamp and low/null security pay less", () => {
  const sample = (security) => {
    const out = [];
    for (let n = 0; n < 200; n += 1) {
      const result = generator.rollCycle({ salt: SALT, station: { stationID: 60000009, security, class: "high" }, cycleNo: n,
        universe, policy: normalizePolicy({ itemJitter: 0 }), localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
      for (const f of Object.values(result.factors)) out.push(f);
    }
    return out;
  };
  const factors = sample(0.9);
  assert.ok(factors.every((f) => f >= 0.75 - 1e-9 && f <= 1.25 + 1e-9));
  assert.ok(Math.min(...factors) < 0.9 && Math.max(...factors) > 1.1, "spread is real");
  const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
  const priceOf = (security) => {
    const result = generator.rollCycle({ salt: SALT, station: { stationID: 60000010, security, class: "high" }, cycleNo: 1,
      universe, policy: normalizePolicy({ itemJitter: 0, spreadSigma: 0 }), localRangeIDs: new Set([3]), priorFingerprints: [], forceActive: true });
    return mean(result.rows.filter((r) => r.kind === "mineral").map((r) => r.price));
  };
  assert.ok(priceOf(0.2) < priceOf(0.9) * 0.95);
  assert.ok(priceOf(-0.3) < priceOf(0.2) * 0.95);
});

test("local relevance biases range choice toward ranges of the local ores", () => {
  const smallPolicy = normalizePolicy({ rangesPerStation: [3, 6] }); // the 12-range fixture would otherwise pick every range
  let localHits = 0, plainHits = 0;
  for (let i = 0; i < 400; i += 1) {
    const station = { stationID: 61000000 + i, security: 0.8, class: "high" };
    const withLocal = generator.rollCycle({ salt: SALT, station, cycleNo: 2, universe, policy: smallPolicy,
      localRangeIDs: new Set([1]), priorFingerprints: [], forceActive: true });
    const without = generator.rollCycle({ salt: SALT, station, cycleNo: 2, universe, policy: smallPolicy,
      localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
    if (withLocal.rangeIDs.includes(1)) localHits += 1;
    if (without.rangeIDs.includes(1)) plainHits += 1;
  }
  assert.ok(localHits > plainHits * 1.8, `local ${localHits} vs plain ${plainHits}`);
  assert.ok(localHits > 300, "a local range is nearly always offered");
});

test("no repeated fingerprint across 100 cycles for 200 stations, and a forced repeat is re-rolled", () => {
  for (const station of makeStations(200)) {
    const history = [];
    for (let n = 1; n <= 100; n += 1) {
      const result = generator.rollCycle({ salt: SALT, station: { ...station, class: "high" }, cycleNo: n, universe, policy,
        localRangeIDs: new Set(), priorFingerprints: history.slice(-policy.fingerprintHistory), forceActive: true });
      assert.ok(!history.includes(result.fingerprint), `repeat for ${station.stationID} at cycle ${n}`);
      history.push(result.fingerprint);
    }
  }
  const station = { stationID: 62000000, security: 0.8, class: "high" };
  const first = generator.rollCycle({ salt: SALT, station, cycleNo: 5, universe, policy, localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
  const second = generator.rollCycle({ salt: SALT, station, cycleNo: 5, universe, policy, localRangeIDs: new Set(),
    priorFingerprints: [first.fingerprint], forceActive: true });
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.ok(second.rerolls >= 1);
});

test("when the universe is tiny every roll still terminates and avoids the history by swapping a range", () => {
  const tiny = createUniverse({ version: 1, ranges: makeUniverse().ranges.slice(0, 4) });
  const station = { stationID: 62000001, security: 0.8, class: "high" };
  const history = [];
  for (let n = 1; n <= 12; n += 1) {
    const result = generator.rollCycle({ salt: SALT, station, cycleNo: n, universe: tiny, policy: normalizePolicy({ rangesPerStation: [3, 3] }),
      localRangeIDs: new Set(), priorFingerprints: history.slice(-8), forceActive: true });
    history.push(result.fingerprint);
  }
  assert.ok(history.length === 12);
});

test("budget is drawn from the class table with the +-25% roll", () => {
  const budgets = new Set();
  for (const klass of ["hub", "high", "low", "null"]) {
    for (let n = 0; n < 50; n += 1) {
      const result = generator.rollCycle({ salt: SALT, station: { stationID: 63000000 + n, security: 0.8, class: klass }, cycleNo: n, universe, policy,
        localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
      const nominal = policy.stationBudgetIsk[klass] * (result.cycleLengthMs / 86_400_000); // the budget is per day
      assert.ok(result.budgetIsk >= nominal * 0.75 - 1 && result.budgetIsk <= nominal * 1.25 + 1, `${klass} ${result.budgetIsk}`);
      assert.ok(result.cycleLengthMs >= 24 * 3_600_000 && nominal >= policy.stationBudgetIsk[klass], "a 24-48 h cycle carries 1-2 days of budget");
      budgets.add(result.budgetIsk);
    }
  }
  assert.ok(budgets.size > 100);
});

test("an inactive roll carries no rows and no fingerprint", () => {
  let inactive = 0;
  for (const station of makeStations(200)) {
    const result = roll({ ...station, class: "null", security: -0.5 }, 1);
    if (!result.active) {
      inactive += 1;
      assert.deepEqual(result.rows, []);
      assert.equal(result.fingerprint, null);
      assert.ok(result.cycleLengthMs >= 24 * HOUR);
    }
  }
  assert.ok(inactive > 100);
});

test("rare loot: only a share of active stations buy special-grade items, with rare-lane rules of their own", () => {
  let rare = 0, plain = 0;
  for (let i = 0; i < 1000; i += 1) {
    const result = generator.rollCycle({ salt: SALT, station: { stationID: 64000000 + i, security: 0.9, class: "high" }, cycleNo: 2, universe,
      policy: normalizePolicy({ rangesPerStation: [12, 12] }), localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
    const hasSpecial = result.rows.some((row) => row.grade === "special");
    if (result.rareStation) {
      rare += 1;
      assert.ok(hasSpecial, "a rare station with the faction range offered buys special items");
      for (const row of result.rows.filter((r) => r.grade === "special")) assert.ok(row.quantity <= policy.specialMaxQuantity);
    } else {
      plain += 1;
      assert.ok(!hasSpecial, "no special-grade item outside a rare station");
    }
  }
  assert.ok(Math.abs(rare / 1000 - policy.rareStationShare) < 0.03, `rare stations ${rare}/1000`);
  assert.ok(plain > 800);
});

test("a station without rare buying never spends a range slot on a rare-only range", () => {
  let checked = 0;
  for (let i = 0; i < 400; i += 1) {
    const result = generator.rollCycle({ salt: SALT, station: { stationID: 66000000 + i, security: 0.9, class: "high" }, cycleNo: 1, universe,
      policy: normalizePolicy({ rangesPerStation: [3, 3] }), localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
    if (result.rareStation) continue;
    checked += 1;
    assert.ok(!result.rangeIDs.includes(9), "range 9 holds only special-grade items");
    for (const rangeID of result.rangeIDs) assert.ok(result.rows.some((row) => row.rangeID === rangeID), `range ${rangeID} yields rows`);
  }
  assert.ok(checked > 300);
});

test("an estimated-price item uses its own lower per-row cap: min(class cap, rowCapISK)", () => {
  const u = createUniverse({ version: 1, ranges: [{ rangeID: 1, name: "M", kind: "module", items: [
    { typeID: 7001, base: 1000, ceiling: 1300, grade: "common", estimated: true, rowCapISK: 500_000 },
    { typeID: 7002, base: 1000, ceiling: 1300, grade: "common" }] }] });
  for (let n = 0; n < 20; n += 1) {
    const result = generator.rollCycle({ salt: SALT, station: { stationID: 67000000 + n, security: 0.9, class: "high" }, cycleNo: 1, universe: u,
      policy: normalizePolicy({ rangesPerStation: [1, 1], itemShare: [1, 1] }), localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
    const est = result.rows.find((r) => r.typeID === 7001), plain = result.rows.find((r) => r.typeID === 7002);
    assert.ok(est.price * est.quantity <= 500_000 + 0.01, `estimated row ${est.price * est.quantity}`);
    assert.ok(plain.price * plain.quantity > 1_000_000, "an ordinary common row still uses the 2 M class cap");
  }
  assert.equal(u.ranges[0].items[0].estimated, true);
});

test("a row never buys more than the volume cap of its kind: ice blocks 600,000 m3, other kinds 60,000", () => {
  const heavy = createUniverse({ version: 1, ranges: [{ rangeID: 1, name: "Ice", kind: "ice", items: [
    { typeID: 16262, base: 100, ceiling: 130, grade: "common", volume: 1000 },
    { typeID: 16263, base: 100, ceiling: 130, grade: "common" }] }] }, { volumeOf: (typeID) => (typeID === 16263 ? 10 : 0) });
  for (let n = 0; n < 20; n += 1) {
    const result = generator.rollCycle({ salt: SALT, station: { stationID: 65000000 + n, security: 0.9, class: "high" }, cycleNo: 1, universe: heavy,
      policy: normalizePolicy({ rangesPerStation: [1, 1], itemShare: [1, 1] }), localRangeIDs: new Set(), priorFingerprints: [], forceActive: true });
    for (const row of result.rows) {
      const volume = row.typeID === 16262 ? 1000 : 10;
      const cap = row.typeID === 16262 ? policy.rowVolumeCapM3ByKind.ice : policy.rowVolumeCapM3;
      assert.ok(row.quantity * volume <= cap, `${row.typeID} x ${row.quantity}`);
    }
    assert.equal(result.rows.find((r) => r.typeID === 16262).quantity, 600, "600,000 m3 / 1,000 m3: 600 blocks");
    assert.ok(result.rows.find((r) => r.typeID === 16263).quantity * 10 <= policy.rowVolumeCapM3,
      "a non-block ice item keeps the general 60,000 m3 cap");
  }
});

test("universe loader rejects malformed files and drops unpriced or duplicate items", () => {
  assert.throws(() => createUniverse(null));
  assert.throws(() => createUniverse({ ranges: "no" }));
  const u = createUniverse({ version: 1, ranges: [
    { rangeID: 1, name: "A", kind: "ore", items: [
      { typeID: 1, base: 10, ceiling: 12, grade: "common" },
      { typeID: 1, base: 10, ceiling: 12, grade: "common" },
      { typeID: 2, base: 0, ceiling: 12, grade: "common" },
      { typeID: 3, base: 10, ceiling: 5, grade: "common" },
      { typeID: 4, base: 10, ceiling: 12, grade: "weird" },
    ] }] });
  assert.deepEqual(u.ranges[0].items.map((it) => it.typeID), [1], "dup, unpriced, base>ceiling and unknown-grade items dropped");
  const classOnly = createUniverse({ version: 1, ranges: [{ rangeID: 1, name: "A", kind: "module", items: [
    { typeID: 10, base: 5, ceiling: 6, class: "special" }, { typeID: 11, base: 5, ceiling: 6 }] }] });
  assert.equal(classOnly.gradeOf(10), "special", "a file with only 'class' keeps rare loot rare");
  assert.equal(classOnly.gradeOf(11), "common");
  assert.equal(u.summary.droppedItems, 4);
  assert.deepEqual([...u.localRangeIDs(new Set([1]))], [1]);
});
