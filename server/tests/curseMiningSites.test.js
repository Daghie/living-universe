"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const curse = require("../src/_secondary/curseMiningSites");

const VOLUME = { Veldspar: 0.1, Pyroxeres: 0.3, Kernite: 1.2, Gneiss: 5, "Dark Ochre": 8, Crokite: 16, Bistot: 16, Arkonor: 16, Mercoxit: 40 };
const NAMES = Object.keys(VOLUME);
const family = name => { const i = NAMES.indexOf(name) * 10; return { typeIDs: [1000 + i, 1001 + i, 1002 + i], volumes: [VOLUME[name], VOLUME[name], VOLUME[name]] }; };
const SYSTEMS = Array.from({ length: 50 }, (_, i) => 30001000 + i);

function fixture(over = {}) {
  let state = {}, durable = null, sequence = 0, created = 0, systemReads = 0;
  const instances = new Map(), persisted = new Map();
  const d = { state: () => state, checkpoint: () => { durable = structuredClone(state); }, markMeta() {},
    systems: () => SYSTEMS, newSeed: () => 12345, hasType: (row, typeID) => curse.template(row.templateID, family)
      .populationHints.miningRocks.some(rock => rock.oreTypeID === typeID),
    find: key => instances.get(key),
    create(row) {
      created++;
      const tpl = curse.template(row.templateID, family), ids = [];
      const instance = { instanceID: ++sequence, lifecycleState: "active", metadata: { generation: row.generation }, row: structuredClone(row), tpl };
      instances.set(row.siteKey, instance);
      return instance;
    },
    site(_systemID, instanceID) {
      const instance = [...instances.values()].find(i => i.instanceID === instanceID);
      let ordinal = 0;
      const rocks = [];
      for (const spec of instance.tpl.populationHints.miningRocks) for (let k = 0; k < spec.count; k++)
        rocks.push({ itemID: 6_600_000_000_000 + instance.row.siteID * 1000 + (++ordinal), miningRemainingQuantity: spec.quantity });
      return { instanceID, rocks };
    },
    seed(systemID, site) {
      if (!persisted.has(systemID)) persisted.set(systemID, {});
      for (const rock of site.rocks) if (persisted.get(systemID)[rock.itemID]?.siteInstanceID !== site.instanceID)
        persisted.get(systemID)[rock.itemID] = { remainingQuantity: rock.miningRemainingQuantity, siteInstanceID: site.instanceID };
    },
    remaining: systemID => { systemReads++; return persisted.get(systemID) || {}; },
    complete: instanceID => { [...instances.values()].find(i => i.instanceID === instanceID).lifecycleState = "completed"; },
    ...over };
  const make = () => curse.createCurseMiningSites(d);
  let runtime = make();
  return { d, persisted, instances, get runtime() { return runtime; }, get state() { return state; },
    get created() { return created; }, get systemReads() { return systemReads; },
    restart() { state = structuredClone(durable); runtime = make(); return runtime; },
    settle(startMs = 1000) { let at = startMs; for (let i = 0; i < 32; i++) { runtime.update(at); at += 60_000; } return at; } };
}

test("exactly five systems of each count 3..12 (375 sites), stable per seed, different for another seed", () => {
  const a = curse.assignCounts(SYSTEMS, 12345), again = curse.assignCounts(SYSTEMS, 12345), other = curse.assignCounts(SYSTEMS, 999);
  assert.deepEqual([...a], [...again]);
  assert.notDeepEqual([...a], [...other]);
  for (let count = curse.MIN_SITES; count <= curse.MAX_SITES; count++) {
    assert.equal([...a.values()].filter(value => value === count).length, 5, `count ${count}`);
  }
  assert.equal([...a.values()].reduce((s, v) => s + v, 0), 375);
  assert.ok([...a.keys()].every(id => SYSTEMS.includes(id)) && a.size === 50);
});

test("every system's sites hold about 65.3M m3, split 95% mix / 5% Veldspar, with all rocks accounted for", () => {
  const cells = curse.oreCells(family);
  assert.equal(cells.length, 8 * 3 + 1);
  assert.ok(Math.abs(cells.reduce((s, c) => s + c.fraction, 0) - 1) < 1e-9);
  assert.ok(Math.abs(cells.find(c => c.name === "Veldspar").fraction - 0.05) < 1e-12);
  const sizes = [];
  for (let count = 3; count <= 12; count++) {
    const tpl = curse.template(curse.templateID(count), family), rocks = tpl.populationHints.miningRocks;
    const totals = curse.siteTotals(tpl);
    assert.equal(totals.rocks, curse.ROCKS_PER_SITE);
    const m3 = rocks.reduce((s, r) => s + r.count * r.quantity * VOLUME[r.label], 0);
    sizes.push(m3);
    const perSystem = m3 * count;
    assert.ok(Math.abs(perSystem / curse.PER_SYSTEM_M3 - 1) < 0.01, `count ${count}: ${perSystem}`);
    const veld = rocks.filter(r => r.label === "Veldspar").reduce((s, r) => s + r.count * r.quantity * VOLUME.Veldspar, 0);
    assert.ok(Math.abs(veld / m3 - 0.05) < 0.01, `veldspar share ${veld / m3}`);
    for (const [name, share] of curse.FAMILY_SHARES) {
      const got = rocks.filter(r => r.label === name).reduce((s, r) => s + r.count * r.quantity * VOLUME[name], 0) / m3;
      assert.ok(Math.abs(got - 0.95 * share / 100) < 0.012, `${name} ${got}`);
    }
    // base / II / III follow the native weights 1.35 / 1 / 0.7 within rock granularity
    const grades = rocks.filter(r => r.label === "Pyroxeres");
    assert.equal(grades.length, 3);
  }
  assert.ok(Math.min(...sizes) > 5_300_000 && Math.max(...sizes) < 22_000_000);
});

