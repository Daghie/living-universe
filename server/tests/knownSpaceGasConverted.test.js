"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test"), assert = require("node:assert/strict");

// A world saved by LU 1.0.2, first start on stock 261223.2, NO ship and NO player anywhere: every group of four
// systems must go on as in 1.0.2, for LU pilots, hired crews and corporations alike: its site lives to its own
// end, 24 h later the next one opens, so about half of the groups have an open site at any time.
// Red without "waiting" in knownSpaceGasSites.js: no LU site ever opens. Red without offStockClock: stock's
// scheduler (w.run plays it) clears the ended old sites after two minutes, and a restart forgets their groups.
const { createKnownSpaceGas, defaults, isOldLivingGas, PREFIX } = require("../src/_secondary/knownSpaceGasSites");
const catalog = require("../src/_secondary/gasSiteCatalog");

const HOUR = 3_600_000, DAY = 24 * HOUR, MIN5 = 5 * 60_000, PASS = 10_000, T0 = 1_800_000_000_000;
const GROUPS = 1_300, FIRST = 30_000_001;
const FILL_MS = Math.ceil(GROUPS / 6) * PASS; // 6 changes per pass of 10 s: 36 min 10 s for the whole known space

// 1.0.2's sites do not end together: spread = the ended ones ended over the last 24 h; false = all an hour ago.
function world({ groups = GROUPS, old = true, now = T0, spread = true } = {}) {
  const rows = new Map(), w = { rows, now, nextID: 1, paid: [], holdFull: new Set(), held: new Set(), warned: [] };
  const systems = Array.from({ length: groups * 4 }, (_, i) => ({ systemID: FIRST + i, band: "highsec" }));
  if (old) for (let g = 0; g < groups; g++) {
    const instanceID = w.nextID++, ended = g % 2 === 1; // every second group waits for its next site, as 1.0.2 leaves it
    rows.set(instanceID, { instanceID, solarSystemID: FIRST + g * 4 + g % 4, siteFamily: "gas", siteKind: "anomaly",
      siteOrigin: "universe_dungeon", templateID: "client-dungeon:3545", siteKey: `sceneanomalysite:${g}`,
      lifecycleState: ended ? "completed" : "active", runtimeFlags: { universeSeeded: true, universePersistent: true },
      metadata: { siteID: instanceID, spawnFamilyKey: "gas_nebula", gasPolicyVersion: 1 }, spawnState: {}, position: {},
      timers: { createdAtMs: now - HOUR, completedAtMs: ended ? now - (spread ? g * 97 % 1440 : 60) * 60_000 : null, expiresAtMs: now + (60 + g * 97 % 1320) * 60_000 } });
  }
  w.deps = { enabled: true, warn: line => w.warned.push(line), systems: () => systems, position: () => ({ x: 0, y: 0, z: 0 }),
    template: id => ({ templateID: id, resolvedName: "Nebula", populationHints: {} }),
    list: () => [...rows.values()], inSystem: id => [...rows.values()].filter(row => row.solarSystemID === id),
    read: id => rows.get(id) || null,
    create: options => {
      const row = { ...options, instanceID: w.nextID++, siteFamily: "gas", siteKind: "anomaly",
        timers: { createdAtMs: options.nowMs, expiresAtMs: options.expiresAtMs } };
      rows.set(row.instanceID, row); return row;
    },
    expire: (id, nowMs) => { const row = rows.get(id);
      rows.set(id, { ...row, lifecycleState: "despawned", timers: { ...row.timers, despawnAtMs: nowMs } }); },
    settle: id => {
      const row = rows.get(id);
      if (!row.spawnState?.gasExtraction) return { success: true };
      if (w.holdFull.has(id)) return { success: false, errorMsg: "GAS_CARGO_NOT_DURABLE" };
      w.paid.push(id); rows.set(id, { ...row, spawnState: {} });
      return { success: true };
    },
    remove: id => rows.delete(id) ? 1 : 0, gridHeld: row => w.held.has(row.instanceID) };
  w.deps.offStockClock = ids => { for (const id of ids) {
    const row = rows.get(id); rows.set(id, { ...row, runtimeFlags: { ...row.runtimeFlags, universePersistent: false } }); } };
  w.start = () => { w.bootAt = w.now; w.service = createKnownSpaceGas(w.deps); w.service.index(); return w; };
  // Stock's site scheduler: from two minutes after the start it clears every ended site still on its clock.
  w.stock = () => { if (w.now >= w.bootAt + 120_000) for (const [id, row] of rows)
    if (row.runtimeFlags.universePersistent && (row.lifecycleState !== "active" || row.timers.expiresAtMs <= w.now)) rows.delete(id); };
  w.run = (ms, each = () => {}) => { for (const end = w.now + ms; w.now < end;) { w.now += PASS; w.stock(); w.service.pass(w.now); each(); } };
  w.group = row => Math.floor((row.solarSystemID - FIRST) / 4);
  w.open = () => [...rows.values()].filter(row => row.lifecycleState === "active" && row.timers.expiresAtMs > w.now);
  w.ours = () => w.open().filter(row => row.templateID.startsWith(PREFIX));
  return w.start();
}

