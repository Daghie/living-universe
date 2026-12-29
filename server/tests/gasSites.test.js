"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/_secondary/gasSiteCatalog");
const real = require("./helpers/realDungeonBase");
const { createExtraction } = require("../src/_secondary/gasSiteExtraction");
const { createGasSites } = require("../src/_secondary/gasSites");
const known = require("../src/_secondary/knownSpaceGasSites");

// 1.0.2 changed stock's own gas sites. Since stock 261223.2 those stay stock's, and LU's sites stand beside them
// under their own ids (_secondary/knownSpaceGasSites.js). The rows below ask of LU's sites what 1.0.2 asked.
// Old sites of a 1.0.2 world: knownSpaceGasConverted.test.js.
const { PREFIX } = known;
const DAY = 86_400_000;
const clone = value => structuredClone(value);
const gas = (id = 1, systemID = 1, state = "active") => ({ instanceID: id,
  solarSystemID: systemID, siteFamily: "gas", siteKind: "anomaly", templateID: PREFIX + catalog.SITE_ROWS[0].dungeonID,
  siteKey: `lu:known-gas:${systemID}:${id}`, lifecycleState: state,
  runtimeFlags: { universeSeeded: true, universePersistent: false, luOwnedSite: true },
  metadata: { siteID: id, spawnFamilyKey: "lu_known_gas", gasGroup: 1, rotationIndex: id }, spawnState: {}, position: { x: 1, y: 2, z: 3 },
  timers: { createdAtMs: 100, expiresAtMs: 200, completedAtMs: state === "completed" ? 200 : null } });
const now = 200 + DAY;

// Rows in memory, the real service on top.
function world({ systems = 8, band = () => "highsec", rows: saved = [], template } = {}) {
  const rows = new Map(saved.map(row => [row.instanceID, row]));
  const w = { rows, nextID: 1 + Math.max(0, ...rows.keys()), systemReads: 0, warned: [], held: new Set(), paid: [], full: new Set(), opened: [] };
  w.deps = { enabled: true, warn: line => w.warned.push(line), position: () => ({ x: 0, y: 0, z: 0 }),
    systems: () => { w.systemReads += 1; return Array.from({ length: systems }, (_, i) => ({ systemID: i + 1, band: band(i + 1) })); },
    template: template || (id => ({ templateID: id, resolvedName: "Nebula", populationHints: {} })),
    list: () => [...rows.values()], inSystem: id => [...rows.values()].filter(row => row.solarSystemID === id),
    read: id => rows.get(id) || null,
    create: options => {
      const row = { ...gas(w.nextID, options.solarSystemID), ...options, instanceID: w.nextID++,
        timers: { createdAtMs: options.nowMs, expiresAtMs: options.expiresAtMs } };
      rows.set(row.instanceID, row); w.opened.push(row); return row;
    },
    expire: (id, nowMs) => { const row = rows.get(id);
      rows.set(id, { ...row, lifecycleState: "despawned", timers: { ...row.timers, despawnAtMs: nowMs } }); },
    settle: id => {
      if (!rows.get(id)?.spawnState.gasExtraction) return { success: true };
      if (w.full.has(id)) return { success: false, errorMsg: "GAS_CARGO_NOT_DURABLE" };
      w.paid.push(id); rows.set(id, { ...rows.get(id), spawnState: {} }); return { success: true };
    },
    remove: id => rows.delete(id) ? 1 : 0, gridHeld: row => w.held.has(row.instanceID), offStockClock() {} };
  w.restart = () => { w.service = known.createKnownSpaceGas(w.deps); return w; };
  return w.restart();
}
// The gas pack merged into the real base, once for the file: { client-dungeon:<id> -> template }.
let merged = null;
const packed = () => (merged ||= real.mergedPack("evejs-gas-sites-1.2.2.json").templates);
const bandOf = row => catalog.siteRow(row.templateID).valueBand;

