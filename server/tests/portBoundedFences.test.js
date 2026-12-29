"use strict";

// X1-c (port 261126.2, W6 DESIGN sec 17.8, R33 c1 + c2 ACCEPT; RED on 50d3a3dc2):
//  c1 the boot prune of orphaned site-blueprint loot receipts (dungeonUniverseSiteService.startRuntimeSync, before pilots are admitted) takes the shared #430 bounded fence
//     { syncWaitMs, caller: 'dungeon.pruneReceipts' }; a pending fence = 'not yet' = the prune is skipped this boot (optional maintenance, retried by the next boot);
//  c2 the ESS bank projection (dynamicBountyRuntime.maintain -> saveSystemState) takes the bounded fence through essRepository.write(next, { bounded: true }); pending keeps memory
//     as written (NO restore, no throw) and the next full fence lands it; any other failure restores + throws as before; settlement intents keep the full fence (source pin);
//     the projection is path independent (project(project(b, t1), t2) == project(b, t2)), so a crash before it lands loses nothing the next maintain does not recompute.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const reference = require("./helpers/referenceData");
const refs = reference.linkReferenceData();
const skip = !refs.available && refs.reason;

test("c1 the boot prune's flush takes { syncWaitMs, caller: 'dungeon.pruneReceipts' } and a pending fence skips the prune without throwing", { skip }, () => {
  const gameStore = require("../src/gameStore");
  const service = require("../src/services/dungeon/dungeonUniverseSiteService");
  // The loot receipt of a site that is gone: without one stock leaves before any save (261223.2).
  const receiptKey = "site-blueprint-loot:987654321:1";
  const items = require("../src/services/inventory/itemStore");
  assert.equal(items.grantItemToOwnerLocationIdempotent(90000999, 777, 5, 30370, 1, { receiptKey, requireDurable: true }).success, true);
  const flush = gameStore.flushTableSync;
  const seen = [];
  gameStore.flushTableSync = (table, options) => {
    seen.push([table, options]);
    if (table === "dungeonRuntimeState" && options && Number.isFinite(options.syncWaitMs)) {
      return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
    }
    return flush.call(gameStore, table, options);
  };
  try {
    assert.doesNotThrow(() => service.startRuntimeSync());
  } finally {
    gameStore.flushTableSync = flush;
    try { service.stopRuntimeSync && service.stopRuntimeSync(); } catch (_error) { /* test cleanup */ }
  }
  const pruneFence = seen.filter(([table, options]) => table === "dungeonRuntimeState" && options && options.caller === "dungeon.pruneReceipts");
  assert.ok(pruneFence.length >= 1, `the prune's dungeonRuntimeState fence was bounded: ${JSON.stringify(seen.slice(0, 4))}`);
  assert.ok(Number.isFinite(pruneFence[0][1].syncWaitMs) && pruneFence[0][1].syncWaitMs >= 50 && pruneFence[0][1].syncWaitMs <= 1000);
  assert.ok(!seen.some(([table, options]) => table === "items" && options && options.caller === "dungeon.pruneReceipts"), "pending skipped the prune before its items fence");
  assert.equal(items.getIdempotentGrantReceipt(receiptKey).found, true, "a save that is not in yet keeps the receipt");
});

test("c2 essRepository.write bounded: a pending fence keeps memory as written, restores nothing, throws nothing; the fence got { syncWaitMs, caller }", () => {
  const essRepository = require("../src/services/dynamic/essRepository");
  const gameStore = require("../src/gameStore");
  const flush = gameStore.flushTableSync;
  const seen = [];
  gameStore.flushTableSync = (table, options) => {
    seen.push([table, options]);
    if (table === essRepository.TABLE_NAME) return { success: false, errorMsg: "FLUSH_PENDING", flushed: false, pending: true, busy: true, timedOut: true };
    return flush.call(gameStore, table, options);
  };
  try {
    const before = essRepository.read();
    const next = structuredClone(before);
    next.systems["30000142"] = { marker: "x1c2" };
    const answer = essRepository.write(next, { bounded: true, caller: "dynamic.ess.maintain" });
    assert.deepEqual(answer, { pending: true });
    assert.deepEqual(essRepository.read().systems["30000142"], { marker: "x1c2" }, "memory keeps the new value: no restore");
    const fence = seen.find(([table]) => table === essRepository.TABLE_NAME)[1];
    assert.equal(fence.caller, "dynamic.ess.maintain");
    assert.ok(Number.isFinite(fence.syncWaitMs));
  } finally { gameStore.flushTableSync = flush; }
  // the next full fence lands it
  const landed = essRepository.write(essRepository.read());
  assert.equal(landed, undefined);
  const cleanup = essRepository.read(); delete cleanup.systems["30000142"]; essRepository.write(cleanup);
});