// What a pilot, a crew or a corporation asks: findGasSites of a system.
function finder(w) {
  const { createGasSites } = require("../src/_secondary/gasSites");
  return createGasSites({ dungeonRuntime: { listActiveInstancesBySystem: id => w.open().filter(row => row.solarSystemID === id) },
    dungeonAuthority: { getTemplateByID: () => ({ resolvedName: "Nebula", populationHints: {} }) },
    dungeonUniverseSiteService: { listGasCloudDescriptors: () => [{ cloudID: 7, typeID: 25268, originalQuantity: 9, remainingQuantity: 9 }] } });
}

function noneDoubled(w) {
  const seen = new Set();
  for (const row of w.open()) { assert.ok(!seen.has(w.group(row)), "two open sites in one group"); seen.add(w.group(row)); }
}

test("1.0.2 world, nobody flies: a group's next site opens 24 h after its old one ended, not before; never two open", () => {
  const groups = 300, w = world({ groups }), fill = Math.ceil(groups / 6) * PASS;
  const due = new Map([...w.rows.values()].map(row => [w.group(row), (row.timers.completedAtMs || row.timers.expiresAtMs) + DAY]));
  const opened = new Map();
  let shown = false;
  w.run(2 * DAY + HOUR, () => {
    noneDoubled(w);
    for (const row of w.ours()) if (!opened.has(w.group(row))) opened.set(w.group(row), w.now);
    if (shown || !w.ours().length) return;
    const sample = w.ours()[0]; shown = true;
    assert.deepEqual(finder(w).findGasSites(sample.solarSystemID).map(row => row.instanceID), [sample.instanceID],
      "pilots, hired crews and corporations find the site in space");
  });
  assert.ok(shown);
  for (const [group, dueAtMs] of due) {
    assert.ok(opened.get(group) >= dueAtMs, `group ${group} waits its 24 h`);
    assert.ok(opened.get(group) <= dueAtMs + 2 * fill, `group ${group} opens within its time`);
  }
  assert.equal([...w.rows.values()].filter(isOldLivingGas).length, 0, "no old site is left");
});

// 1.0.2's rule on the same saved rows: open to its own end (ended at the start if that is past), 24 h pause, 24 h open, ...
function openIn102(rows, from) {
  const cycles = rows.map(({ lifecycleState, timers }) => lifecycleState === "active"
    ? { until: timers.expiresAtMs, next: Math.max(from, timers.expiresAtMs) + DAY } : { until: 0, next: Math.max(from, timers.completedAtMs + DAY) });
  return at => cycles.filter(({ until, next }) => at < until || at >= next && (at - next) % (2 * DAY) < DAY).length;
}
// Red without the 24 h pause: 100 % on day 1, 0 % on day 2, for ever.
for (const [name, off, spread, low, high] of [["stopped 3 days before", 3 * DAY, true, 35, 65], ["stopped 1 day before", DAY, true, 35, 65],
  ["not stopped", 0, true, 35, 65],
  // If every ended site ended in the same hour, 1.0.2 itself swings between 12 and 89 %: only "as in 1.0.2" is asked.
  ["not stopped, all ended in one hour", 0, false, 0, 100]]) {
  test(`share of groups with an open site, 1.0.2 world ${name}: as in 1.0.2, ${low}-${high} %, every 6 h to day 6`, () => {
    const groups = 200, w = world({ groups, spread }); w.now += off;
    const from = w.now, expected = openIn102([...w.rows.values()], from);
    for (let hours = 6; hours <= 144; hours += 6) {
      w.run(from + hours * HOUR - w.now, () => noneDoubled(w));
      const share = 100 * w.open().length / groups;
      assert.ok(share >= low && share <= high, `${share} % at ${hours} h`);
      assert.ok(Math.abs(share - 100 * expected(w.now) / groups) <= 5, `${share} % at ${hours} h, 1.0.2 has ${100 * expected(w.now) / groups} %`);
    }
  });
}

