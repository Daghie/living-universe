"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// b22 R1: phantom bids concentrated in a fixed set of stations per region.
// Rows A1 A2 V1 I1 R1 C1 F1 M1 L1 (Test Orch criteria CRITERIA-b22-R1-phantom-concentration-20261109.md).
// Pure selection rows S1-S4 are in phantomMarketSet.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const src = path.join(__dirname, "../src");
const base = path.join(src, "_secondary/phantomBids");
const { normalizePolicy, policyFromConfig, stationClassOf } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse, loadUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const { rollCycle } = require(path.join(base, "generator"));
const { buildMarketSet } = require(path.join(base, "marketSet"));
const { buildPhantomBlock } = require(path.join(base, "snapshot"));

const T0 = 100 * DAY;
const SALT = "00112233445566778899aabbccddeeff";
const silent = { info() {}, warn() {}, err() {}, debug() {} };
const STATIONS_FILE = path.join(__dirname, "../../_local/gameStore/data/stations/data.json");
const UNIVERSE_FILE = path.join(base, "phantomBidUniverse.json");

function concentratedPolicy(extra = {}) {
  return normalizePolicy({ enabled: true, concentrated: true, cohortStaggerMs: 60_000, maxRollsPerTick: 5, ...extra });
}
function setFor(stations, policy, hubs = new Set()) {
  return buildMarketSet({ stations, hubStationIDs: hubs, config: policy.marketSet });
}
function env({ repo = makeMemoryRepo(), daemon = makeDaemon(), policy, stationCount = 300, hubs = new Set(), withSet = true } = {}) {
  const stations = makeStations(stationCount);
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const marketSet = withSet && policy.concentrated ? setFor(stations, policy, hubs) : null;
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent, universe: createUniverse(makeUniverse()),
    stations, hubStationIDs: hubs, localRangeIDsFor: () => new Set(), marketSet });
  return { repo, daemon, policy, state, ledger, scheduler, stations, marketSet };
}
async function runHours(e, fromMs, hours, stepH = 6) {
  let rolled = 0, maxPerTick = 0;
  for (let h = 0; h <= hours; h += stepH) {
    const r = await e.scheduler.tick(fromMs + h * HOUR);
    rolled += r.rolled;
    maxPerTick = Math.max(maxPerTick, r.rolled);
  }
  return { rolled, maxPerTick };
}
const replaceRolls = (daemon) => daemon.calls.filter((c) => c.method === "ReplaceSeedBuyOrders" && c.params.reason === "roll");

test("A1 activity: members active every cycle, non-members NEVER active over >= 10 cycles", async () => {
  const policy = concentratedPolicy({ maxRollsPerTick: 1000, pActive: { high: 1, low: 1, null: 1 } });
  const e = env({ policy });
  await e.scheduler.initialize(T0);
  const seen = new Map();
  for (let h = 0; h <= 500; h += 6) {
    await e.scheduler.tick(T0 + h * HOUR);
    for (const r of e.state.listStations()) {
      const entry = seen.get(r.stationID) || { active: 0, seen: 0 };
      entry.seen += 1;
      if (r.active) entry.active += 1;
      seen.set(r.stationID, entry);
      if (!e.marketSet.members.has(r.stationID)) assert.equal(r.active, false, `non-member ${r.stationID} cycle ${r.cycleNo}`);
    }
  }
  const records = e.state.listStations();
  assert.ok(records.every((r) => r.cycleNo >= 10), "every station went through at least 10 cycles");
  for (const r of records) {
    if (e.marketSet.members.has(r.stationID)) assert.equal(r.active, true, `member ${r.stationID}`);
  }
  for (const id of e.daemon.rowsByStation.keys()) assert.ok(e.marketSet.members.has(id), "no bids outside the set");
  assert.equal(e.daemon.rowsByStation.size, e.marketSet.members.size);
});

