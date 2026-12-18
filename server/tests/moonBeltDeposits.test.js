"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../src/_secondary/moonBeltPolicy");
const { createDeposits } = require("../src/_secondary/moonBeltDeposits");
const { createRuntime } = require("../src/_secondary/moonBeltRuntime");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const { createMiningOffGridCycleService, buildOffGridLoadout } = require("../src/services/mining/miningOffGridCycle");
const { isCrystalTargetCompatibleWithYield } = require("../src/services/mining/miningTargetCompatibility");

const clone = value => value == null ? value : structuredClone(value);
const SYSTEM = 30000001;
const BELT = { itemID: Array.from({ length: 100 }, (_, i) => 40000001 + i).find(id => policy.occupied(id, "highsec")), position: { x: 100, y: 200, z: 300 } };
function fixture(initial = {}) {
  let data = clone(initial), elapsed = 0, writes = 0, failWrite = 0, failFence = false, fences = 0;
  function read(path) { return clone(path.split("/").filter(Boolean).reduce((row, key) => row?.[key], data)) ?? null; }
  function write(path, value) {
    writes++;
    if (writes === failWrite) return { success: false };
    const keys = path.split("/").filter(Boolean); let row = data;
    for (const key of keys.slice(0, -1)) row = row[key] ||= {};
    row[keys.at(-1)] = clone(value); return { success: true };
  }
  function remove(path) {
    const keys = path.split("/").filter(Boolean); let row = data;
    for (const key of keys.slice(0, -1)) row = row?.[key];
    if (row) delete row[keys.at(-1)]; return { success: true };
  }
  const d = { read, write, remove, nowMs: () => elapsed,
    fence() { fences++; return { success: !failFence }; }, handoff() {},
    baseline: rock => ({ entityID: rock.itemID, beltID: rock.beltID, yieldTypeID: rock.typeID, yieldKind: "ore",
      unitVolume: 10, originalQuantity: rock.quantity, remainingQuantity: rock.quantity,
      resourceSource: policy.SOURCE, resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION }) };
  return { d, read, write, remove, snapshot: () => clone(data), elapsed: value => { elapsed = value; },
    failWrite: value => { failWrite = value; }, failFence: value => { failFence = value; },
    writes: () => writes, fences: () => fences };
}
const rockPath = id => `/systems/${SYSTEM}/entities/${id}`;
function deplete(f, owner, rocks) {
  for (const rock of rocks) f.write(rockPath(rock.itemID), { ...f.read(rockPath(rock.itemID)), remainingQuantity: 0 });
  assert.equal(owner.noteDepletion(SYSTEM, BELT.itemID), true);
}

test("moon geology has all 60 raw grades, approved bands, sparse belts and one combined cap", () => {
  assert.equal(policy.ORES.length, 60);
  assert.equal(new Set(policy.TYPE_IDS).size, 60);
  assert.ok(policy.ORES.every(row => row.volume === 10 && row.portionSize === 100 && !row.name.startsWith("Compressed ")));
  for (const band of ["highsec", "lowsec", "corridor", "nullsec"]) {
    let deposits = 0; const gradeCounts = [0, 0, 0], tierCounts = new Map();
    for (let i = 0; i < 10000; i++) {
      const belt = { ...BELT, itemID: 40000001 + i }, rocks = policy.definitions(belt, band);
      assert.ok(rocks.length === 0 || rocks.length === 2);
      if (!rocks.length) continue;
      deposits++;
      assert.equal(rocks.reduce((sum, row) => sum + row.quantity * row.volume, 0), policy.CAP_M3[band]);
      assert.deepEqual(rocks, policy.definitions(belt, band));
      for (const row of rocks) { assert.ok(policy.tiers(band).includes(row.tier)); gradeCounts[row.grade]++; tierCounts.set(row.tier, (tierCounts.get(row.tier) || 0) + 1); }
    }
    assert.ok(deposits > 2850 && deposits < 3150, // owner ore numbers 28 Nov: presence 0.3 (was 0.1: 850..1150)
       `${band}: ${deposits}`);
    const total = deposits * 2;
    assert.ok(Math.abs(gradeCounts[0] / total - 0.8) < 0.04);
    assert.ok(Math.abs(gradeCounts[1] / total - 0.15) < 0.035);
    assert.ok(Math.abs(gradeCounts[2] / total - 0.05) < 0.025);
    if (policy.tiers(band).length === 2) assert.ok(Math.abs(tierCounts.get(policy.tiers(band)[0]) / total - 2 / 3) < 0.05);
  }
  assert.deepEqual(policy.definitions(BELT, null), []);
  assert.throws(() => policy.entityID(BELT.itemID, 1000001, 0), /OUT_OF_RANGE/);
  assert.notEqual(policy.entityID(BELT.itemID, 1, 0), policy.entityID(BELT.itemID, 2, 0));
});

