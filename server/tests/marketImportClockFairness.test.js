"use strict";
require("./helpers/testEnv")();
// #536 (market phase A): the shortage clock table is shared fairly between regions. Before, the first 512
// shortages seen kept their rows for good, so in a big world most regions never got a clock and nothing
// there could become lasting. Synthetic world, the real createMarketImports and reviewWindow, no store.
const test = require("node:test"), assert = require("node:assert/strict");
const imports = require("../src/_secondary/factionMarkets/imports");

const HOUR = 3_600_000, PULSE = 15_000;
const BASE = 60000000;
const regionOfStation = station => Math.floor((station - BASE) / 1000);
const hooks = { regionOf: sys => sys + 1, stationSystemOf: station => regionOfStation(station) };
const key = t => `${t.factionID}:${t.stationID}:${t.typeID}`;

function world(regions, stations, goods) {
  const byRegion = [];
  for (let r = 0; r < regions; r++) {
    const targets = [];
    for (let b = 0; b < stations; b++) for (let g = 0; g < goods; g++) {
      targets.push({ factionID: 500000 + ((r * 7 + b) % 21), stationID: BASE + r * 1000 + b, typeID: 34 + g });
    }
    byRegion.push(targets);
  }
  return byRegion;
}

// The stage's pass: one region per pulse, a window of 16, noteTarget for each, prune. Every target is short.
function run({ byRegion, hours, state = {}, regionCount, short = () => true, startHour = 0, cursors = {} }) {
  const cur = cursors.start ||= new Array(byRegion.length).fill(0), pri = cursors.priority ||= new Array(byRegion.length).fill(0);
  const passes = Math.round(hours * HOUR / PULSE);
  for (let k = Math.round(startHour * HOUR / PULSE); k < Math.round(startHour * HOUR / PULSE) + passes; k++) {
    const online = k * PULSE, r = k % byRegion.length, targets = byRegion[r];
    const m = imports.createMarketImports({ state, onlineMs: online, getFactionID: () => 0, lastingMs: 24 * HOUR,
      reach: () => new Map(), regionCount, ...hooks });
    const w = imports.reviewWindow({ targets, start: cur[r] % targets.length, size: 16, priorityStart: pri[r],
      isLasting: t => m.lasting(key(t)) });
    cur[r] = w.nextStart; pri[r] = w.nextPriority;
    for (const t of w.review) m.noteTarget(key(t), short(t, online));
    m.prune();
  }
  return state.factionMarkets.importShortages;
}
const regionOfKey = k => regionOfStation(Number(k.split(":")[1]));
const countByRegion = clocks => { const by = new Map(); for (const k of Object.keys(clocks)) by.set(regionOfKey(k), (by.get(regionOfKey(k)) || 0) + 1); return by; };

test("#536 a big world: every region gets clocks and reaches a lasting shortage, inside the table cap", () => {
  const R = 37, byRegion = world(R, 20, 20);   // 14,800 short targets, 20x the table
  const clocks = run({ byRegion, hours: 30, regionCount: R });
  const by = countByRegion(clocks);
  assert.ok(Object.keys(clocks).length <= imports.MAX_SHORTAGES, `${Object.keys(clocks).length} rows`);
  assert.equal(by.size, R, `regions with a clock: ${by.size} of ${R}`);
  const quota = Math.floor(imports.MAX_SHORTAGES / R);
  for (const [region, count] of by) assert.ok(count <= quota, `region ${region} holds ${count} > ${quota}`);
  const online = 30 * HOUR;
  const lastingRegions = new Set(Object.entries(clocks).filter(([, row]) => online - row.since >= 24 * HOUR).map(([k]) => regionOfKey(k)));
  assert.equal(lastingRegions.size, R, `regions with a lasting shortage: ${lastingRegions.size} of ${R}`);
  assert.ok(JSON.stringify(clocks).length < 100 * 1024, "the persisted clocks stay under 100 KB");
});