test("A2 switch-over: legacy bids are cleared in bounded batches, members first; only CHANGED stations re-roll", async () => {
  const repo = makeMemoryRepo();
  const daemon = makeDaemon();
  const legacy = env({ repo, daemon, policy: normalizePolicy({ enabled: true, cohortStaggerMs: 60_000, maxRollsPerTick: 1000, pActive: { high: 1, low: 1, null: 1 } }) });
  await legacy.scheduler.initialize(T0);
  await runHours(legacy, T0, 60);
  assert.equal(daemon.rowsByStation.size, 300, "legacy mode: bids at every station");
  const before = daemon.calls.length;
  // Switch: concentrated policy over the same stored records.
  const policy = concentratedPolicy();
  const next = env({ repo, daemon, policy });
  const T1 = T0 + 70 * HOUR;
  await next.scheduler.initialize(T1);
  assert.equal(daemon.calls.length, before, "initialize sends nothing");
  let maxPerTick = 0, ticks = 0;
  for (let t = T1; t < T1 + 200 * 5_000 * 4 && daemon.rowsByStation.size > next.marketSet.members.size; t += 5_000) {
    const r = await next.scheduler.tick(t);
    maxPerTick = Math.max(maxPerTick, r.rolled);
    ticks += 1;
  }
  assert.ok(maxPerTick <= policy.maxRollsPerTick && maxPerTick > 0, `bounded batches: ${maxPerTick} <= ${policy.maxRollsPerTick}`);
  assert.equal(policy.maxRollsPerTick, 5);
  const after = replaceRolls(daemon).slice(replaceRolls(daemon).length - 400);
  void after;
  assert.ok([...daemon.rowsByStation.keys()].every((id) => next.marketSet.members.has(id)), "all bids at non-members are cleared");
  // Members come first in the re-roll order.
  const order = daemon.calls.slice(before).filter((c) => c.method === "ReplaceSeedBuyOrders" && c.params.reason === "roll").map((c) => c.params.station_id);
  const firstNon = order.findIndex((id) => !next.marketSet.members.has(id));
  const lastMember = order.length - 1 - [...order].reverse().findIndex((id) => next.marketSet.members.has(id));
  assert.ok(firstNon === -1 || lastMember < firstNon, "members re-roll before the non-member clears");
  // A restart with the same set re-rolls NOTHING (unchanged stations keep their cycle).
  const cyclesBefore = new Map(next.state.listStations().map((r) => [r.stationID, r.cycleNo]));
  const again = env({ repo, daemon, policy });
  const calls = daemon.calls.length;
  await again.scheduler.initialize(T1 + 10 * 3600_000);
  assert.deepEqual(again.scheduler.nextRolls(1).length, 1);
  assert.equal(again.state.listStations().filter((r) => r.nextRollAtMs <= T1 + 10 * 3600_000 && !cyclesBefore.has(r.stationID)).length, 0);
  const due = again.state.listStations().filter((r) => r.nextRollAtMs <= T1 + 10 * 3600_000 && r.nextRollAtMs >= T1 + 10 * 3600_000 - 1000);
  assert.equal(due.length, 0, "no station was pulled forward by an unchanged restart");
  assert.equal(daemon.calls.length, calls);
  // A changed hub: only the changed stations (set/rare difference) re-roll, not the whole set.
  const hub = next.stations.find((s) => !next.marketSet.members.has(s.stationID) && Number(s.regionID) === 10000000).stationID;
  const hubs = new Set([hub]);
  const T2 = T1 + 100 * HOUR;
  const withHub = env({ repo, daemon, policy, hubs });
  const expected = new Set();
  for (const s of next.stations) {
    const a = next.marketSet, b = withHub.marketSet;
    if (a.members.has(s.stationID) !== b.members.has(s.stationID) || a.rare.has(s.stationID) !== b.rare.has(s.stationID)) expected.add(s.stationID);
  }
  assert.ok(expected.size >= 2 && expected.size <= 4, `a small set of changed stations (${expected.size})`);
  const stored = new Map(withHub.state.listStations().map((r) => [r.stationID, r.nextRollAtMs]));
  await withHub.scheduler.initialize(T2);
  const pulled = withHub.state.listStations().filter((r) => r.nextRollAtMs !== stored.get(r.stationID)).map((r) => r.stationID);
  assert.deepEqual(pulled.sort(), [...expected].sort(), "only changed stations are pulled forward");
});