test("real reference identities produce the exact owner bands and gas amounts, on LU's copies only", { skip: real.skipReason() }, () => {
  const templates = packed();
  assert.equal(Object.keys(templates).length, 74); assert.equal(catalog.SITE_ROWS.length, 74);
  const before = clone(templates);
  const engine = { dungeonAuthority: { getTemplateByID: id => clone(templates[id]), getTemplateByIDReadOnly: id => templates[id] || null } };
  const counts = { highsec: 0, nullsec: 0, lowsec: 0 };
  for (const row of catalog.SITE_ROWS) {
    const stock = templates[`client-dungeon:${row.dungeonID}`];
    for (const readOnly of [false, true]) {
      const site = known.getTemplate(PREFIX + row.dungeonID, readOnly, engine);
      assert.ok(site, `${row.dungeonID} is usable`);
      assert.equal(site.templateID, PREFIX + row.dungeonID); assert.equal(site.siteKind, "anomaly");
      assert.equal(site.entryObjectTypeID, 28356); assert.equal(site.populationHints.siteKind, "anomaly");
      assert.deepEqual(site.populationHints.miningRocks, stock.populationHints.miningRocks);
      const value = site.populationHints.miningRocks.reduce((sum, cloud) =>
        sum + cloud.quantity * (cloud.count || 1) * catalog.BY_TYPE.get(cloud.typeID).averagePrice, 0);
      assert.ok(Math.abs(catalog.finiteValue(site.templateID) - value) < 0.01);
      const expected = value <= 150e6 ? "highsec" : value <= 650e6 ? "nullsec" : "lowsec";
      assert.equal(row.valueBand, expected);
      // The nine fullerite reservoirs keep 1.0.2's pirates (pack 1.2.1); everybody else keeps the pack's defenders.
      if (row.dungeonID >= 3555 && row.dungeonID <= 3563) {
        assert.ok(site.populationHints.encounters.length > 0);
        assert.ok(site.populationHints.encounters.every(plan => plan.spawnQuery === "npc_deadspace_hostiles" && plan.amount > 0));
      } else assert.deepEqual({ encounters: site.populationHints.encounters, encounter: site.populationHints.encounter },
        { encounters: stock.populationHints.encounters, encounter: stock.populationHints.encounter });
    }
    counts[row.valueBand] += 1;
  }
  assert.deepEqual(counts, { highsec: 28, nullsec: 37, lowsec: 9 });
  assert.deepEqual(templates, before, "stock's own templates are not touched");
  assert.equal(known.getTemplate(`client-dungeon:${catalog.SITE_ROWS[0].dungeonID}`, true, engine), null, "stock's id is stock's");
  assert.equal(catalog.isAmbientGas({ ...gas(), runtimeFlags: { universeSeeded: true, universePersistent: true },
    metadata: { spawnFamilyKey: "event_gas" } }), false);
  for (const name of ["Chartreuse Cytoserocin", "Gamboge Cytoserocin", "Hiemal Vapor"])
    assert.equal(catalog.GAS_ITEMS.some(row => row.name === name), false);
});

test("a changed finite quantity or a missing pack takes only the affected sites out", { skip: real.skipReason() }, () => {
  const all = clone(packed());
  const engine = { dungeonAuthority: { getTemplateByID: id => clone(all[id]), getTemplateByIDReadOnly: id => all[id] || null } };
  const highsec = catalog.SITE_ROWS.filter(row => row.valueBand === "highsec"), bad = highsec[0];
  all[`client-dungeon:${bad.dungeonID}`].populationHints.miningRocks[0].quantity += 1;
  assert.equal(known.getTemplate(PREFIX + bad.dungeonID, true, engine), null);
  assert.ok(known.getTemplate(PREFIX + highsec[1].dungeonID, true, engine));
  const w = world({ systems: 800, template: id => known.getTemplate(id, true, engine) });
  for (let system = 1; system <= 800; system += 4) assert.ok(w.service.onSystemWake(system, now), "another site takes its place");
  assert.ok(w.opened.every(row => row.templateID !== PREFIX + bad.dungeonID && bandOf(row) === "highsec"));
  const none = world({ template: () => null });
  assert.doesNotThrow(() => assert.equal(none.service.onSystemWake(1, now), null)); assert.equal(none.rows.size, 0);
});