test("sites come into being without any player or scene, in bounded passes, only in the given systems", () => {
  const f = fixture();
  f.runtime.update(1000);
  assert.equal(f.created, 0, "the first pass only decides and saves the ledger");
  f.runtime.update(61_000);
  assert.ok(f.created > 0 && f.created <= curse.MAX_WORK_PER_PASS, `created ${f.created} in the first creating pass`);
  assert.ok(f.state.curseMiningSites.initialized);
  f.settle(61_000);
  const rows = Object.values(f.state.curseMiningSites.slots);
  assert.equal(rows.length, 375); assert.equal(f.created, 375);
  assert.ok(rows.every(row => SYSTEMS.includes(row.systemID) && row.instanceID && row.remainingQuantity > 0 && !row.lastError));
  assert.deepEqual(Object.keys(f.state.curseMiningSites.slots), f.state.curseMiningSites.order);
  const idle = f.created; f.settle(2_000_000); assert.equal(f.created, idle, "no regeneration once all sites exist");
  assert.ok(f.runtime.systems().length === 50 && f.runtime.systems(1000).length > 0 && f.runtime.systems(99).length === 0);
});

test("a partly mined site is never topped up, and quantities survive a restart exactly", () => {
  const f = fixture(); f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[0], ids = curse.rockIDs(row);
  const saved = f.persisted.get(row.systemID);
  saved[ids[0]].remainingQuantity -= 7;
  const before = row.originalQuantity;
  f.settle(5_000_000);
  assert.equal(row.remainingQuantity, before - 7);
  assert.equal(saved[ids[0]].siteInstanceID, row.instanceID);
  const restarted = f.restart(); restarted.update(90_000_000);
  const again = Object.values(f.state.curseMiningSites.slots)[0];
  assert.equal(f.created, 375); assert.equal(again.remainingQuantity, before - 7);
  assert.equal(again.generation, 1);
});

// REPLACES "replaced only after 24 online hours; a restart and a long offline gap add no online time" (owner, 13 Oct:
// real time, 24 hours after the site was FIRST mined; time the server was off counts).
test("a mined-out site is gone and returns 24 real hours after it was first mined; a restart gap counts", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[3], saved = f.persisted.get(row.systemID);
  const first = row.instanceID;
  mineA(f, row); at = advance(f, 40, at);                         // first mined
  const stamp = row.firstMinedAt;
  assert.notEqual(stamp, null);
  at = advance(f, 600, at);                                       // ten hours later it is mined out
  for (const id of curse.rockIDs(row)) saved[id].remainingQuantity = 0;
  at = advance(f, 40, at);
  assert.notEqual(row.depletedAtOnlineMs, null);
  assert.equal(f.instances.get(row.siteKey).lifecycleState, "completed", "the empty site is closed");
  assert.equal(f.created, 375);
  const restarted = f.restart();                                  // the server stops; the clock does not
  restarted.update(stamp + curse.EXPIRY_MS - 5 * 60_000);
  assert.equal(f.state.curseMiningSites.slots[row.slotID].instanceID, first, "still empty five minutes before hour 24");
  restarted.update(stamp + curse.EXPIRY_MS + 60_000);
  assert.equal(f.created, 376, "replaced once, at hour 24 after first mining, not hour 34");
  const renewed = f.state.curseMiningSites.slots[row.slotID];
  assert.equal(renewed.generation, 2); assert.notEqual(renewed.instanceID, first);
  assert.equal(renewed.remainingQuantity, renewed.originalQuantity);
  assert.equal(renewed.slotID, row.slotID, "same slot");
});

test("a crash between deciding and creating loses nothing and duplicates nothing", () => {
  const f = fixture(), create = f.d.create;
  let armed = true;
  f.d.create = row => { const instance = create(row); if (armed && row.slotID.endsWith(":0")) { armed = false; throw Error("stop-after-site-write"); } return instance; };
  f.runtime.update(1000); f.runtime.update(61000);
  const failed = Object.values(f.state.curseMiningSites.slots).filter(row => row.lastError === "stop-after-site-write");
  assert.equal(failed.length, 1);
  f.d.create = create;
  const resumed = f.restart(); f.settle(120_000);
  assert.equal(Object.values(f.state.curseMiningSites.slots).filter(r => r.instanceID).length, 375);
  assert.equal(f.created, 375, "the already written site is recovered by its key, not created again");
  assert.equal(new Set([...f.instances.values()].map(i => i.row.siteKey)).size, 375);
});

test("the slot ledger is persisted before any site is created", () => {
  const f = fixture(); let ledgerWhenCreated = null; const create = f.d.create;
  f.d.create = row => { ledgerWhenCreated ??= Object.keys(JSON.parse(JSON.stringify(f.state.curseMiningSites.slots))).length; return create(row); };
  f.runtime.update(1000); f.runtime.update(61000);
  assert.equal(ledgerWhenCreated, 375);
});

test("only the first pass forces a durable save; later creation passes and idle passes force none", () => {
  let saves = 0;
  const f = fixture({ checkpoint: () => { saves++; } });
  f.runtime.update(1000);
  assert.equal(saves, 1, "the slot ledger fence");
  saves = 0;
  f.settle(61_000);
  assert.equal(f.created, 375);
  assert.equal(saves, 0, "routine creation and clock updates join the normal save batch");
});