// Clock statements REPLACED (owner, 13 Oct 2026: real time, absolute clock values; downtime counts).
test("partial depletion and restart cannot refill; the whole deposit renews once at 24 real hours", () => {
  const f = fixture(); let owner = createDeposits(f.d);
  const first = owner.reconcile(SYSTEM, BELT, "highsec"); assert.equal(first.changed, true);
  const id = first.rocks[0].itemID, state = f.read(rockPath(id));
  owner.commitRemainder(SYSTEM, { ...state, remainingQuantity: 0 });
  assert.equal(owner.noteDepletion(SYSTEM, BELT.itemID), false, "one untouched rock keeps the same generation");
  f.elapsed(policy.RENEWAL_MS * 10);
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").changed, false);
  deplete(f, owner, first.rocks);
  const deadline = owner.readSlot(SYSTEM, BELT.itemID).depletedAtOnlineMs;
  assert.equal(owner.noteDepletion(SYSTEM, BELT.itemID), false, "repeated depletion cannot restart the delay");
  const restart = fixture(f.snapshot()); owner = createDeposits(restart.d);
  restart.elapsed(deadline + policy.RENEWAL_MS - 1);
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").changed, false);
  assert.equal(owner.readSlot(SYSTEM, BELT.itemID).depletedAtOnlineMs, deadline);
  restart.elapsed(deadline + policy.RENEWAL_MS);
  const next = owner.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(next.changed, true); assert.equal(owner.readSlot(SYSTEM, BELT.itemID).generation, 2);
  assert.ok(next.rocks.every(row => !first.rocks.some(old => old.itemID === row.itemID)));
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").changed, false);
  const after = fixture(restart.snapshot());
  assert.equal(createDeposits(after.d).reconcile(SYSTEM, BELT, "highsec").changed, false);
});

test("each interrupted preparation resumes its frozen generation without topping up existing rows", () => {
  // Clock, intent, first rock, second rock, ready row, durable clock.
  for (let fault = 1; fault <= 6; fault++) {
    const f = fixture(); f.failWrite(fault); const owner = createDeposits(f.d);
    assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), /WRITE_FAILED/, `write ${fault}`);
    const snapshot = f.snapshot(), entities = snapshot.systems?.[SYSTEM]?.entities || {};
    const existing = Object.values(entities)[0];
    if (existing) existing.remainingQuantity = 7;
    const after = fixture(snapshot), restarted = createDeposits(after.d);
    const result = restarted.reconcile(SYSTEM, BELT, "highsec");
    assert.equal(result.rocks.length, 2); assert.equal(restarted.readSlot(SYSTEM, BELT.itemID).generation, 1);
    if (existing) assert.equal(after.read(rockPath(existing.entityID)).remainingQuantity, 7);
    assert.equal(restarted.reconcile(SYSTEM, BELT, "highsec").changed, false);
  }
});

test("failed fences block cargo claims; replay and stale generations cannot consume a replacement", () => {
  const f = fixture(), owner = createDeposits(f.d); f.failFence(true);
  assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), /FENCE_FAILED/);
  const rocks = policy.definitions(BELT, "highsec");
  const transactions = createVirtualMiningTransactionService({ tableName: "mining", normalizeStateRecord: clone,
    isResourceAvailable: owner.available,
    repository: { read: (_table, path) => ({ success: true, data: f.read(path) }), write: (_table, path, value) => f.write(path, value),
      flushTableAsync: f.d.fence, flushTableSync: f.d.fence } });
  const request = { transactionID: "first", eventID: "trip", systemID: SYSTEM, beltID: BELT.itemID,
    allocations: rocks.map(rock => ({ entityID: rock.itemID, requestedQuantity: rock.quantity })) };
  const options = { nowMs: 1000, isSystemSceneLoaded: () => false };
  assert.equal(transactions.applyPersistedMiningBatch(request, options).errorMsg, "NO_ELIGIBLE_RESOURCES");
  f.failFence(false); owner.reconcile(SYSTEM, BELT, "highsec");
  const committed = transactions.applyPersistedMiningBatch(request, options);
  assert.equal(committed.success, true); assert.equal(committed.data.totalAcceptedQuantity, 800);
  assert.equal(transactions.applyPersistedMiningBatch(request, options).idempotent, true);
  assert.equal(owner.noteDepletion(SYSTEM, BELT.itemID), true);
  f.elapsed(policy.RENEWAL_MS); const next = owner.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(transactions.applyPersistedMiningBatch(request, options).idempotent, true);
  assert.equal(transactions.applyPersistedMiningBatch({ ...request, transactionID: "after-prune" }, options).errorMsg, "NO_ELIGIBLE_RESOURCES");
  assert.ok(next.rocks.every(rock => f.read(rockPath(rock.itemID)).remainingQuantity === rock.quantity));
});

