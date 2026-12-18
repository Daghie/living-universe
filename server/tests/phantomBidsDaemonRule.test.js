"use strict";
// N6 (owner 15 Dec 2026, A+C): the market daemon refuses a phantom row worth more than 25 M ISK that holds
// more than 2 units (phantom_buy.rs RARE_ROW_VALUE / MAX_RARE_ROW_QUANTITY, "seed_buy:value_too_high"), and one
// such row used to postpone the WHOLE station (1 h, 2 h ... 6 h). The old tests only ran a fake daemon that
// never applied that rule. A: the generator never builds such a row. C: if one slips through, that one row is
// dropped (logged) and the station still gets the rest.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo,
  daemonRowRefusal, DAEMON_RARE_ROW_VALUE, DAEMON_MAX_RARE_QUANTITY } = require("./helpers/phantomBidsFixture");

const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { normalizePolicy, DAEMON_RARE_ROW_VALUE_ISK, DAEMON_RARE_ROW_MAX_QUANTITY } = require(path.join(base, "policy"));
const { rollCycle } = require(path.join(base, "generator"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse, loadUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));

const T0 = 100 * DAY;

test("the JS copy of the daemon's row-value rule equals the Rust constants (fails if either side changes)", () => {
  assert.equal(DAEMON_RARE_ROW_VALUE_ISK, DAEMON_RARE_ROW_VALUE, "RARE_ROW_VALUE in phantom_buy.rs vs policy.js");
  assert.equal(DAEMON_RARE_ROW_MAX_QUANTITY, DAEMON_MAX_RARE_QUANTITY, "MAX_RARE_ROW_QUANTITY in phantom_buy.rs vs policy.js");
  assert.ok(fs.readFileSync(path.join(base, "policy.js"), "utf8").includes("phantom_buy.rs"), "policy.js cross-references the Rust file");
});

test("the real-rule mock refuses exactly what the daemon refuses", () => {
  assert.equal(daemonRowRefusal({ type_id: 1, price: 59_000, quantity: 600 }) && "refused", "refused");
  assert.equal(daemonRowRefusal({ type_id: 1, price: 59_000, quantity: 423 }), null, "423 x 59k = 24.96 M");
  assert.equal(daemonRowRefusal({ type_id: 1, price: 20_000_000, quantity: 2 }), null, "at most 2 units is always fine");
  assert.equal(daemonRowRefusal({ type_id: 1, price: 25_000_000, quantity: 1_000 }) && "refused", "refused");
  assert.equal(daemonRowRefusal({ type_id: 1, price: 25_000, quantity: 1_000 }), null, "exactly 25 M is allowed (rule is 'more than')");
});

// (1) every item of the REAL phantom universe, priced at its ceiling and at lower fractions of it.
test("generator: no row of the real universe breaks the daemon rule, at the ceiling or below", () => {
  const universe = loadUniverse(path.join(base, "phantomBidUniverse.json"));
  const policy = normalizePolicy({ rangesPerStation: [1, 1], itemShare: [1, 1], maxItemsPerRange: 100_000, spreadClamp: [1, 1], itemJitter: 0, rareStationShare: 1 });
  let rows = 0, capped = 0;
  for (const range of universe.ranges) {
    for (const item of range.items) {
      for (const fraction of [1, 0.9, 0.7, 0.5, 0.3]) {
        // base chosen so the final price is ceiling x fraction (security factor 1 at 0.9 security)
        const one = { ...item, base: item.ceiling * fraction };
        const single = { ...range, items: [one] };
        const u = { version: 1, ranges: [single], rangeByID: new Map([[single.rangeID, single]]) };
        const rolled = rollCycle({ salt: "n6", station: { stationID: 60003760, security: 0.9, class: "hub" }, cycleNo: 0,
          universe: u, policy, localRangeIDs: new Set([single.rangeID]), forceActive: true });
        for (const row of rolled.rows) {
          rows += 1;
          const refusal = daemonRowRefusal({ type_id: row.typeID, price: row.price, quantity: row.quantity });
          assert.equal(refusal, null, `${row.typeID} @ ${row.price} x ${row.quantity}: ${refusal}`);
          if (row.price * 600 > DAEMON_RARE_ROW_VALUE && row.kind === "ice") capped += 1;
        }
      }
    }
  }
  assert.ok(rows > 2_000, `the check really covered the universe (${rows} rows)`);
  assert.ok(capped > 0, "and it covered dear ice blocks");
});