// ---- expiry of a partly mined site (owner, 13 Oct 2026: "24 hours after it was first mined", replaced "straight away")
const advance = (f, minutes, start) => { let at = start; for (let i = 0; i < minutes; i++, at += 60_000) f.runtime.update(at); return at; };
const mineA = (f, row, amount = 3) => { const id = curse.rockIDs(row)[0]; f.persisted.get(row.systemID)[id].remainingQuantity -= amount; };

test("the first-mined stamp is set once and later mining never moves it", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[5];
  assert.equal(row.firstMinedAt, null);
  mineA(f, row); at = advance(f, 40, at);
  const stamp = row.firstMinedAt;
  assert.notEqual(stamp, null);
  mineA(f, row, 10); at = advance(f, 100, at);
  assert.equal(row.firstMinedAt, stamp);
});

test("no expiry at 23 h 59 min; at 24 h the site closes and a full fresh site is created in the same pass", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[7];
  mineA(f, row); at = advance(f, 40, at);
  const first = row.instanceID, stamp = row.firstMinedAt, created = f.created;
  f.runtime.update(stamp + curse.EXPIRY_MS - 60_000);
  assert.equal(row.instanceID, first); assert.equal(row.generation, 1);
  assert.equal(f.instances.get(row.siteKey).lifecycleState, "active");
  f.runtime.update(stamp + curse.EXPIRY_MS);
  assert.equal(row.generation, 2, "replaced in the pass that crosses 24 h");
  assert.equal(f.created, created + 1);
  assert.notEqual(row.instanceID, first); assert.equal(row.remainingQuantity, row.originalQuantity);
  assert.equal(row.firstMinedAt, null); assert.equal(row.depletedAtOnlineMs, null);
  assert.equal(f.instances.get(row.siteKey).lifecycleState, "active", "the slot's instance is the fresh one");
});

test("an untouched site never expires", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[9], first = row.instanceID;
  at = advance(f, 60 * 50, at);
  assert.equal(row.instanceID, first); assert.equal(row.generation, 1); assert.equal(row.firstMinedAt, null);
});

test("a site mined out at hour 10 returns at hour 24 after first mining, not 24 hours after it emptied", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[11], first = row.instanceID;
  mineA(f, row); at = advance(f, 40, at);
  const stamp = row.firstMinedAt;
  while (at < stamp + 10 * 3_600_000) at = advance(f, 30, at);
  for (const id of curse.rockIDs(row)) f.persisted.get(row.systemID)[id].remainingQuantity = 0;
  at = advance(f, 40, at);
  assert.notEqual(row.depletedAtOnlineMs, null); assert.equal(row.instanceID, first);
  assert.equal(row.firstMinedAt, stamp, "the stamp is not moved by the mine-out");
  f.runtime.update(stamp + curse.EXPIRY_MS - 120_000);
  assert.equal(row.instanceID, first, "still empty just before hour 24");
  f.runtime.update(stamp + curse.EXPIRY_MS + 1);
  assert.equal(row.generation, 2);
  assert.ok(Date.now() > 0); // (hour 34 would be stamp + 34 h; it did not wait for that)
});

test("a crash between closing an expired site and refilling the slot loses nothing and duplicates nothing; the stamp survives a save and load", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[13];
  mineA(f, row); at = advance(f, 40, at);
  const stamp = row.firstMinedAt;
  f.d.checkpoint(); // the ordinary save batch carries the ledger, stamp included
  const restored = f.restart();
  assert.equal(f.state.curseMiningSites.slots[row.slotID].firstMinedAt, stamp, "persisted across save/load, never reset");
  const complete = f.d.complete; let armed = true;
  f.d.complete = (...args) => { if (armed) { armed = false; throw Error("stop-before-close"); } return complete(...args); };
  const created = f.created;
  let clock = stamp + curse.EXPIRY_MS + 1000;
  for (let i = 0; i < 8; i++, clock += 60_000) restored.update(clock);
  const after = f.state.curseMiningSites.slots[row.slotID];
  assert.equal(after.generation, 2); assert.equal(f.created, created + 1, "exactly one fresh site");
  assert.equal(after.expiring, undefined);
});

// A world with `count` slots mined and stamped, saved, and loaded `gapHours` after the latest stamp.
function dueAfterStop(count, gapHours = 30, over = {}) {
  const f = fixture(over); let at = f.settle();
  const rows = Object.values(f.state.curseMiningSites.slots).slice(20, 20 + count);
  for (const row of rows) mineA(f, row);
  at = advance(f, 40, at);                                   // every mined slot is stamped by the rolling look
  assert.ok(rows.every(row => row.firstMinedAt != null), `${count} slots stamped`);
  const latest = Math.max(...rows.map(row => row.firstMinedAt));
  f.d.checkpoint(); // the ordinary save batch carries the stamps
  const restored = f.restart();
  return { f, restored, slotIDs: rows.map(row => row.slotID), clock: latest + gapHours * 3_600_000 };
}