test("all old sites ended while the world was off: 37 minutes for those a day over, the others a day later", () => {
  const w = world(); w.now += 3 * DAY;
  w.run(FILL_MS);
  assert.deepEqual(w.ours().map(w.group).sort((a, b) => a - b), Array.from({ length: GROUPS / 2 }, (_, i) => 2 * i + 1),
    "every group whose site had ended has its next one");
  assert.equal(w.rows.size, GROUPS, "each group has one row: its next site, or its old one, ended now");
  assert.equal(w.open().length, GROUPS / 2);
  w.run(DAY); w.run(FILL_MS);
  assert.deepEqual(w.ours().map(w.group).sort((a, b) => a - b), Array.from({ length: GROUPS / 2 }, (_, i) => 2 * i));
  assert.equal([...w.rows.values()].filter(isOldLivingGas).length, 0);
});

test("the next site opens one system on, as 1.0.2 moved it", () => {
  const w = world({ groups: 2 }); w.now += DAY;
  const before = [...w.rows.values()][1].solarSystemID; // group 1, ended, second system
  w.run(PASS);
  assert.deepEqual(w.ours().map(row => row.solarSystemID), [before + 1]);
});

test("an old site with an open load stays until the load is paid, once; it does not end before, and its group opens nothing", () => {
  const w = world({ groups: 1 }); w.now += 2 * DAY;
  const [id, row] = [...w.rows][0];
  w.rows.set(id, { ...row, spawnState: { gasExtraction: { version: 1 } } });
  w.holdFull.add(id);
  w.run(5 * 60_000);
  assert.equal(w.rows.get(id).lifecycleState, "active"); assert.equal(w.rows.size, 1); assert.deepEqual(w.paid, []);
  assert.ok(w.warned.length >= 4 && w.warned.length <= 6, "asked once a minute, not every pass");
  w.holdFull.clear();
  w.run(70_000);
  assert.deepEqual(w.paid, [id]); assert.equal(w.rows.get(id).lifecycleState, "despawned"); assert.equal(w.ours().length, 0);
  w.run(DAY + PASS);
  assert.deepEqual(w.paid, [id]); assert.ok(!w.rows.has(id)); assert.equal(w.ours().length, 1);
});

test("the old site was removed from outside, or a ship is still on its grid", () => {
  const w = world({ groups: 2 }); w.now += DAY; // 0: open old site, 1: ended old site
  const [active, ended] = [...w.rows.keys()];
  w.held.add(ended);
  w.run(MIN5); assert.equal(w.ours().length, 0, "nobody is thrown out of an ended site"); assert.ok(w.rows.has(ended));
  w.rows.delete(active);
  w.held.clear();
  w.run(PASS);
  assert.deepEqual(w.ours().map(w.group).sort(), [0, 1]);
});

test("a restart in the middle, and a visit, open nothing twice and forget no pause", () => {
  const w = world({ groups: 40 }); w.now += 2 * DAY;
  w.run(2 * PASS); const half = w.ours().length; assert.ok(half > 0 && half < 20);
  w.start(); // everything LU remembers comes from the rows
  const visited = FIRST + 39 * 4;
  assert.equal(w.service.onSystemWake(visited, w.now), null, "its old site is still there");
  w.run(80_000, () => noneDoubled(w));
  assert.equal(w.ours().length, 20); assert.equal(w.rows.size, 40);
  w.start(); // the 20 others ended a moment ago
  assert.equal(w.service.onSystemWake(FIRST, w.now), null, "a visit does not shorten the pause");
  w.run(12 * HOUR, () => noneDoubled(w)); assert.equal(w.ours().length, 20);
  w.run(12 * HOUR + MIN5, () => noneDoubled(w));
  assert.deepEqual(w.ours().map(w.group).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => 2 * i));
});