test("lowsec mixture keeps the best pool and 30% of the middle pool; other bands keep their own", () => {
  const w = world({ systems: 12_000, band: id => id <= 8_000 ? "lowsec" : id <= 10_000 ? "highsec" : "nullsec" });
  for (let system = 1; system <= 12_000; system += 4) assert.ok(w.service.onSystemWake(system, now));
  const got = (from, to, band) => w.opened.filter(row => row.solarSystemID > from && row.solarSystemID <= to && bandOf(row) === band);
  assert.equal(got(0, 8_000, "nullsec").length + got(0, 8_000, "lowsec").length, 2_000);
  const middle = got(0, 8_000, "nullsec").length;
  assert.ok(middle >= 480 && middle <= 720, `middle-value pool ${middle}/2000`);
  assert.equal(got(8_000, 10_000, "highsec").length, 500); assert.equal(got(10_000, 12_000, "nullsec").length, 500);
  assert.equal(new Set(got(0, 8_000, "lowsec").map(row => row.templateID)).size, 9, "every best site is in the pool");
  assert.equal(new Set(got(0, 8_000, "nullsec").map(row => row.templateID)).size, 37, "every middle site is in the pool");
});

test("G2/G3/G5: one slot per four systems, excluded systems empty, restart restores rotating host", () => {
  const w = world({ systems: 8_490, band: id => id === 1 ? null : id <= 3_000 ? "highsec" : id <= 4_500 ? "lowsec" : id <= 5_886 ? "nullsec" : null });
  const site = gas(2, 2, "completed"); site.metadata.gasGroup = 2; w.rows.set(2, site); w.nextID = 3;
  for (let system = 1; system <= 8_490; system++) w.service.onSystemWake(system, now - 1);
  assert.equal(w.systemReads, 1);
  assert.ok(w.rows.size < 5_885 / 4 + 4 && w.rows.size > 1_400);
  assert.ok(w.opened.every(row => row.solarSystemID !== 1 && row.solarSystemID <= 5_886), "excluded systems and wormholes stay stock's");
  assert.ok(w.opened.every(row => row.metadata.gasGroup !== 2), "the group of the saved site opens no second one");
  const group = w.service.listGroups().find(row => row.members.includes(2));
  assert.deepEqual(group.members, [2, 3, 4, 5]);
  const size = w.rows.size;
  for (let system = 1; system <= 5_886; system++) assert.equal(w.service.onSystemWake(system, now), null, "a second visit opens nothing");
  assert.equal(w.rows.size, size);

  const two = world({ rows: [gas(2, 3, "completed")] });
  assert.equal(catalog.respawnAt(two.rows.get(2)), now); assert.equal(catalog.respawnAt(clone(two.rows.get(2))), now);
  two.restart(); // only the saved row knows the host
  assert.equal(two.service.pass(now - 1), 0);
  two.service.pass(now);
  assert.deepEqual([...two.rows.values()].map(row => row.solarSystemID), [4], "the next system of the group");
  const surplus = world({ rows: [gas(2, 2, "completed"), gas(3, 4)] }); // a stop left two: the open one counts
  surplus.service.pass(150); assert.deepEqual([...surplus.rows.keys()], [3], "legacy surplus cannot multiply canonical slots");
  assert.equal(surplus.opened.length, 0);
});