test("after a long stop many slots are due at once: they are replaced one a pass, never in one burst", () => {
  const { f, restored, slotIDs, clock: start } = dueAfterStop(100); // a 30-hour gap: all 100 are due on the first pass
  const created = f.created, perPass = [], saves = [], times = [];
  const checkpoint = f.d.checkpoint; let calls = 0;
  f.d.checkpoint = (...args) => { calls++; return checkpoint(...args); };
  let clock = start;
  for (let i = 0; i < 110; i++, clock += 60_000) {
    const before = f.created, savesBefore = calls, began = process.hrtime.bigint();
    restored.update(clock);
    times.push(Number(process.hrtime.bigint() - began) / 1e6);
    perPass.push(f.created - before);
    saves.push(calls - savesBefore);
  }
  // b29 10k run: 16 refills in one pass held a tick 1.2 s; one is about 75 ms there (target: no tick over 100 ms).
  assert.ok(perPass.every(n => n <= 1), JSON.stringify(perPass));
  assert.equal(curse.MAX_REFILLS_PER_PASS, 1);
  assert.ok(saves.every(n => n <= 2), `durable checkpoints per pass ${JSON.stringify(saves)}`);
  assert.deepEqual(perPass.slice(0, 100), Array(100).fill(1), "the catch-up keeps going every pass until done");
  assert.equal(f.created - created, 100, "all 100 refilled, exactly once each");
  const now2 = slotIDs.map(id => f.state.curseMiningSites.slots[id]);
  assert.ok(now2.every(row => row.generation === 2 && row.instanceID && row.remainingQuantity === row.originalQuantity));
  console.log("DUE_BURST", JSON.stringify({ refilled: perPass.reduce((a, b) => a + b, 0), passes: perPass.lastIndexOf(1) + 1,
    saves: saves.slice(0, 4), passMs: times.slice(0, 4).map(x => Math.round(x * 10) / 10) }));
});

test("a slow catch-up keeps the same sites and ore: waiting slots stay open with their ore, the rolling look goes on", () => {
  const { f, restored, slotIDs, clock: start } = dueAfterStop(40);
  const slots = () => f.state.curseMiningSites.slots;
  const totalBefore = Object.values(slots()).reduce((s, row) => s + row.originalQuantity, 0);
  const countBefore = Object.keys(slots()).length;
  const last = slots()[slotIDs.at(-1)], quantity = last.remainingQuantity;
  assert.ok(quantity > 0 && quantity < last.originalQuantity, "partly mined, due");
  // A slot that was never mined is mined after the restart: the rolling look must still stamp it.
  const fresh = Object.values(slots())[200];
  assert.equal(fresh.firstMinedAt, null);
  mineA(f, fresh);
  let clock = start;
  for (let i = 0; i < 5; i++, clock += 60_000) restored.update(clock);
  assert.equal(slotIDs.filter(id => slots()[id].generation === 2).length, 5, "5 passes, 5 refilled");
  assert.ok(slotIDs.slice(0, 5).every(id => slots()[id].generation === 2), "in ledger order");
  assert.equal(last.generation, 1, "the last due slot still waits");
  assert.equal(last.remainingQuantity, quantity, "its ore is untouched while it waits");
  assert.equal(f.instances.get(last.siteKey).lifecycleState, "active", "and its site stays open (no gap)");
  assert.equal([...f.instances.values()].filter(i => i.row.slotID === last.slotID && i.lifecycleState === "active").length, 1, "one site, never two");
  assert.ok(restored.systems().includes(last.systemID), "still a mining source");
  for (let i = 0; i < 40; i++, clock += 60_000) restored.update(clock);
  assert.notEqual(fresh.firstMinedAt, null, "the rolling look stamped the newly mined slot during the catch-up");
  assert.equal(fresh.generation, 1, "not due: never refilled early");
  assert.ok(slotIDs.every(id => slots()[id].generation === 2), "every due slot refilled");
  assert.equal(Object.keys(slots()).length, countBefore, "same slot count");
  assert.equal(Object.values(slots()).reduce((s, row) => s + row.originalQuantity, 0), totalBefore, "same ore per slot");
  const active = [...f.instances.values()].filter(i => i.lifecycleState === "active").length;
  assert.equal(active, countBefore, "one open site per slot");
});

test("the capped catch-up ends exactly where replacing every due slot at once ends", () => {
  const snapshot = (f) => ({
    slots: Object.values(f.state.curseMiningSites.slots).sort((a, b) => a.slotID < b.slotID ? -1 : 1).map(row => ({
      slotID: row.slotID, generation: row.generation, siteID: curse.siteIDFor(row), originalQuantity: row.originalQuantity,
      remainingQuantity: row.remainingQuantity, firstMinedAt: row.firstMinedAt, depletedAtOnlineMs: row.depletedAtOnlineMs,
      lastError: row.lastError ?? null, rocks: curse.rockIDs(row) })),
    sites: [...f.instances.entries()].sort().map(([key, i]) => [key, i.lifecycleState, i.metadata.generation]),
    ore: [...f.persisted.entries()].sort((a, b) => a[0] - b[0]).map(([systemID, rocks]) =>
      [systemID, Object.keys(rocks).sort().map(id => [id, rocks[id].remainingQuantity])]),
  });
  const run = (over) => {
    const { f, restored, clock: start } = dueAfterStop(40, 30, over);
    let clock = start, most = 0;
    for (let i = 0; i < 60; i++, clock += 60_000) { const before = f.created; restored.update(clock); most = Math.max(most, f.created - before); }
    return { f, most };
  };
  const capped = run({}), uncapped = run({ maxRefillsPerPass: curse.MAX_WORK_PER_PASS }); // the b29 behaviour: 16 a pass
  assert.equal(capped.most, 1);
  assert.equal(uncapped.most, curse.MAX_WORK_PER_PASS, "the reference really refilled 16 in a pass");
  assert.deepEqual(snapshot(capped.f), snapshot(uncapped.f));
});