test("c2 any other failure of a bounded write restores and throws as today; an unbounded write is the full fence (no options)", () => {
  const essRepository = require("../src/services/dynamic/essRepository");
  const gameStore = require("../src/gameStore");
  const flush = gameStore.flushTableSync;
  const seen = [];
  let mode = "error";
  gameStore.flushTableSync = (table, options) => {
    if (table !== essRepository.TABLE_NAME) return flush.call(gameStore, table, options);
    seen.push(options);
    return mode === "error" ? { success: false, errorMsg: "FLUSH_ERROR", flushed: false } : flush.call(gameStore, table, options);
  };
  try {
    const before = JSON.stringify(essRepository.read());
    const next = essRepository.read(); next.systems["30000143"] = { marker: "fail" };
    assert.throws(() => essRepository.write(next, { bounded: true, caller: "dynamic.ess.maintain" }));
    assert.equal(JSON.stringify(essRepository.read()), before, "a real failure restores the previous root");
    assert.throws(() => essRepository.write(next));
    assert.equal(seen[seen.length - 1], undefined, "an unbounded write passes no fence options");
    assert.equal(JSON.stringify(essRepository.read()), before);
  } finally { gameStore.flushTableSync = flush; }
});

test("c2 source pins: only the dynamic-bounty maintain asks for the bounded write; settlement intents (money path) keep the full fence", () => {
  const dir = path.join(__dirname, "../src/services/dynamic");
  const files = fs.readdirSync(dir).filter(name => name.endsWith(".js"));
  const users = files.filter(name => /bounded:\s*true/.test(fs.readFileSync(path.join(dir, name), "utf8")));
  assert.deepEqual(users, ["dynamicBountyRuntime.js"], "bounded: true appears only in the maintain caller");
  // LU's save step behind the repository defines it; it is the only file that reads the option.
  assert.match(fs.readFileSync(path.join(dir, "essRepository.js"), "utf8"), /essSaveFence"\)\s*\.saveOrRestore\(\{[^}]*\boptions \}\)/);
  const addOns = path.join(__dirname, "../src/_secondary");
  assert.match(fs.readFileSync(path.join(addOns, "essSaveFence.js"), "utf8"), /options\.bounded === true/);
  assert.deepEqual(files.filter(name => /\.bounded\b/.test(fs.readFileSync(path.join(dir, name), "utf8"))), []);
  const settlement = fs.readFileSync(path.join(dir, "essSettlementRuntime.js"), "utf8");
  assert.doesNotMatch(settlement, /bounded/);
  assert.doesNotMatch(settlement, /syncWaitMs/);
});

test("c2 the projection is path independent: a crash before the pending save lands loses nothing the next maintain does not recompute", () => {
  const bounty = require("../src/services/dynamic/dynamicBountyRuntime");
  const banks = require("../src/services/dynamic/dynamicResourceState");
  const interval = banks.DEFAULT_DYNAMIC_RESOURCE_SETTINGS.timeIntervalSeconds * 1000;
  const bank = { solarSystemID: 30000142, currentOutput: 1, dbs: { active: true, activatedAtMs: 0, periodIndex: 0, periods: {}, nextAtMs: interval, activationKillID: 0 } };
  const t1 = 7 * interval + 123, t2 = 19 * interval + 456;
  const viaPending = bounty.project(bounty.project(bank, t1), t2);       // the pending save kept the t1 projection in memory
  const viaDurable = bounty.project(bank, t2);                           // a crash: the durable run projects from the earlier state
  assert.equal(viaPending.currentOutput, viaDurable.currentOutput);
  assert.equal(viaPending.dbs.periodIndex, viaDurable.dbs.periodIndex);
  assert.equal(viaPending.dbs.nextAtMs, viaDurable.dbs.nextAtMs);
});