test("#536 rows turn over: a shortage nobody imported is recycled for a new one of its region", () => {
  const R = 4, byRegion = world(R, 10, 10);    // 100 targets a region, quota 192 per region: use a small cap region count
  const cursors = {};
  const state = {};
  // regionCount 60 makes the quota 12 (768 / 60) although only 4 regions exist: contention inside a region.
  run({ byRegion, hours: 20, state, regionCount: 60, cursors });
  const first = new Set(Object.keys(state.factionMarkets.importShortages));
  const quota = Math.floor(imports.MAX_SHORTAGES / 60);
  assert.equal(countByRegion(state.factionMarkets.importShortages).get(1), quota, "the region is at its quota");
  run({ byRegion, hours: 120, startHour: 20, state, regionCount: 60, cursors });
  const later = Object.keys(state.factionMarkets.importShortages);
  assert.ok(later.length <= 4 * quota);
  assert.ok(later.some(k => !first.has(k)), "new shortages took rows from recycled ones");
  assert.ok(countByRegion(state.factionMarkets.importShortages).get(1) <= quota);
  // No row is kept past its recycle age while a new shortage of its region waits.
  const online = 140 * HOUR;
  const oldest = Math.max(...Object.values(state.factionMarkets.importShortages).map(row => online - row.since));
  assert.ok(oldest <= 72 * HOUR + 4 * HOUR, `oldest clock ${oldest / HOUR} h`);
});

test("#536 a covered shortage frees its row for the same region", () => {
  const m = hook => imports.createMarketImports({ state, onlineMs: hook, getFactionID: () => 0, regionCount: 100, lastingMs: 24 * HOUR,
    reach: () => new Map(), ...hooks });
  const state = {};
  const keys = Array.from({ length: 12 }, (_, i) => `1:${BASE + 5 * 1000 + i}:34`);   // region 5; quota 7 (768 / 100)
  let clock = m(1000);
  const taken = keys.filter(k => !clock.noteTarget(k, true).full);
  assert.equal(taken.length, Math.max(imports.REGION_QUOTA_MIN, Math.floor(imports.MAX_SHORTAGES / 100)));
  const refused = keys.find(k => clock.noteTarget(k, true).full);
  assert.ok(refused);
  clock.noteTarget(taken[0], false);
  assert.equal(clock.noteTarget(refused, true).full, undefined, "the freed row goes to the next shortage");
});

test("#536 no quota when the caller does not give a region count: the old cap rule", () => {
  const state = {};
  const m = imports.createMarketImports({ state, onlineMs: 1, getFactionID: () => 0, lastingMs: 24 * HOUR,
    reach: () => new Map(), ...hooks });
  let full = 0;
  for (let i = 0; i < imports.MAX_SHORTAGES + 10; i++) if (m.noteTarget(`1:${BASE + 1000 * (i % 37) + i}:34`, true).full) full++;
  assert.equal(full, 10);
  assert.equal(Object.keys(state.factionMarkets.importShortages).length, imports.MAX_SHORTAGES);
});

test("#536 the table is not enumerated once per new shortage", () => {
  let enumerations = 0;
  const clocks = new Proxy({}, { ownKeys(target) { enumerations++; return Reflect.ownKeys(target); } });
  const state = { factionMarkets: { importShortages: clocks } };
  const R = 37, byRegion = world(R, 20, 20);
  for (let k = 0; k < 200; k++) {
    const m = imports.createMarketImports({ state, onlineMs: k * PULSE, getFactionID: () => 0, lastingMs: 24 * HOUR,
      reach: () => new Map(), regionCount: R, ...hooks });
    for (const t of byRegion[k % R].slice(0, 16)) m.noteTarget(key(t), true);
    m.prune();
  }
  // One index pass and one prune scan per pass at most; the old code enumerated once per new row (16 a pass).
  assert.ok(enumerations <= 200 * 3, `${enumerations} enumerations in 200 passes`);
});

test("#536 a clock that went backwards or an unseen row is still replaced and pruned as before", () => {
  const state = { factionMarkets: { importShortages: { "1:60000001:34": { since: 5000, seen: 5000 }, "1:60000002:34": { since: 0, seen: 0 } } } };
  const m = imports.createMarketImports({ state, onlineMs: 100 * HOUR, getFactionID: () => 0, lastingMs: 24 * HOUR,
    reach: () => new Map(), regionCount: 37, ...hooks });
  assert.equal(m.prune(), 2, "both rows were unseen for over 72 h");
  assert.deepEqual(state.factionMarkets.importShortages, {});
  const back = imports.createMarketImports({ state: { factionMarkets: { importShortages: { k: { since: 9e9, seen: 9e9 } } } },
    onlineMs: 1000, getFactionID: () => 0, reach: () => new Map(), ...hooks });
  assert.equal(back.noteTarget("k", true).ageMs, 0, "a clock from the future restarts");
});