// REPLACED (owner C2, 29 Oct 2026). Old: a failed remainder fence made commitRemainder throw FENCE_FAILED and
// hid the rock until reconcile. New: a remainder is a plain row write like an ordinary belt rock; no fence.
test("a native remainder is written without any fence, like an ordinary belt rock", () => {
  const f = fixture(), owner = createDeposits(f.d), first = owner.reconcile(SYSTEM, BELT, "highsec");
  const state = f.read(rockPath(first.rocks[0].itemID)), fences = f.fences(); f.failFence(true);
  assert.doesNotThrow(() => owner.commitRemainder(SYSTEM, { ...state, remainingQuantity: state.remainingQuantity - 10 }));
  assert.equal(f.fences(), fences, "no per-cycle fence");
  assert.equal(owner.available(SYSTEM, state), true, "the rock stays available");
  assert.equal(f.read(rockPath(state.entityID)).remainingQuantity, state.remainingQuantity - 10);
});

test("renewal reaches a long-lived scene, with fixed-size targeted reads and one minute cadence", () => {
  const f = fixture(); let reads = 0, runtimeNow = 0; const entities = new Map();
  const runtime = createRuntime({ ...f.d, read(path) { reads++; return f.read(path); }, band: () => "lowsec", belts: () => [BELT],
    nowMs: () => runtimeNow, normalize: clone, visual: type => ({ visualTypeID: type.typeID }),
    resolveName(name) { const ore = policy.ORES.find(row => row.name === name); return { success: true, match: { ...ore, categoryID: 25, groupID: 1888 } }; } });
  const scene = { systemID: SYSTEM, addStaticEntity: entity => entities.set(entity.itemID, entity) };
  runtime.tickScene(scene, 0); assert.equal(entities.size, 2);
  const coldReads = reads; runtime.tickScene(scene, 59999); assert.equal(reads, coldReads);
  const first = policy.definitions(BELT, "lowsec"); deplete(f, runtime, first);
  runtimeNow = policy.RENEWAL_MS; runtime.tickScene(scene, 60000);
  assert.equal(entities.size, 4); assert.equal(runtime.readSlot(SYSTEM, BELT.itemID).generation, 2);
  assert.ok(reads - coldReads < 20, `renewal read ${reads - coldReads} pointers`);
  for (const entity of entities.values()) assert.equal(entity.slimTypeID, entity.miningYieldTypeID);
});

test("saved charges select the same yielded ore on and off grid without creating a fit or a skill", () => {
  const matches = (item, listID) => listID === 259 && item.typeID === 45490;
  const service = createMiningOffGridCycleService({ matchesTypeList: matches,
    buildMiningModuleSnapshot: ({ moduleItem, chargeItem }) => ({ moduleID: moduleItem.itemID, family: "ore", durationMs: 1000,
      miningAmountM3: 100, chargeTypeID: chargeItem?.typeID || 0, crystalTargetTypeListID: chargeItem ? 259 : 0 }) });
  const fit = { shipTypeID: 1, modules: [{ typeID: 2, quantity: 2, flagIDs: [27, 28] }],
    charges: [{ typeID: 46355, moduleTypeIDs: [2], moduleFlagIDs: [28], quantityPerModule: 1 }] };
  const rebuilt = buildOffGridLoadout(fit); assert.equal(rebuilt.charges.length, 1); assert.equal(rebuilt.charges[0].flagID, 28);
  const snapshots = service.buildOffGridModuleSnapshots(fit);
  const targets = [45490, 46280, 45510].map((yieldTypeID, i) => ({ entityID: i + 1, yieldTypeID, yieldKind: "ore", unitVolume: 10, remainingQuantity: 100 }));
  for (const snapshot of snapshots) for (const target of targets)
    assert.equal(service.compatible(snapshot, target), isCrystalTargetCompatibleWithYield(snapshot, target, matches));
  const wrong = service.runOffGridMiningCycles({ snapshots: [snapshots[1]], mineables: [targets[2]], elapsedMs: 1000, capacityM3: 1000 });
  assert.equal(wrong.stopReason, "crystal"); assert.equal(wrong.cyclesRun, 0); assert.deepEqual(wrong.allocations, []);
  const bare = service.runOffGridMiningCycles({ snapshots: [snapshots[0]], mineables: [targets[2]], elapsedMs: 1000, capacityM3: 1000 });
  assert.equal(bare.cyclesRun, 1); assert.equal(bare.allocations[0].requestedQuantity, 10);
  assert.equal(bare.allocations[0].transferredQuantity, 10);
});