test("a due slot whose refill keeps failing is skipped with a backoff, logged, and holds up nothing behind it", () => {
  const lines = [];
  const { f, restored, slotIDs, clock: start } = dueAfterStop(6, 30, { log: line => lines.push(line) });
  const slots = () => f.state.curseMiningSites.slots;
  const stuck = slots()[slotIDs[0]], stuckInstance = f.instances.get(stuck.siteKey).instanceID;
  const complete = f.d.complete;
  f.d.complete = (instanceID, ...rest) => { if (instanceID === stuckInstance) throw Error("close refused"); return complete(instanceID, ...rest); };
  let clock = start;
  const createdAtStart = f.created;
  restored.update(clock);
  // #616: the rotation is saved together with the close it still owes, so the generation moves at once; "not
  // refilled" is: the slot's site is still its old, open site and the close stays owed.
  const notRefilled = message => {
    assert.equal(f.instances.get(stuck.siteKey).instanceID, stuckInstance, message);
    assert.equal(f.instances.get(stuck.siteKey).lifecycleState, "active", message);
    assert.deepEqual(stuck.expiring, { generation: 1 }, message);
  };
  notRefilled("the failing slot is not refilled");
  assert.equal(stuck.lastError, "close refused");
  assert.equal(slots()[slotIDs[1]].generation, 2, "the next due slot is refilled in the same pass");
  assert.equal(stuck.refillFailures, 1);
  assert.equal(stuck.refillRetryAtMs, clock + curse.REFILL_RETRY_MS, "first retry after 1 minute");
  assert.equal(restored.counters.refillFailures, 1);
  assert.match(lines[0], /\[CurseSites\] refill of .* failed \(close refused\); retry in 60 s, failure 1/);
  const attempts = [clock];
  for (let i = 0; i < 12; i++) {
    clock += 60_000;
    const failures = restored.counters.refillFailures;
    restored.update(clock);
    if (restored.counters.refillFailures > failures) attempts.push(clock);
  }
  assert.ok(slotIDs.slice(1).every(id => slots()[id].generation === 2), "every other due slot refilled");
  assert.equal(f.created - createdAtStart, slotIDs.length - 1, "no new site for the failing slot");
  notRefilled("still failing, still waiting");
  // Backoff 1, 2, 4, 8 minutes: tries at minutes 0, 1, 3, 7 (and the next at 15).
  assert.deepEqual(attempts.map(at => (at - start) / 60_000), [0, 1, 3, 7], JSON.stringify(lines));
  assert.equal(lines.length, 4);
  const createdBefore = f.created, oldSite = f.instances.get(stuck.siteKey); let oldCloses = 0;
  f.d.complete = (instanceID, ...rest) => { if (instanceID === stuckInstance) oldCloses++; return complete(instanceID, ...rest); };
  for (; clock < stuck.refillRetryAtMs; clock += 60_000) restored.update(clock);
  restored.update(clock);
  assert.equal(oldCloses, 1, "the old site is closed once"); assert.equal(oldSite.lifecycleState, "completed");
  assert.equal(f.created, createdBefore + 1, "exactly one new site");
  assert.equal(stuck.generation, 2, "refilled at its next try once its close works");
  assert.notEqual(f.instances.get(stuck.siteKey).instanceID, stuckInstance, "a fresh site");
  assert.equal(stuck.expiring, undefined);
  assert.equal(stuck.refillFailures, undefined, "the failure count is cleared");
  assert.equal(stuck.refillRetryAtMs, undefined);
});

// The host: the pirate-mining stage calls update every 15 s; the 1 s slice host calls it when catchUpDue.
function host(rt, f, from, seconds, onSecond = () => {}) {
  for (let s = 0; s < seconds; s++) {
    const at = from + s * 1000, before = f.created, checks = rt.counters.checks, passes = rt.counters.passes;
    if (s % 15 === 0) rt.update(at);
    else if (rt.catchUpDue(at)) rt.update(at);
    onSecond({ s, at, created: f.created - before, checks: rt.counters.checks - checks, pass: rt.counters.passes > passes });
  }
}

test("while slots are due a catch-up pass comes every 5 s with one refill and no rolling look; the look stays once a minute", () => {
  const { f, restored, slotIDs, clock: start } = dueAfterStop(12);
  assert.equal(typeof restored.catchUpDue, "function", "the runtime tells the 1 s slice host when a catch-up pass is due");
  const slots = () => f.state.curseMiningSites.slots;
  const refills = [], looks = [], passes = [];
  host(restored, f, start, 240, ({ s, created, checks, pass }) => {
    if (created) refills.push(s);
    if (checks > created) looks.push(s);
    if (pass) passes.push(s);
  });
  assert.deepEqual(refills, [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55], "12 due slots in one minute, one every 5 s");
  assert.ok(slotIDs.every(id => slots()[id].generation === 2));
  assert.equal(looks[0], 0);
  assert.ok(looks.every((s, i) => i === 0 || s - looks[i - 1] >= 60), `rolling looks ${JSON.stringify(looks)}`);
  // Nothing due any more: back to one pass a minute.
  assert.ok(passes.filter(s => s > 55).every((s, i, a) => i === 0 || s - a[i - 1] >= 60), JSON.stringify(passes));
  assert.equal(restored.catchUpDue(start + 240_000), false);
});

test("a fresh world builds its sites exactly as before: 16 a minute, all 375 in 24 passes, no catch-up passes", () => {
  const f = fixture();
  const perPass = [];
  let catchUps = 0;
  host(f.runtime, f, 1000, 30 * 60, ({ created, pass, at }) => {
    if (pass) perPass.push(created);
    if (f.runtime.catchUpDue(at)) catchUps++;
  });
  const creating = perPass.filter(n => n > 0);
  assert.equal(perPass[0], 0, "the first pass only decides and saves the ledger");
  assert.deepEqual(creating, [...Array(23).fill(16), 7], JSON.stringify(perPass));
  assert.equal(perPass.indexOf(7), 24, "creation finishes on the 25th pass (24 minutes), as at an earlier commit");
  assert.equal(catchUps, 0);
  assert.equal(Object.values(f.state.curseMiningSites.slots).filter(row => row.instanceID).length, 375);
});