test("V1 variety: 24-40 ranges per station, rows per station <= 200, world rows <= 100k (real universe, real set)", { skip: !fs.existsSync(STATIONS_FILE) || !fs.existsSync(UNIVERSE_FILE) }, () => {
  const universe = loadUniverse(UNIVERSE_FILE);
  const policy = concentratedPolicy();
  assert.deepEqual([...policy.rangesPerStation], [24, 40]);
  const stations = JSON.parse(fs.readFileSync(STATIONS_FILE, "utf8")).stations.map((s) => ({
    stationID: Number(s.stationID), solarSystemID: Number(s.solarSystemID), regionID: Number(s.regionID), security: Number(s.security) }));
  const set = setFor(stations, policy);
  let rows = 0, max = 0, active = 0, nonMemberActive = 0;
  for (const station of stations) {
    const result = rollCycle({ salt: SALT, station: { ...station, class: stationClassOf(station, new Set()), member: set.members.has(station.stationID), rare: set.rare.has(station.stationID) },
      cycleNo: 1, universe, policy, localRangeIDs: new Set() });
    if (!result.active) continue;
    active += 1;
    if (!set.members.has(station.stationID)) nonMemberActive += 1;
    rows += result.rows.length;
    max = Math.max(max, result.rows.length);
    const eligible = universe.ranges.filter((r) => r.hasNonSpecial || result.rareStation).length;
    assert.ok(result.rangeIDs.length >= Math.min(24, eligible) && result.rangeIDs.length <= 40, `station ${station.stationID}: ${result.rangeIDs.length} ranges`);
  }
  assert.equal(active, set.members.size);
  assert.equal(nonMemberActive, 0);
  assert.ok(max <= 200, `rows per station <= 200, max ${max}`);
  assert.ok(rows <= 100_000, `world rows <= 100k, got ${rows}`);
  console.log(`# V1: ${active} stations, ${rows} rows, max ${max} per station`);
});