test("generator: cheap ice keeps 600 blocks (the 6 Dec ruling), dear ice is capped by value", () => {
  const range = { rangeID: 465, kind: "ice", hasNonSpecial: true, items: [
    { typeID: 16264, base: 20_000, ceiling: 26_000, grade: "common", volume: 1_000 },
    { typeID: 16262, base: 59_000, ceiling: 121_764.5, grade: "common", volume: 1_000 },
    { typeID: 16266, base: 119_000, ceiling: 130_000, grade: "common", volume: 1_000 } ] };
  const u = { version: 1, ranges: [range], rangeByID: new Map([[465, range]]) };
  const policy = normalizePolicy({ rangesPerStation: [1, 1], itemShare: [1, 1], maxItemsPerRange: 40 });
  const rolled = rollCycle({ salt: "n6", station: { stationID: 60003760, security: 0.9, class: "hub" }, cycleNo: 0, universe: u,
    policy, localRangeIDs: new Set([465]), forceActive: true });
  const by = new Map(rolled.rows.map((r) => [r.typeID, r]));
  assert.equal(by.get(16264).quantity, 600, "cheap ice keeps 600");
  assert.ok(by.get(16262).quantity < 600 && by.get(16262).quantity >= 200, `16262: ${by.get(16262).quantity}`);
  assert.ok(by.get(16266).quantity >= 150 && by.get(16266).quantity < 300, `16266: ${by.get(16266).quantity}`);
  for (const r of rolled.rows) assert.equal(daemonRowRefusal({ type_id: r.typeID, price: r.price, quantity: r.quantity }), null);
});

function iceUniverse() {
  const raw = makeUniverse();
  raw.ranges.push({ rangeID: 465, name: "Ice", kind: "ice", items: [
    { typeID: 16262, base: 59_000, ceiling: 121_764.5, grade: "common", volume: 1_000 } ] });
  return raw;
}
const silentLog = (lines) => ({ info() {}, debug() {}, err() {}, warn: (m) => lines.push(m) });
function build({ daemon, raw = iceUniverse(), overrides = {}, lines = [] }) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 60_000, pActive: { high: 1, low: 1, null: 1 },
    itemShare: [1, 1], rangesPerStation: [10, 10], ...overrides });
  const state = createPhantomState({ repo: makeMemoryRepo() });
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger: createBudgetLedger({ policy, state }), daemon,
    log: silentLog(lines), universe: createUniverse(raw), stations: makeStations(6), hubStationIDs: new Set(),
    localRangeIDsFor: () => new Set([465]) });
  return { state, scheduler, lines };
}

// (2) A: with the REAL rule a station that rolls dear ice places (red before: refused + postponed).
test("scheduler + real daemon rule: a roll holding 16262 at 59 k places; no station is postponed", async () => {
  const daemon = makeDaemon();
  daemon.realRowRule = true;
  const env = build({ daemon, raw: (() => { const r = iceUniverse(); r.ranges = r.ranges.filter((x) => x.rangeID === 465 || x.rangeID === 1); return r; })(),
    overrides: { rangesPerStation: [2, 2] } });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  await env.scheduler.tick(T0 + HOUR);
  const placed = [...daemon.rowsByStation.values()].flatMap((e) => e.rows);
  assert.ok(placed.some((r) => r.type_id === 16262), "dear ice was placed");
  const ice = placed.find((r) => r.type_id === 16262);
  assert.equal(daemonRowRefusal(ice), null);
  assert.ok(env.state.listStations().every((r) => !r.failures), "no station was postponed");
  assert.ok(env.lines.every((l) => !/roll refused/.test(l)), env.lines.join("\n"));
});

// (C) the safety net: the daemon limit is lowered so ordinary bulk rows are over-value; those rows are dropped one by
// one (one log line each), the other rows still place, the station is NOT postponed.
test("safety net: one over-value row is dropped and logged; the station still places the other rows", async () => {
  const daemon = makeDaemon();
  daemon.realRowRule = true;
  daemon.rareRowValue = 5_000_000; // bulk rows (6 M) are now over the limit; common rows (2 M) are not
  const raw = makeUniverse();
  raw.ranges = raw.ranges.filter((r) => [1, 6].includes(r.rangeID)); // ore (bulk) + module (common)
  const env = build({ daemon, raw, overrides: { rangesPerStation: [2, 2], maxItemsPerRange: 3 } });
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  await env.scheduler.tick(T0 + HOUR);
  const placed = [...daemon.rowsByStation.values()];
  assert.ok(placed.length >= 5, `stations placed: ${placed.length}`);
  for (const entry of placed) {
    assert.ok(entry.rows.length > 0 && entry.rows.every((r) => daemonRowRefusal(r, 5_000_000) === null));
  }
  assert.ok(env.state.listStations().filter((r) => r.cycleNo >= 1).every((r) => !r.failures), "nobody postponed");
  const drops = env.lines.filter((l) => /dropped over-value row/.test(l));
  assert.ok(drops.length >= 5, `logged drops: ${drops.length}`);
  assert.match(drops[0], /station \d+ type \d+: dropped over-value row \(value \d+/);
});

test("safety net: other definitive refusals still postpone the whole station", async () => {
  const daemon = makeDaemon();
  const env = build({ daemon });
  daemon.refuseWith = "seed_buy:invalid_request: nope";
  await env.scheduler.initialize(T0);
  await env.scheduler.reconcile(T0);
  const result = await env.scheduler.tick(T0 + HOUR);
  assert.equal(result.rolled, 0);
  assert.ok(env.state.listStations().filter((r) => r.failures === 1).length >= 5);
});