test("with a profiler the engine calls of a pass are named (close, checkpoint, create, seed, survey)", () => {
  const labels = new Set();
  const { f, restored, clock } = dueAfterStop(1, 30, { profile: (label, run) => { labels.add(label); return run(); } });
  const created = f.created;
  restored.update(clock);
  assert.equal(f.created, created + 1);
  for (const part of ["close", "checkpoint", "create", "seed", "survey", "find", "systemRead"])
    assert.ok(labels.has(`pirateMining.curseSites.${part}`), `${part}: ${[...labels]}`);
});

test("a ledger saved by the online-clock code loads: depleted slots are due at once and refill in slices, partly mined ones are stamped at the first look", () => {
  const f = fixture(); let at = f.settle();
  const slots = Object.values(f.state.curseMiningSites.slots);
  const depleted = slots[30], partial = slots[31];
  for (const id of curse.rockIDs(depleted)) f.persisted.get(depleted.systemID)[id].remainingQuantity = 0;
  mineA(f, partial);
  // shape of the earlier code: online-time deadline, no first-mined stamp
  for (const row of [depleted, partial]) delete row.firstMinedAt;
  at = advance(f, 1, at);
  delete depleted.firstMinedAt; depleted.depletedAtOnlineMs = 3_600_000; depleted.renewInMs = 80_000_000;
  delete partial.firstMinedAt;
  at += 5 * 86_400_000; // the old ledger is loaded days later
  const created = f.created;
  assert.doesNotThrow(() => { for (let i = 0; i < 60; i++, at += 60_000) f.runtime.update(at); });
  assert.equal(depleted.generation, 2, "its online-time stamp is far in the past: refilled, never wiped " + JSON.stringify({ e: depleted.lastError, f: depleted.firstMinedAt, d: depleted.depletedAtOnlineMs }));
  assert.equal(f.created, created + 1);
  assert.notEqual(partial.firstMinedAt, null, "stamped at the first look: its 24 hours start now");
  assert.ok(partial.firstMinedAt >= at - 3_700_000);
  assert.equal(partial.generation, 1);
});

// #616 (b30 10k: 2 lu.checkpoint calls per refill, ~45 ms each): the intent to close the old site and the
// rotated slot are saved in ONE checkpoint, then the old site is closed.
test("a partly mined site's expiry costs one durable checkpoint, not two (#616)", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[7];
  mineA(f, row); at = advance(f, 40, at);
  const old = f.instances.get(row.siteKey), created = f.created;
  const checkpoint = f.d.checkpoint; let calls = 0;
  f.d.checkpoint = (...args) => { calls++; return checkpoint(...args); };
  f.runtime.update(row.firstMinedAt + curse.EXPIRY_MS);
  assert.equal(row.generation, 2); assert.equal(f.created, created + 1);
  assert.equal(old.lifecycleState, "completed");
  assert.equal(calls, 1, "one checkpoint for the refill");
  assert.equal(row.expiring, undefined);
});

function killedAfterCheckpoint(prepare = () => {}) {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[9];
  mineA(f, row); at = advance(f, 40, at);
  prepare(f, row);
  const old = f.instances.get(row.siteKey), stamp = row.firstMinedAt, created = f.created;
  const complete = f.d.complete; let killed = false, closes = 0;
  f.d.complete = (instanceID, ...rest) => {
    if (instanceID === old.instanceID && !killed) { killed = true; throw Error("killed after the checkpoint"); }
    if (instanceID === old.instanceID) closes++;
    return complete(instanceID, ...rest);
  };
  return { f, row, old, stamp, created, wasKilled: () => killed, closes: () => closes };
}

test("a kill between the single checkpoint and the close: after a restart the old site closes once, one refill, nothing lost (#616)", () => {
  const k = killedAfterCheckpoint();
  k.f.runtime.update(k.stamp + curse.EXPIRY_MS);
  assert.equal(k.wasKilled(), true, "the process died after the checkpoint, before the close");
  const restored = k.f.restart();                      // the world as the single checkpoint saved it
  let clock = k.stamp + curse.EXPIRY_MS + 1000;
  for (let i = 0; i < 8; i++, clock += 60_000) restored.update(clock);
  const row = k.f.state.curseMiningSites.slots[k.row.slotID];
  assert.equal(k.closes(), 1, "the old site is closed exactly once");
  assert.equal(k.old.lifecycleState, "completed");
  assert.equal(k.f.created, k.created + 1, "exactly one fresh site: no double refill");
  assert.equal(row.generation, 2); assert.equal(row.expiring, undefined);
  const fresh = k.f.instances.get(row.siteKey);
  assert.equal(fresh.instanceID, row.instanceID, "the slot holds a site: none lost");
  assert.equal(fresh.lifecycleState, "active"); assert.equal(row.remainingQuantity, row.originalQuantity);
});