test("an offline gap counts: a deposit depleted before a long stop is renewed by the first reconcile after it, once", () => {
  const f = fixture(); let owner = createDeposits(f.d);
  const first = owner.reconcile(SYSTEM, BELT, "highsec");
  f.elapsed(5_000_000);
  deplete(f, owner, first.rocks);
  const stamp = owner.readSlot(SYSTEM, BELT.itemID).depletedAtOnlineMs;
  const restart = fixture(f.snapshot()); owner = createDeposits(restart.d);
  restart.elapsed(stamp + policy.RENEWAL_MS - 60_000);          // 24 h less a minute, spent mostly with the server off
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").changed, false, "restart mid-wait keeps the deadline");
  assert.equal(owner.readSlot(SYSTEM, BELT.itemID).depletedAtOnlineMs, stamp);
  restart.elapsed(stamp + 30 * 3_600_000);                       // a thirty-hour stop
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").changed, true);
  assert.equal(owner.readSlot(SYSTEM, BELT.itemID).generation, 2);
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").changed, false, "renewed once");
});

test("a slot saved by the online-clock code loads: its small online-time stamp is far in the past, so it is due at once", () => {
  const f = fixture(); let owner = createDeposits(f.d);
  const first = owner.reconcile(SYSTEM, BELT, "highsec");
  deplete(f, owner, first.rocks);
  const old = f.snapshot();
  old.systems[SYSTEM].moonBelts[BELT.itemID].depletedAtOnlineMs = 3_600_000;   // online ms of the earlier code
  old.moonBeltClock = { revision: 1, onlineMs: 3_700_000 };
  const g = fixture(old); g.elapsed(1_800_000_000_000);
  owner = createDeposits(g.d);
  assert.equal(owner.renewalDue(SYSTEM, BELT.itemID), true);
  assert.doesNotThrow(() => owner.reconcile(SYSTEM, BELT, "highsec"));
  assert.equal(owner.readSlot(SYSTEM, BELT.itemID).generation, 2, "refilled, not wiped");
});


// REPLACED (owner C2, 29 Oct 2026). Old: while a save was in flight (d.busy) every native remainder threw
// MOON_BELT_FENCE_PENDING and staged nothing. New: busy stores never delay a native cycle.
test("a busy store never delays a native remainder", () => {
  const f = fixture();
  const owner = createDeposits({ ...f.d, busy: () => true });
  const first = owner.reconcile(SYSTEM, BELT, "highsec");
  const state = f.read(rockPath(first.rocks[0].itemID));
  let credit = 0;
  for (let i = 1; i <= 5; i++) {
    owner.commitRemainder(SYSTEM, { ...state, remainingQuantity: state.remainingQuantity - 11 * i }); credit += 11;
  }
  assert.equal(credit, 55); assert.equal(f.read(rockPath(state.entityID)).remainingQuantity, state.remainingQuantity - 55);
});

test("a pending slot is ready once a later diff journaled it, though the table is never clean", () => {
  const f = fixture();
  let epoch = 5;
  const owner = createDeposits({ ...f.d, journalEpoch: () => epoch,
    fence: () => ({ success: false, pending: true }) });
  assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), /MOON_BELT_FENCE_PENDING/);
  assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), /MOON_BELT_FENCE_PENDING/,
    "no diff since the slot's rows were written");
  epoch++;
  const outcome = owner.reconcile(SYSTEM, BELT, "highsec");
  assert.equal(outcome.rocks.length, 2);
  assert.equal(owner.readSlot(SYSTEM, BELT.itemID).phase, "ready");
});

test("restaging a pending slot clears its earlier journal epoch before depletion rows are fenced", () => {
  const f = fixture(); let epoch = 5;
  const owner = createDeposits({ ...f.d, journalEpoch: () => epoch, busy: () => true,
    fence: () => ({ success: false, pending: true }) });
  assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), /MOON_BELT_FENCE_PENDING/);
  for (const id of owner.readSlot(SYSTEM, BELT.itemID).entityIDs) {
    f.write(rockPath(id), { ...f.read(rockPath(id)), remainingQuantity: 0 });
  }
  epoch++;
  assert.throws(() => owner.noteDepletion(SYSTEM, BELT.itemID), /MOON_BELT_FENCE_PENDING/,
    "the earlier epoch cannot prove newly staged depletion rows durable");
  assert.throws(() => owner.reconcile(SYSTEM, BELT, "highsec"), /MOON_BELT_FENCE_PENDING/);
  epoch++;
  assert.equal(owner.reconcile(SYSTEM, BELT, "highsec").rocks.length, 2);
});