function extractionFixture(fault) {
  let stored = gas(); let cargo = 0; let saves = 0;
  const receipts = new Map();
  let fail = fault;
  const deps = { retire: key => {
    if (fail === "retire-before") { fail = null; throw new Error("injected retire failure"); }
    receipts.delete(key);
    if (fail === "retire-after") { fail = null; throw new Error("lost retire reply"); }
    return { success: true, durable: true };
  }, read: () => clone(stored), save: (_, patch) => {
    saves += 1;
    if (fail === `save${saves}`) { fail = null; throw new Error("injected source failure"); }
    stored.spawnState = { ...stored.spawnState, ...clone(patch) };
  }, grant: pending => {
    if (fail === "grant-before") { fail = null; throw new Error("injected cargo failure"); }
    if (!receipts.has(pending.receiptKey)) { cargo += pending.quantity; receipts.set(pending.receiptKey, pending.quantity); }
    if (fail === "grant-after") { fail = null; throw new Error("lost durable cargo reply"); }
    return { success: true, durable: true };
  } };
  return { deps, stored: () => stored, cargo: () => cargo, receipts };
}
const cycle = { instanceID: 1, cloudID: 77, typeID: 25268, ownerID: 5, shipID: 6, flagID: 5,
  before: 100, debit: 10, quantity: 10, nowMs: 50 };
for (const fault of [null, "save1", "grant-before", "grant-after", "save2", "retire-before", "retire-after"]) {
  test(`real cargo is credited once and source debited once across restart at ${fault || "normal completion"}`, () => {
    const f = extractionFixture(fault);
    const extraction = createExtraction(f.deps);
    if (fault) assert.throws(() => extraction.transfer(cycle));
    else assert.equal(extraction.transfer(cycle).success, true);
    const restarted = createExtraction(f.deps);
    if (fault === "save1") assert.equal(restarted.transfer(cycle).success, true);
    else assert.equal(restarted.recover(1, 60).success, true);
    assert.equal(f.cargo(), 10);
    assert.equal(f.stored().spawnState.miningRockRemainingByID["77"], 90);
    assert.equal(f.stored().spawnState.gasExtraction, null);
    assert.equal(f.receipts.size, 0, "confirmed custody retires its temporary inventory receipt");
    assert.equal(restarted.transfer(cycle).replayed, true, "stale scene refreshes without re-crediting gas");
  });
}

test("successful cycles keep no growing gas receipt history", () => {
  const f = extractionFixture();
  const service = createExtraction(f.deps);
  for (let i = 0; i < 100; i++) {
    assert.equal(service.transfer({ ...cycle, before: 100 - i, quantity: 1, debit: 1 }).success, true);
    assert.equal(f.receipts.size, 0);
  }
  assert.equal(f.cargo(), 100);
  assert.equal(f.stored().spawnState.gasExtractionSequence, 100);
  assert.equal(f.stored().spawnState.miningRockRemainingByID["77"], 0);
});

test("pending cycle replay asks the scene to refresh, and invalid debits never create custody", () => {
  const f = extractionFixture("grant-before");
  assert.throws(() => createExtraction(f.deps).transfer(cycle));
  const replay = createExtraction(f.deps).transfer(cycle);
  assert.equal(replay.replayed, true); assert.equal(f.cargo(), 10);
  for (const debit of [0, -1, 101, NaN, Infinity]) {
    const fresh = extractionFixture();
    assert.equal(createExtraction(fresh.deps).transfer({ ...cycle, debit }).success, false);
    assert.equal(fresh.cargo(), 0);
  }
});

test("the authoritative cloud rejects invented identities, gas types and quantities before any custody write", () => {
  for (const patch of [{ cloudID: 88 }, { typeID: 30370 }, { before: 101 }]) {
    const f = extractionFixture();
    const service = createExtraction({ ...f.deps, source: (_, id) => Number(id) === 77
      ? { typeID: 25268, remainingQuantity: 100 } : null });
    assert.equal(service.transfer({ ...cycle, ...patch }).errorMsg, "GAS_SOURCE_MISMATCH");
    assert.equal(f.cargo(), 0); assert.deepEqual(f.stored().spawnState, {});
  }
});