test("a restart ten minutes into the fill forgets no group", () => {
  const w = world(); w.now += 3 * DAY;
  w.run(10 * 60_000);
  const before = w.ours().length; assert.ok(before > 0 && before < GROUPS / 4);
  w.start(); // only the saved rows are left of the first run
  w.run(FILL_MS);
  assert.equal(new Set(w.ours().map(w.group)).size, GROUPS / 2); assert.equal(w.rows.size, GROUPS);
});

test("a stop between opening the next site and clearing the old one: one site, no old row left over", () => {
  const w = world({ groups: 2 }); w.now += 2 * DAY;
  const ended = [...w.rows.keys()][1], remove = w.deps.remove;
  w.deps.remove = () => 0; // the server ends here
  w.run(PASS); assert.deepEqual(w.ours().map(w.group), [1]); assert.ok(w.rows.has(ended));
  w.deps.remove = remove; w.start();
  w.run(PASS); assert.deepEqual(w.ours().map(w.group), [1]); assert.ok(!w.rows.has(ended)); assert.equal(w.rows.size, 2);
});

// Red when index() or partition() keeps its half-filled map: the visit opens a site beside the running one.
for (const broken of ["list", "systems"]) {
  test(`a first look that fails (${broken}) is no look: the next one is complete, and no second site opens`, () => {
    const w = world({ groups: 3, old: false }); w.service.onSystemWake(FIRST, w.now);
    const good = w.deps[broken]; w.deps[broken] = () => { throw new Error("read failed"); };
    w.service = createKnownSpaceGas(w.deps);
    assert.throws(() => { w.service.index(); w.service.listGroups(); }, /read failed/);
    w.deps[broken] = good;
    w.now += DAY / 2;
    assert.equal(w.service.onSystemWake(FIRST, w.now), null); noneDoubled(w); assert.equal(w.ours().length, 1);
    assert.ok(w.service.onSystemWake(FIRST + 4, w.now), "the other groups work");
  });
  test(`the same with old 1.0.2 sites (${broken}): each group is counted once`, () => {
    const w = world({ groups: 4 }); w.now += 2 * DAY;
    const good = w.deps[broken]; w.deps[broken] = () => { throw new Error("read failed"); };
    w.service = createKnownSpaceGas(w.deps); assert.throws(() => w.service.index(), /read failed/);
    w.deps[broken] = good;
    w.run(MIN5, () => noneDoubled(w)); assert.deepEqual(w.ours().map(w.group).sort(), [1, 3]);
  });
}

// Red without the sort in pass(): 6 tries a pass, 6 passes a minute, and the first 36 in the map take them all.
test("40 groups that always fail take no turn from the others", () => {
  const w = world({ groups: 300 }); w.now += 3 * DAY;
  const settle = w.deps.settle, stuck = new Set([...w.rows.keys()].slice(0, 40));
  w.deps.settle = id => stuck.has(id) ? { success: false, errorMsg: "GAS_CARGO_LIFE_CHANGED" } : settle(id);
  w.run(HOUR);
  assert.deepEqual(w.ours().map(w.group).sort((a, b) => a - b), Array.from({ length: 130 }, (_, i) => 41 + 2 * i));
  for (const id of stuck) assert.ok(w.rows.has(id), "a stuck load keeps its site");
});