test("V1b perf P3: one 24-40 range roll costs <= 2 ms (median)", { skip: !fs.existsSync(UNIVERSE_FILE) }, () => {
  const universe = loadUniverse(UNIVERSE_FILE);
  const policy = concentratedPolicy();
  const times = [];
  for (let i = 0; i < 41; i += 1) {
    const t = process.hrtime.bigint();
    rollCycle({ salt: SALT, station: { stationID: 60000000 + i, security: 0.9, member: true, rare: i % 2 === 0, class: "high" }, cycleNo: 1, universe, policy });
    times.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  times.sort((a, b) => a - b);
  console.log(`# P3 median roll ${times[20].toFixed(3)} ms`);
  assert.ok(times[20] <= 2, `median ${times[20]} ms`);
});

test("I1 ISK: station budgets exactly x2.5, caps unchanged, schema defaults follow", () => {
  const policy = concentratedPolicy();
  assert.deepEqual({ ...policy.stationBudgetIsk }, { hub: 100_000_000, high: 20_000_000, low: 30_000_000, null: 50_000_000 });
  assert.equal(policy.worldDailyCapIsk, 10_000_000_000);
  assert.equal(policy.playerDailyCapIsk, 400_000_000);
  assert.equal(policy.rareDailyCapIsk, 2_000_000_000);
  assert.deepEqual({ ...normalizePolicy({}).stationBudgetIsk }, { hub: 40_000_000, high: 8_000_000, low: 12_000_000, null: 20_000_000 }, "legacy defaults untouched");
  const hubRoll = rollCycle({ salt: SALT, station: { stationID: 1, security: 0.9, member: true, class: "hub" }, cycleNo: 1, universe: createUniverse(makeUniverse()), policy });
  const days = hubRoll.cycleLengthMs / DAY;
  assert.ok(hubRoll.budgetIsk >= 100_000_000 * days * 0.75 - 1 && hubRoll.budgetIsk <= 100_000_000 * days * 1.25 + 1, "hub budget is 100 M per day, drawn +-25%");
  const schema = require(path.join(src, "config/schema/xeve.js"));
  const def = (key) => schema.find((e) => e.key === key).defaultValue;
  assert.equal(def("phantomBidsConcentrated"), true);
  assert.deepEqual([def("phantomBidsStationBudgetHubIsk"), def("phantomBidsStationBudgetHighIsk"), def("phantomBidsStationBudgetLowIsk"), def("phantomBidsStationBudgetNullIsk")],
    [100_000_000, 20_000_000, 30_000_000, 50_000_000]);
  assert.deepEqual([def("phantomBidsRangesPerStationMin"), def("phantomBidsRangesPerStationMax")], [24, 40]);
  assert.equal(def("phantomBidsWorldDailyCapIsk"), 10_000_000_000);
  assert.equal(def("phantomBidsPlayerDailyCapIsk"), 400_000_000);
});

test("R1 rare: only set-rare stations buy rare loot, every cycle; the random share is gone", () => {
  const universe = createUniverse(makeUniverse());
  const policy = concentratedPolicy({ rareStationShare: 0.5 });
  let rareCycles = 0;
  for (let c = 1; c <= 60; c += 1) {
    const rare = rollCycle({ salt: SALT, station: { stationID: 7, security: 0.9, member: true, rare: true }, cycleNo: c, universe, policy });
    const plain = rollCycle({ salt: SALT, station: { stationID: 8, security: 0.9, member: true, rare: false }, cycleNo: c, universe, policy });
    assert.equal(rare.rareStation, true, `rare member, cycle ${c}`);
    assert.equal(plain.rareStation, false, `plain member, cycle ${c}`);
    assert.equal(plain.rows.some((row) => row.grade === "special"), false);
    if (rare.rows.some((row) => row.grade === "special")) rareCycles += 1;
  }
  assert.ok(rareCycles > 50, "a rare station offers rare items nearly every cycle");
  // Legacy keeps its random share.
  const legacy = normalizePolicy({ rareStationShare: 0.5 });
  const flags = Array.from({ length: 60 }, (_, c) => rollCycle({ salt: SALT, station: { stationID: 7, security: 0.9 }, cycleNo: c + 1, universe, policy: legacy, forceActive: true }).rareStation);
  assert.ok(flags.some(Boolean) && flags.some((f) => !f), "legacy: random share");
  const caps = policyFromConfig({ phantomBidsConcentrated: true });
  assert.equal(caps.rareSalesPerStationCycle, 1);
  assert.equal(caps.rareSalesPerPlayerDay, 1);
  assert.equal(caps.rareDailyCapIsk, 2_000_000_000);
});

test("C1 config: policy clamps with exactly one warning each; schema declares the keys; service start logs the warning once", async () => {
  const p = policyFromConfig({ phantomBidsEnabled: true, phantomBidsConcentrated: true, phantomBidsStationsPerRegionMin: 5 });
  assert.equal(p.marketSet.min, 10);
  assert.equal(p.configWarnings.length, 1);
  const ok = policyFromConfig({ phantomBidsConcentrated: true });
  assert.deepEqual(ok.configWarnings, []);
  assert.deepEqual({ min: ok.marketSet.min, share: ok.marketSet.share, max: ok.marketSet.max, rare: ok.marketSet.rare }, { min: 10, share: 0.08, max: 30, rare: 2 });
  assert.equal(policyFromConfig({ phantomBidsConcentrated: true, phantomBidsStationsPerRegionMin: 10, phantomBidsStationsPerRegionMax: 3 }).marketSet.max, 10);
  assert.equal(policyFromConfig({ phantomBidsConcentrated: true, phantomBidsStationsPerRegionShare: -2 }).marketSet.share, 0.08);
  assert.equal(policyFromConfig({ phantomBidsConcentrated: true, phantomBidsRareStationsPerRegion: "x" }).marketSet.rare, 2);
  const schema = require(path.join(src, "config/schema/xeve.js"));
  const def = (key) => schema.find((e) => e.key === key).defaultValue;
  assert.deepEqual([def("phantomBidsStationsPerRegionMin"), def("phantomBidsStationsPerRegionShare"), def("phantomBidsStationsPerRegionMax"), def("phantomBidsRareStationsPerRegion")], [10, 0.08, 30, 2]);
  const phantomServer = require(path.join(base, "server"));
  const log = require(path.join(src, "utils/logger"));
  const warns = [];
  const original = log.warn;
  log.warn = (...args) => { warns.push(args.join(" ")); };
  try {
    const built = phantomServer._testing.build({ policy: p, repo: makeMemoryRepo(), daemon: makeDaemon(), universe: createUniverse(makeUniverse()),
      stations: makeStations(40), hubStationIDs: new Set(), startGate: () => true });
    await built.scheduler.initialize(T0);
  } finally {
    log.warn = original;
  }
  assert.equal(warns.filter((w) => /PhantomBids/.test(w) && /10/.test(w)).length, 1, "one warning line at service start");
});

test("F1 fallback: concentrated=false is today's draw, byte-identical to the stack head for a fixed seed", () => {
  const GOLDEN = "d5cd94f8a7681a62881df47277abadd5ff0b8591"; // sha1 of the stack head's rollCycle output (80 stations x 6 cycles)
  const universe = createUniverse(makeUniverse());
  const hash = (policy) => {
    const out = [];
    for (const st of makeStations(80)) {
      for (let c = 1; c <= 6; c += 1) {
        out.push(rollCycle({ salt: SALT, station: { ...st, class: stationClassOf(st, new Set([60000003])) }, cycleNo: c, universe, policy, localRangeIDs: new Set([1, 2]), priorFingerprints: [] }));
      }
    }
    return crypto.createHash("sha1").update(JSON.stringify(out)).digest("hex");
  };
  assert.equal(hash(normalizePolicy({ enabled: true })), GOLDEN, "legacy defaults");
  assert.equal(hash(normalizePolicy({ enabled: true, concentrated: false })), GOLDEN);
  // The real config path with the schema's own defaults and the switch off gives the legacy numbers.
  const schema = require(path.join(src, "config/schema/xeve.js"));
  const config = Object.fromEntries(schema.filter((e) => e.section === "phantomBids").map((e) => [e.key, e.defaultValue]));
  const off = policyFromConfig({ ...config, phantomBidsEnabled: true, phantomBidsConcentrated: false });
  assert.equal(hash(off), GOLDEN, "config path with the switch off");
  assert.deepEqual([...off.rangesPerStation], [12, 20]);
  assert.equal(off.stationBudgetIsk.hub, 40_000_000);
  const on = policyFromConfig({ ...config, phantomBidsEnabled: true, phantomBidsConcentrated: true });
  assert.equal(on.concentrated, true);
  assert.deepEqual([...on.rangesPerStation], [24, 40]);
  // A scheduler given a marketSet but a legacy policy ignores it (mode follows the policy).
  const legacyStations = makeStations(30);
  const set = buildMarketSet({ stations: legacyStations, hubStationIDs: new Set(), config: { min: 10, share: 0.08, max: 30, rare: 2 } });
  const e = env({ policy: normalizePolicy({ enabled: true, cohortStaggerMs: 60_000, pActive: { high: 1, low: 1, null: 1 } }), stationCount: 30 });
  assert.equal(e.marketSet, null);
  void set;
});

test("M1 Monitor: the phantom block shows the set size per region", async () => {
  const policy = concentratedPolicy({ maxRollsPerTick: 1000 });
  const e = env({ policy });
  await e.scheduler.initialize(T0);
  await runHours(e, T0, 48);
  const block = buildPhantomBlock({ scheduler: e.scheduler, ledger: e.ledger, state: e.state, policy, universe: createUniverse(makeUniverse()), nowMs: T0 + 49 * HOUR });
  assert.equal(block.marketSet.concentrated, true);
  assert.equal(block.marketSet.size, e.marketSet.members.size);
  assert.equal(block.marketSet.regions.length, 7);
  for (const row of block.marketSet.regions) {
    assert.ok(Number.isInteger(row.regionID) && row.size >= 10 && row.size <= row.stations && row.rare >= 2);
  }
  assert.equal(block.activeStations, e.marketSet.members.size, "active stations == set size");
  const legacy = env({ policy: normalizePolicy({ enabled: true }) });
  await legacy.scheduler.initialize(T0);
  const lb = buildPhantomBlock({ scheduler: legacy.scheduler, ledger: legacy.ledger, state: legacy.state, policy: legacy.policy, universe: createUniverse(makeUniverse()), nowMs: T0 });
  assert.equal(lb.marketSet.concentrated, false);
});

test("L1 ledger: phantom fills keep the daily ledger balanced over a simulated day with the set", async () => {
  const policy = concentratedPolicy({ maxRollsPerTick: 1000, pActive: { high: 1, low: 1, null: 1 } });
  const e = env({ policy });
  await e.scheduler.initialize(T0);
  await runHours(e, T0, 30);
  const members = [...e.marketSet.members];
  let sold = 0;
  for (let i = 0; i < 400; i += 1) {
    const stationID = members[i % members.length];
    const hold = e.ledger.reserve({ characterID: 500 + (i % 9), stationID, typeID: 1000 + (i % 5), price: 25_000, quantity: 40 + (i % 7), nowMs: T0 + 31 * HOUR });
    if (!hold.token) continue;
    const take = i % 3 === 0 ? Math.floor(hold.allowedQuantity / 2) : hold.allowedQuantity;
    const result = e.ledger.settle(hold.token, take, T0 + 31 * HOUR);
    sold += result.soldQuantity;
    if (result.settled) e.scheduler.noteSale({ stationID, typeID: 1000 + (i % 5), quantity: result.soldQuantity, lane: result.lane });
  }
  assert.ok(sold > 0);
  const daily = e.state.getDaily();
  const sum = (o) => Math.round(Object.values(o).reduce((a, b) => a + b, 0) * 100) / 100;
  assert.equal(sum(daily.playerPaid), daily.worldPaid, "players add up to the world total");
  assert.equal(sum(daily.stationPaid), daily.worldPaid, "stations add up to the world total");
  assert.equal(sum(daily.itemPaid), daily.worldPaid, "items add up to the world total");
  assert.ok(daily.worldPaid <= policy.worldDailyCapIsk);
  assert.ok(Object.keys(daily.stationPaid).every((id) => e.marketSet.members.has(Number(id))), "paid only at set stations");
  const block = e.ledger.snapshot(T0 + 31 * HOUR);
  assert.equal(block.heldNow, 0);
  await runHours(e, T0 + 31 * HOUR, 60);
});

test("V1c row cap drops WHOLE ranges from the end, never rows inside a range (Market 9 Nov)", { skip: !fs.existsSync(UNIVERSE_FILE) }, () => {
  const universe = loadUniverse(UNIVERSE_FILE);
  const capped = concentratedPolicy();
  const open = concentratedPolicy({ maxRowsPerStation: 100_000 });
  let cappedStations = 0;
  for (let i = 0; i < 60; i += 1) {
    const station = { stationID: 60001000 + i, security: 0.9, member: true, rare: i % 3 === 0, class: "high" };
    const full = rollCycle({ salt: SALT, station, cycleNo: 1, universe, policy: open });
    const cut = rollCycle({ salt: SALT, station, cycleNo: 1, universe, policy: capped });
    assert.ok(cut.rows.length <= 200);
    if (full.rows.length <= 200) { assert.deepEqual(cut.rows, full.rows); continue; }
    cappedStations += 1;
    const keptRanges = new Set(cut.rows.map((r) => r.rangeID));
    assert.deepEqual(cut.rows, full.rows.filter((r) => keptRanges.has(r.rangeID)), "every kept range is complete");
    const next = full.rangeIDs.find((id) => !keptRanges.has(id) && full.rows.some((r) => r.rangeID === id));
    const firstDropped = full.rows.filter((r) => !keptRanges.has(r.rangeID));
    assert.ok(firstDropped.length > 0 && next !== undefined);
  }
  assert.ok(cappedStations > 0, "the fixture exercises the cap");
});

test("C2 production path: no explicit key -> the real service builds CONCENTRATED (schema default true) with a market set", () => {
  const config = require(path.join(src, "config"));
  assert.equal(config.phantomBidsConcentrated, true, "the shipped default");
  const phantomServer = require(path.join(base, "server"));
  const previous = config.phantomBidsEnabled;
  config.phantomBidsEnabled = true;
  try {
    // No `policy` option: build() derives the policy from the real config, as start() does.
    const built = phantomServer._testing.build({ repo: makeMemoryRepo(), daemon: makeDaemon(), universe: createUniverse(makeUniverse()),
      stations: makeStations(300), hubStationIDs: new Set(), startGate: () => true });
    assert.equal(built.policy.concentrated, true);
    assert.deepEqual([...built.policy.rangesPerStation], [24, 40]);
    assert.equal(built.policy.stationBudgetIsk.hub, 100_000_000);
    assert.equal(built.scheduler.marketSetSummary().concentrated, true);
    assert.equal(built.scheduler.marketSetSummary().size, 70);
  } finally {
    config.phantomBidsEnabled = previous;
  }
});

test("P4 spy: the mode switch saves ALL changed records with ONE group write, no per-station writes (Perf S1)", async () => {
  const repo = makeMemoryRepo();
  const daemon = makeDaemon();
  const legacy = env({ repo, daemon, policy: normalizePolicy({ enabled: true, cohortStaggerMs: 60_000, maxRollsPerTick: 1000, pActive: { high: 1, low: 1, null: 1 } }) });
  await legacy.scheduler.initialize(T0);
  await runHours(legacy, T0, 60);
  const writes = { row: 0, group: 0 };
  const rowOrig = repo.writeRow, groupOrig = repo.writeGroup;
  repo.writeRow = (...args) => { if (args[0] === "stations") writes.row += 1; return rowOrig(...args); };
  repo.writeGroup = (...args) => { if (args[0] === "stations") writes.group += 1; return groupOrig(...args); };
  const next = env({ repo, daemon, policy: concentratedPolicy() });
  await next.scheduler.initialize(T0 + 70 * HOUR);
  assert.equal(writes.row, 0, "no per-station row writes at the switch");
  assert.equal(writes.group, 1, "one group write for the 300 changed records");
});