test("G3: one successor, replay, own identity, early deadline and pending custody", () => {
  const w = world({ rows: [gas(1, 1, "completed")] });
  assert.equal(w.service.pass(now - 1), 0); assert.equal(w.opened.length, 0);
  w.service.pass(now);
  assert.equal(w.opened.length, 1); assert.deepEqual([...w.rows.keys()], [2]); assert.equal(w.rows.get(2).solarSystemID, 2);
  assert.equal(w.service.pass(now), 0); w.restart(); assert.equal(w.service.pass(now), 0);
  assert.equal(w.rows.size, 1, "replay creates no second successor");
  // 99 days off: one site is open, not one per missed day, and no site ever reuses an identity.
  const keys = new Set([w.rows.get(2).siteKey]), ids = new Set([w.rows.get(2).metadata.siteID]);
  for (let at = now + 99 * DAY, turn = 0; turn < 40; turn++, at += DAY + 10_000) {
    const before = w.opened.length;
    w.service.pass(at); w.service.pass(at + 10_000);
    assert.ok(w.opened.length - before <= 1); assert.equal(w.rows.size, 1);
    if (w.opened.length === before) continue;
    const row = w.opened.at(-1);
    assert.ok(!keys.has(row.siteKey) && !ids.has(row.metadata.siteID)); keys.add(row.siteKey); ids.add(row.metadata.siteID);
  }
  assert.ok(keys.size > 15);
  const blocked = world({ rows: [{ ...gas(1, 1, "completed"), spawnState: { gasExtraction: { receiptKey: "pending" } } }] });
  blocked.full.add(1);
  blocked.service.pass(now); assert.deepEqual([...blocked.rows.keys()], [1]); assert.equal(blocked.opened.length, 0);
  blocked.full.clear();
  blocked.service.pass(now + 60_000); assert.deepEqual(blocked.paid, [1]); assert.equal(blocked.rows.size, 1); assert.equal(blocked.opened.length, 1);
});

test("normal expiry keeps the 24h journal; a corrupt successor never deletes its predecessor", () => {
  const w = world({ rows: [gas()] });
  assert.equal(w.service.pass(199), 0);
  w.service.pass(200);
  assert.equal(w.rows.get(1).lifecycleState, "despawned"); assert.equal(catalog.respawnAt(w.rows.get(1)), now);
  const before = clone([...w.rows]), create = w.deps.create;
  w.deps.create = () => { throw new Error("bad template"); };
  w.service.pass(now);
  assert.deepEqual([...w.rows], before); assert.equal(w.warned.length, 1);
  w.deps.create = create;
  w.service.pass(now + 60_000); assert.deepEqual([...w.rows.keys()], [2]);
});

test("R1-c: a site with an open load is neither ended nor replaced before the load is paid", () => {
  const w = world({ rows: [{ ...gas(), spawnState: { gasExtraction: { receiptKey: "pending-extraction", cloudID: 77 } } }] });
  w.full.add(1); const before = clone(w.rows.get(1));
  w.service.pass(now);
  assert.deepEqual(w.rows.get(1), before, "the gasExtraction row is untouched"); assert.match(w.warned[0], /GAS_CARGO_NOT_DURABLE/);
  w.full.clear();
  w.service.pass(now + 60_000);
  assert.deepEqual(w.paid, [1]); assert.equal(w.rows.get(1).lifecycleState, "despawned");
});