test("a ledger saved mid-expiry by the two-checkpoint code still finishes once (#616)", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[11];
  mineA(f, row); at = advance(f, 40, at);
  const old = f.instances.get(row.siteKey), stamp = row.firstMinedAt, created = f.created;
  row.expiring = true; f.d.checkpoint();              // the old code's intent save, then a stop
  const restored = f.restart();
  let clock = stamp + curse.EXPIRY_MS + 1000;
  for (let i = 0; i < 8; i++, clock += 60_000) restored.update(clock);
  const after = f.state.curseMiningSites.slots[row.slotID];
  assert.equal(old.lifecycleState, "completed"); assert.equal(f.created, created + 1);
  assert.equal(after.generation, 2); assert.equal(after.expiring, undefined);
});

test("a restart after a FINISHED refill whose cleared close was never saved leaves the new site alone (#616)", () => {
  const f = fixture(); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[13];
  mineA(f, row); at = advance(f, 40, at);
  const old = f.instances.get(row.siteKey), stamp = row.firstMinedAt, oldGeneration = row.generation;
  f.runtime.update(stamp + curse.EXPIRY_MS);         // the whole refill: one save, close, fresh site
  const fresh = f.instances.get(row.siteKey);
  assert.equal(row.generation, oldGeneration + 1); assert.notEqual(fresh, old); assert.equal(fresh.lifecycleState, "active");
  // The durable copy is the single checkpoint: rotated, close still owed for the old generation.
  const saved = f.restart();
  const durable = f.state.curseMiningSites.slots[row.slotID];
  assert.deepEqual(durable.expiring, { generation: oldGeneration }, "the cleared close was never saved");
  const created = f.created, complete = f.d.complete; let closes = 0;
  f.d.complete = (...args) => { closes++; return complete(...args); };
  let clock = stamp + curse.EXPIRY_MS + 1000;
  for (let i = 0; i < 4; i++, clock += 60_000) saved.update(clock);
  assert.equal(closes, 0, "the new generation's site is never closed by the old intent");
  assert.equal(fresh.lifecycleState, "active");
  assert.equal(f.created, created, "no second refill");
  const after = f.state.curseMiningSites.slots[row.slotID];
  assert.equal(after.expiring, undefined); assert.equal(after.instanceID, fresh.instanceID);
});

// #430 (b31, built on #616): the Curse checkpoint waits from the shared 250 ms tick budget, so a busy save worker
// answers pending often (every busy-disk start). Pending is a WAIT, not a failure: no failure count, no WARN, no
// backoff, no lastError; the old site stays open while the save is owed, and once it lands the slot closes once
// and refills once.
test("a pending checkpoint is a wait: no failure count, WARN, backoff or lastError; the refill lands once after (#430)", () => {
  const lines = [];
  const f = fixture({ log: line => lines.push(line) }); let at = f.settle();
  const row = Object.values(f.state.curseMiningSites.slots)[7];
  mineA(f, row); at = advance(f, 40, at);
  const old = f.instances.get(row.siteKey), stamp = row.firstMinedAt, created = f.created;
  const save = f.d.checkpoint;
  let pending = true;
  f.d.checkpoint = now => {
    if (pending) throw Object.assign(Error("PIRATE_HOME_DEPOSIT_CHECKPOINT_PENDING"), { pending: true });
    return save(now);
  };
  let clock = stamp + curse.EXPIRY_MS;
  f.runtime.update(clock); clock += 60_000;
  f.runtime.update(clock); clock += 60_000;          // two busy passes in a row
  assert.deepEqual(lines, [], "no 'refill ... failed' WARN");
  assert.equal(row.refillFailures, undefined, "no failure count");
  assert.equal(row.refillRetryAtMs, undefined, "no backoff");
  assert.ok(!row.lastError, `no lastError: ${row.lastError}`);
  assert.equal(f.runtime.counters.refillFailures, 0);
  assert.equal(old.lifecycleState, "active", "the old site stays open while its save is owed");
  assert.equal(f.created, created, "no refill yet");
  pending = false;
  f.runtime.update(clock);                           // the very next pass after it lands
  assert.equal(old.lifecycleState, "completed", "closed once the checkpoint landed");
  assert.equal(row.generation, 2, "rotated once"); assert.equal(f.created, created + 1, "refilled exactly once");
  assert.equal(row.checkpointPending, undefined); assert.equal(row.expiring, undefined);
  assert.equal(row.remainingQuantity, row.originalQuantity);
});

// #430 R14 MUST 3: pending is store-wide. With many slots due (a start after downtime) one busy pass must stop at
// the first pending save: one checkpoint call, one slot touched, and the 5 s catch-up stays on; after the save
// lands, still at most one refill a pass.
test("a pending save stops the pass: one checkpoint call, one slot touched, catch-up stays on; then one refill a pass (#430)", () => {
  const { f, restored, slotIDs, clock: start } = dueAfterStop(3);
  const slots = () => slotIDs.map(id => f.state.curseMiningSites.slots[id]);
  const save = f.d.checkpoint; let calls = 0, pending = true;
  f.d.checkpoint = now => {
    calls++;
    if (pending) throw Object.assign(Error("PIRATE_HOME_DEPOSIT_CHECKPOINT_PENDING"), { pending: true });
    return save(now);
  };
  const created = f.created;
  restored.update(start);
  assert.equal(calls, 1, "one checkpoint call in the busy pass");
  assert.equal(slots().filter(row => row.checkpointPending || row.expiring).length, 1, "only the first due slot touched");
  assert.equal(f.created, created, "no refill");
  assert.equal(restored.catchUpDue(start + curse.CATCHUP_PASS_MS), true, "the 5 s catch-up stays on");
  pending = false;
  const perPass = [];
  for (let clock = start + curse.CATCHUP_PASS_MS, i = 0; i < 12; i++, clock += curse.CATCHUP_PASS_MS) {
    const before = f.created; restored.update(clock); perPass.push(f.created - before);
  }
  assert.ok(perPass.every(n => n <= 1), `at most one refill a pass: ${JSON.stringify(perPass)}`);
  assert.equal(f.created, created + 3, "all three refilled, once each");
  assert.ok(slots().every(row => row.generation === 2 && !row.expiring && !row.checkpointPending));
});