// Stock's planner puts its own gas under the number 1.0.2's site has, in every system. The real runtime's side of
// this is asked in gasTransitionTouchesOwnSiteOnly.test.js.
test("a running old site becomes LU's own under a free number, with its half-mined clouds; what cannot is left to stock", t => {
  const state = require("../src/services/dungeon/dungeonRuntimeState");
  const nebula = catalog.SITE_ROWS.find(row => row.valueBand === "highsec").dungeonID, reservoir = 3555;
  const hintsOf = id => ({ miningRocks: Object.entries(catalog.siteRow(id).quantities).map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity, count: 1 })),
    encounters: [{ key: "perimeter_sleepers", spawnQuery: "sleepers_deadspace" }] });
  const cloudID = (siteID, ordinal) => 6_600_000_000_000 + siteID * 1_000 + ordinal;
  const row = (id, more = {}) => ({ instanceID: id, solarSystemID: 30_000_142, siteFamily: "gas", siteKind: "anomaly", lifecycleState: "active",
    templateID: `client-dungeon:${nebula}`, siteKey: `sceneanomalysite:${id}`, metadata: { siteID: 700 + id, spawnFamilyKey: "gas_nebula", gasPolicyVersion: 1 },
    runtimeFlags: { universeSeeded: true, universePersistent: true }, timers: { createdAtMs: 1, expiresAtMs: 99 }, spawnState: {}, ...more });
  const mined = row(1, { spawnState: { miningRockRemainingByID: { [cloudID(701, 1)]: 40 }, gasExtractionSequence: 3 } });
  const rows = [mined, row(2), row(3, { lifecycleState: "completed" }), row(4, { spawnState: { gasExtraction: { sequence: 1 } } }),
    row(5, { templateID: `client-dungeon:${reservoir}`, spawnState: { encounterStatesByKey: { perimeter_sleepers: { spawnedAtMs: 5 } } } }),
    row(6, { templateID: `client-dungeon:${reservoir}`, spawnState: { encounterStatesByKey: { perimeter_sleepers: { spawnedAtMs: 5, completedAtMs: 6 } } } }), row(7, { spawnState: { miningRockRemainingByID: { 12345: 1 } } }),
    row(8, { templateID: "client-dungeon:1" })];
  const table = { instancesByID: Object.fromEntries([...rows, row(9)].map(one => [one.instanceID, structuredClone(one)])) };
  const engine = { dungeonRuntime: { getInstanceRef: id => rows.find(one => one.instanceID === id) || null },
    dungeonAuthority: { getTemplateByIDReadOnly: id => catalog.siteRow(id) ? { templateID: id, populationHints: hintsOf(id) } : null },
    dungeonUniverseSiteService: { listGasCloudDescriptors: (site, hints) => hints.miningRocks.map((rock, i) => ({ cloudID: cloudID(site.metadata.siteID, i + 1) })) } };
  t.mock.method(state, "mutateState", work => { work(table); return { success: true }; });
  const { offStockClock } = defaults(engine);
  offStockClock([1, 2, 3, 4, 5, 6, 7, 8, 99]);
  const now = table.instancesByID, own = id => now[id].runtimeFlags.luOwnedSite === true;
  for (let id = 1; id <= 8; id++) {
    assert.equal(now[id].runtimeFlags.universePersistent, false); assert.equal(catalog.isAmbientGas(now[id]), true, "still gas for everybody");
    assert.equal(isOldLivingGas(now[id]), true, "still the memory of its group");
    assert.deepEqual(now[id].timers, rows[id - 1].timers); assert.equal(now[id].siteKey, rows[id - 1].siteKey);
  }
  const { isOwnSite } = require("../src/_secondary/dungeonRuntimeSeams");
  assert.deepEqual([1, 2, 3, 6].map(own), [true, true, true, true]); assert.equal(isOwnSite(now[1]), true);
  assert.equal(new Set([1, 2, 6].map(id => now[id].metadata.siteID)).size, 3);
  assert.ok([1, 2, 6].every(id => now[id].metadata.siteID > 8_301_000_000_000 && now[id].spawnState.siteID === now[id].metadata.siteID));
  assert.ok([1, 2, 6].every(id => now[id].metadata.luFormerSiteID === 700 + id), "the ships saved inside still name this one");
  assert.ok([1, 2, 6].every(id => now[id].siteOrigin === "living_universe_authored"), "stock plans nothing from these rows");
  assert.deepEqual(now[1].spawnState.miningRockRemainingByID, { [cloudID(now[1].metadata.siteID, 1)]: 40 }, "the mined cloud stays mined");
  assert.equal(now[1].spawnState.gasExtractionSequence, 3, "the receipt numbers go on");
  assert.ok(now[6].spawnState.populationHints.encounters.every(plan => plan.spawnQuery === "npc_deadspace_hostiles"), "pirates, as in 1.0.2");
  assert.deepEqual(now[6].spawnState.encounterStatesByKey, rows[5].spawnState.encounterStatesByKey, "dead guards stay dead");
  assert.equal(now[2].spawnState.populationHints, undefined);
  for (const id of [4, 5, 7, 8]) { // a load on its way, living guards, an unknown cloud, not in the gas list
    assert.equal(own(id), false); assert.equal(now[id].metadata.siteID, 700 + id); assert.deepEqual(now[id].spawnState, rows[id - 1].spawnState);
  }
  // The next start asks again: a paid load no longer keeps site 4 out, the others stay out and nothing is saved for them.
  const saves = state.mutateState.mock.callCount(); // the rows below are read as the first look left them
  const wasRows = rows.splice(0, rows.length, ...[4, 5, 7, 8].map(id => structuredClone(now[id])));
  offStockClock([5, 7, 8]);
  assert.equal(state.mutateState.mock.callCount(), saves);
  delete rows[0].spawnState.gasExtraction; delete now[4].spawnState.gasExtraction;
  offStockClock([4, 5, 7, 8]);
  assert.deepEqual([4, 5, 7, 8].map(own), [true, false, false, false]); assert.ok(now[4].metadata.siteID > 8_301_000_000_000);
  rows.splice(0, rows.length, ...wasRows);
  assert.deepEqual(now[9], row(9), "a row nobody named is not touched"); assert.equal(now[99], undefined);
  const stock = row(3); delete stock.metadata.gasPolicyVersion; stock.runtimeFlags.universePersistent = false;
  assert.equal(catalog.isAmbientGas(stock), false);
  t.mock.method(state, "mutateState", () => ({ success: false, errorMsg: "SAVE" }));
  assert.throws(() => defaults(engine).offStockClock([1]), /SAVE/);
});