test("bounded gas lifecycle skips occupied grids, isolates bad sites and moves only its retry boundary", () => {
  const row = (id, system) => ({ ...gas(id, system, "completed"), metadata: { ...gas(id).metadata, gasGroup: system } });
  const w = world({ systems: 12, rows: [row(1, 1), row(2, 5), row(3, 9)] }); w.held.add(3);
  const create = w.deps.create;
  w.deps.create = options => { if (options.solarSystemID === 2) throw new Error("damaged catalog"); return create(options); };
  w.service.pass(now);
  assert.deepEqual(w.opened.map(site => site.solarSystemID), [6]); assert.equal(w.warned.length, 1);
  assert.ok(w.rows.has(1)); assert.ok(w.rows.has(3), "a ship is still on its grid");
  w.service.pass(now + 1); w.service.pass(now + 59_999); assert.equal(w.warned.length, 1, "asked again after a minute only");
  w.held.clear(); w.deps.create = create; w.service.pass(now + 60_000);
  assert.deepEqual(w.opened.map(site => site.solarSystemID).sort((a, b) => a - b), [2, 6, 10]); assert.equal(w.rows.size, 3);
  const many = world({ systems: 800, rows: Array.from({ length: 200 }, (_, i) => row(i + 1, i * 4 + 1)) });
  assert.equal(many.service.pass(now), 6, "one pass changes six sites, whatever is due"); assert.equal(many.opened.length, 6);
  let last = 6; for (let i = 1; i < 80 && last; i++) { last = many.service.pass(now + i * 10_000); assert.ok(last <= 6); }
  assert.equal(many.opened.length, 200); assert.equal(many.rows.size, 200, "the rest follows in the next passes");
});

test("#252 discovery and Monitor inspect existing finite gas without seeding, claims or writes", () => {
  const active = gas(); const terminal = gas(2, 1, "completed");
  let reads = 0;
  const service = createGasSites({ dungeonRuntime: {
    listActiveInstancesBySystem(id) { reads += 1; assert.equal(id, 1); return [clone(active)]; },
    listInstancesBySystem() { return [clone(active), clone(terminal), { ...clone(terminal), instanceID: 3,
      runtimeFlags: { universeSeeded: true, universePersistent: true }, metadata: { siteID: 3, spawnFamilyKey: "gas_nebula" } }]; },
  }, dungeonAuthority: { getTemplateByID: () => ({ resolvedName: "Reservoir", populationHints: {} }) },
  dungeonUniverseSiteService: { listGasCloudDescriptors: () => [{ cloudID: 77, typeID: 30370,
    originalQuantity: 100, remainingQuantity: 12 }] } });
  const found = service.findGasSites(1);
  assert.equal(found.length, 1); assert.equal(found[0].clouds[0].name, "Fullerite-C50");
  assert.equal(found[0].totalRemainingQuantity, 12); assert.equal(found[0].valueBand, catalog.SITE_ROWS[0].valueBand);
  assert.equal(service.inspectGasSites(1)[1].respawnAtMs, now);
  assert.equal(service.inspectGasSites(1)[2].respawnAtMs, null, "stock decides for stock's own site");
  found[0].position.x = 999; assert.equal(active.position.x, 1);
  assert.deepEqual(service.findGasSites("invalid"), []); assert.equal(reads, 1);
});

test("Monitor Atlas: world-wide gas list and rotation groups are reads, never seeds", () => {
  const active = gas(1, 5), terminal = gas(2, 9, "completed"), other = { ...gas(3, 6), siteFamily: "ore" };
  const asked = [];
  const service = createGasSites({ dungeonRuntime: {
    listInstancesByFamily(family, options) { asked.push([family, options]); return [clone(active), clone(terminal), clone(other)]; },
  }, dungeonAuthority: { getTemplateByID: () => ({ resolvedName: "Reservoir", populationHints: {} }) },
  dungeonUniverseSiteService: { listGasCloudDescriptors: () => [{ cloudID: 77, typeID: 30370,
    originalQuantity: 100, remainingQuantity: 12 }] } });
  const listed = service.listGasSites();
  assert.deepEqual(asked, [["gas", { full: true }]]);
  assert.deepEqual(listed.map(row => [row.systemID, row.lifecycleState]), [[5, "active"], [9, "completed"]]);
  const w = world({ systems: 10, band: id => id <= 8 ? "highsec" : "lowsec", rows: [gas(4, 3)] });
  assert.deepEqual(w.service.listGroups(), [
    { band: "highsec", members: [1, 2, 3, 4], hostSystemIDs: [3] },
    { band: "highsec", members: [5, 6, 7, 8], hostSystemIDs: [] },
    { band: "lowsec", members: [9, 10], hostSystemIDs: [] }]);
  assert.equal(w.rows.size, 1, "listing creates nothing");
});