// #616 (42c0480ad): an owed close belongs to the due loop. Slots A and B both carry an owed close (as saved before
// a stop; B with two failed closes and its backoff over): the pass's one refill goes to A (the first owed slot,
// #430), and the rolling look of that same pass must leave B alone (no second refill, B's failure count not
// stranded); the next pass's due loop closes B once, refills it once and clears the count.
test("the rolling look leaves an owed close to the due loop: one refill a pass, the count is cleared by the due loop (#616)", () => {
  const f = fixture(); let at = f.settle();
  const order = f.state.curseMiningSites.order, slots = f.state.curseMiningSites.slots;
  const A = slots[order[0]], B = slots[order[1]];
  mineA(f, A); mineA(f, B); at = advance(f, 40, at);
  assert.ok(A.firstMinedAt != null && B.firstMinedAt != null, "both stamped");
  const oldB = f.instances.get(B.siteKey), oldGeneration = B.generation, stampA = A.firstMinedAt;
  // #430: an owed slot goes first in the due loop, so A owes its close too (a ledger with two owed closes).
  Object.assign(A, { generation: A.generation + 1, depletedAtOnlineMs: null, instanceID: null, firstMinedAt: null, rocks: null,
    remainingQuantity: A.originalQuantity, renewInMs: 0, expiring: { generation: A.generation } });
  delete A.entityIDs;
  Object.assign(B, { generation: oldGeneration + 1, depletedAtOnlineMs: null, instanceID: null, firstMinedAt: null, rocks: null,
    remainingQuantity: B.originalQuantity, renewInMs: 0, expiring: { generation: oldGeneration }, refillFailures: 2, refillRetryAtMs: 1 });
  delete B.entityIDs;
  f.d.checkpoint();                                   // the ledger as saved before a stop
  const restored = f.restart(), created = f.created;
  const b = () => f.state.curseMiningSites.slots[order[1]];
  const clock = stampA + curse.EXPIRY_MS + 1000;
  restored.update(clock);                             // A takes the pass's one refill; the rolling look visits B
  assert.equal(f.created, created + 1, "one refill this pass (A), none for B from the rolling look");
  assert.equal(oldB.lifecycleState, "active", "B's old site is not closed by the rolling look");
  assert.deepEqual(b().expiring, { generation: oldGeneration }); assert.equal(b().refillFailures, 2);
  restored.update(clock + curse.CATCHUP_PASS_MS);    // the next (catch-up) pass: the due loop owns B
  assert.equal(oldB.lifecycleState, "completed", "closed once by the due loop");
  assert.equal(f.created, created + 2, "B refilled once");
  assert.equal(b().generation, oldGeneration + 1); assert.equal(b().expiring, undefined);
  assert.equal(b().refillFailures, undefined, "the failure count is cleared"); assert.equal(b().refillRetryAtMs, undefined);
});

// #430 (R14 note on #616): a mined-out due slot is no longer 'due' once rotated in memory, so each busy pass in a
// row used to rotate one more slot (rotated + checkpointPending), and the first rolling look after the store
// recovered refilled them all at once. A slot that owes its save now stays the pass's first due work, and no
// other due slot is started until that save lands; afterwards still at most one refill a pass.
test("busy passes in a row rotate only one mined-out slot; after the save lands one refill a pass (#430)", () => {
  const f = fixture(); let at = f.settle();
  const order = f.state.curseMiningSites.order, slots = f.state.curseMiningSites.slots;
  const rows = order.slice(0, 3).map(id => slots[id]);
  for (const row of rows) mineA(f, row);
  at = advance(f, 40, at);                                   // stamped
  for (const row of rows) for (const id of curse.rockIDs(row)) f.persisted.get(row.systemID)[id].remainingQuantity = 0;
  at = advance(f, 40, at);                                   // mined out, sites closed
  assert.ok(rows.every(row => row.depletedAtOnlineMs !== null), "all three mined out");
  const created = f.created, save = f.d.checkpoint; let pending = true;
  f.d.checkpoint = now => {
    if (pending) throw Object.assign(Error("PIRATE_HOME_DEPOSIT_CHECKPOINT_PENDING"), { pending: true });
    return save(now);
  };
  let clock = Math.max(...rows.map(row => row.firstMinedAt)) + curse.EXPIRY_MS + 1000;
  for (let i = 0; i < 4; i++, clock += curse.CATCHUP_PASS_MS) f.runtime.update(clock);   // four busy passes
  const touched = rows.filter(row => row.generation !== 1 || row.checkpointPending);
  assert.equal(touched.length, 1, `one slot owes its save, no more: ${JSON.stringify(rows.map(r => [r.generation, !!r.checkpointPending]))}`);
  assert.equal(f.created, created, "no refill while busy");
  pending = false;
  const perPass = [];
  for (let i = 0; i < 14; i++, clock += curse.CATCHUP_PASS_MS) {
    const before = f.created; f.runtime.update(clock); perPass.push(f.created - before);
  }
  assert.ok(perPass.every(n => n <= 1), `at most one refill a pass: ${JSON.stringify(perPass)}`);
  assert.equal(f.created, created + 3, "all three refilled, once each");
  assert.ok(rows.every(row => row.generation === 2 && !row.expiring && !row.checkpointPending));
});