test("a new world still fills by visits, and the switch off opens nothing", () => {
  const fresh = world({ groups: 3, old: false }); fresh.run(HOUR); assert.equal(fresh.rows.size, 0);
  assert.ok(fresh.service.onSystemWake(FIRST, fresh.now)); assert.equal(fresh.ours().length, 1);
  const off = world({ groups: 3 }); off.deps.enabled = false; off.now += 2 * DAY; off.run(HOUR);
  assert.equal(off.ours().length, 0);
});

// Red without takeOver() in start(): the rows are read once, and a site whose load was open at the first look is never asked again.
test("the first look at the old sites happens before stock's scheduler starts; start() asks again, after the open loads are paid", t => {
  const boot = require("node:fs").readFileSync(require.resolve("../bootstrap"), "utf8");
  const look = boot.indexOf("luBoot.keepOldGasSites(luContext)"), scheduler = boot.indexOf("await productionSchedulerRuntime.start()");
  assert.ok(look > 0 && look < scheduler);
  const sync = require("node:fs").readFileSync(require.resolve("../src/services/dungeon/dungeonUniverseSiteService"), "utf8");
  const paid = sync.indexOf('require("../../_secondary/gasSites").recoverPending('), started = sync.indexOf('require("../../_secondary/knownSpaceGasSites").start()');
  assert.ok(paid > 0 && paid < started);
  let looked = 0;
  require("../src/_secondary/luBoot").keepOldGasSites({ load: file => {
    assert.equal(file, "./src/_secondary/knownSpaceGasSites"); return { firstLook: () => { looked += 1; } }; } });
  assert.equal(looked, 1);
  const api = require("../src/modApi"), asked = [];
  t.mock.method(api.dungeonRuntime, "listInstancesByFamily", family => { asked.push(family); return []; });
  t.mock.method(globalThis, "setInterval", () => ({ unref() { asked.push("ticker"); } }));
  require("../src/_secondary/knownSpaceGasSites").start();
  assert.deepEqual(asked, ["gas", "gas", "ticker"]);
});