// W44/R39 Item 1 rows, on the real dungeon runtime: a change of an LU site never waits for the disk on the game
// thread. The write leaves the table dirty; the store's own async flush saves it.
function seeded(rows) {
  const state = require("../src/services/dungeon/dungeonRuntimeState");
  const runtime = require("../src/services/dungeon/dungeonRuntime");
  runtime.resetRuntimeForTests();
  assert.equal(state.writeState({ instancesByID: Object.fromEntries(rows.map(row => [row.instanceID, row])), nextInstanceSequence: 9 },
    { durable: true }), true, "the rows are saved before the change");
  const systems = Array.from({ length: 8 }, (_, i) => ({ systemID: i + 1, band: "highsec" }));
  const service = known.createKnownSpaceGas({ ...known.defaults(), systems: () => systems, position: () => ({ x: 0, y: 0, z: 0 }),
    template: id => ({ templateID: id, resolvedName: "Nebula", populationHints: {} }), settle: () => ({ success: true }), gridHeld: () => false });
  return { state, runtime, service };
}
function heldFlush(work) {
  const store = require("../src/gameStore"), original = store.flushTableSync;
  let asked = 0;
  store.flushTableSync = (table, ...rest) => {
    if (table !== "dungeonRuntimeState") return original(table, ...rest);
    asked += 1; return { success: false, errorMsg: "TABLE_FLUSH_HELD" };
  };
  try { work(); } finally { store.flushTableSync = original; }
  assert.equal(asked, 0, "no synchronous flush on the gas transition path");
  return store;
}

test("R1-a, R1-a1: a held dungeon flush neither throws nor blocks an ending site; the async flush saves it", async () => {
  const { runtime, service } = seeded([gas(1, 1, "active")]);
  let changes = 0;
  const store = heldFlush(() => { changes = service.pass(now); });
  assert.equal(changes, 1, "the transition is returned, not thrown");
  assert.equal(runtime.getInstance(1).lifecycleState, "despawned", "the row lands in the runtime state");
  assert.equal(store.read("dungeonRuntimeState", "/instancesByID/1/lifecycleState").data, "despawned");
  assert.equal(runtime.getPersistedInstance(1).lifecycleState, "active", "nothing was saved on the game thread");
  store.flushTableAsync("dungeonRuntimeState");
  await store.waitForTableFlush("dungeonRuntimeState");
  assert.equal(runtime.getPersistedInstance(1).lifecycleState, "despawned", "the async flush picks up the dirty gas change");
});

test("R1-b: a change lost before its flush is made again on the old row, with one site set", () => {
  const { state, runtime, service } = seeded([gas(1, 1, "active")]);
  assert.equal(service.pass(now), 1);
  // The process died before the async batch landed: the durable state is still the old row.
  assert.equal(state.writeState({ instancesByID: { 1: gas(1, 1, "active") }, nextInstanceSequence: 9 }), true);
  state.clearRuntimeCache();
  assert.equal(service.pass(now), 1, "the old row expires again on the next pass");
  const rows = runtime.listInstancesByFamily("gas");
  assert.deepEqual(rows.map(row => row.instanceID), [1], "same site set: one row, the same instance ID");
  assert.equal(service.pass(now), 0, "a settled row is not changed again");
});
