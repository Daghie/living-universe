"use strict";
// Stock renews every site of the universe in one row, the earliest first, and stops there while that one is
// still due (globalSiteSchedulerRuntime.js "remains unsettled"). LU keeps a gas site whose last load cannot
// reach a hold yet. 1.0.2 let such a site step back one minute (gasSiteLifecycle.js boundary, RETRY_MS); without
// that, one full or broken hold stops the renewal of ALL sites. Review C2a-F6.
// The third row needs the world data (world lane); the first two do not.
const isolation = require("./helpers/testEnv")({
  universeSiteCountDefault: 0,
  universeSiteCountsByFamily: { gas: 4, gas_nebula: 3 },
});
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const { createGasSites } = require("../src/_secondary/gasSites");

const MINUTE = 60_000, NOW = 1_800_000_000_000, GAS = 28_694;
const load = instanceID => ({ sequence: 1, receiptKey: `gas:${instanceID}:1`, cloudID: "77", typeID: GAS, quantity: 10,
  ownerID: 140_000_001, shipID: 990_000_001, flagID: 5, custody: null, before: 100, after: 90, atMs: NOW - MINUTE });

// The player's hold: closed until `open` is set. Counts what it was asked and what it paid.
function closedHold() {
  const hold = { open: false, asked: 0, paid: [] };
  hold.grant = (_owner, _ship, _flag, _type, _quantity, options) => {
    hold.asked += 1;
    if (!hold.open) return { success: false, errorMsg: "GAS_CARGO_NOT_DURABLE" };
    hold.paid.push(options.receiptKey);
    return { success: true, durable: true };
  };
  hold.retire = () => ({ success: true, durable: true });
  return hold;
}
function realHold(t) {
  const hold = closedHold(), items = require("../src/services/inventory/itemStore");
  t.mock.method(items, "grantItemToOwnerLocationIdempotent", hold.grant);
  t.mock.method(items, "pruneIdempotentGrantReceipts", hold.retire);
  return hold;
}

test("a site kept for its load steps back one minute, alone, until the load is paid", () => {
  const hold = closedHold(), rows = new Map([1, 2].map(id => [id, { instanceID: id, spawnState: { gasExtraction: load(id) } }]));
  const sites = createGasSites({
    itemStore: { grantItemToOwnerLocationIdempotent: hold.grant, pruneIdempotentGrantReceipts: hold.retire },
    dungeonRuntime: { getInstance: id => rows.get(id) || null,
      mergeSpawnState: (id, patch) => { rows.get(id).spawnState = { ...rows.get(id).spawnState, ...patch }; } } });
  const due = NOW - 5;
  assert.equal(sites.retryBoundary(rows.get(1), due), due, "never refused: its own time");
  assert.equal(sites.settleBeforeRemoval(rows.get(1), NOW), false);
  assert.equal(sites.retryBoundary(rows.get(1), due), NOW + MINUTE);
  assert.equal(sites.retryBoundary(rows.get(1), NOW + 5 * MINUTE), NOW + 5 * MINUTE, "a later time of its own stays");
  assert.equal(sites.retryBoundary(rows.get(1), 0), 0, "a site without a time gets none");
  assert.equal(sites.retryBoundary(rows.get(2), due), due, "the other sites keep their time");
  // Site 1 is gone; the next refusal, later, forgets it.
  assert.equal(sites.settleBeforeRemoval(rows.get(2), NOW + 2 * MINUTE), false);
  assert.equal(sites.retryBoundary({ instanceID: 1 }, due), due);
  hold.open = true;
  assert.equal(sites.settleBeforeRemoval(rows.get(2), NOW + 3 * MINUTE), true);
  assert.equal(sites.retryBoundary(rows.get(2), due), due, "paid: its own time again");
  assert.deepEqual(hold.paid, ["gas:2:1"]);
});

test("stock's list of due sites names the kept site one minute later and leaves the others", t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const hold = realHold(t);
  const runtime = require("../src/services/dungeon/dungeonRuntime"), state = require("../src/services/dungeon/dungeonRuntimeState");
  const universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  const site = (id, solarSystemID, endedAtMs, spawnState = {}) => ({ instanceID: id, solarSystemID, siteFamily: "gas", siteKind: "signature",
    templateID: "client-dungeon:1", siteKey: `test:gas:${solarSystemID}`, siteOrigin: "universe_dungeon", lifecycleState: "despawned",
    runtimeFlags: { universeSeeded: true, universePersistent: true }, metadata: { siteID: id, spawnFamilyKey: "gas" }, spawnState,
    position: { x: 1, y: 2, z: 3 }, timers: { createdAtMs: 100, expiresAtMs: endedAtMs, despawnAtMs: endedAtMs } });
  runtime.resetRuntimeForTests();
  assert.equal(state.writeState({ instancesByID: { 1: site(1, 30_000_142, NOW - 9_000, { gasExtraction: load(1) }), 2: site(2, 30_002_187, NOW - 5_000) },
    nextInstanceSequence: 50 }), true);
  const due = () => Object.fromEntries(universe.getUniversePersistentLifecycleBoundariesBySystem(NOW).map(row => [row.instanceID, row.boundaryAtMs]));
  try {
    assert.deepEqual(due(), { 1: NOW - 9_000, 2: NOW - 5_000 });
    assert.deepEqual(runtime.purgeInstances([1]).removedInstanceIDs, [], "the load is not in a hold: the site stays");
    assert.equal(hold.asked, 1);
    assert.deepEqual(due(), { 1: NOW + MINUTE, 2: NOW - 5_000 });
    assert.equal(universe.getUniversePersistentLifecycleBoundary(NOW).instanceID, 2, "the next site's turn");
    hold.open = true;
    assert.deepEqual(runtime.purgeInstances([1]).removedInstanceIDs, [1]);
    assert.deepEqual(hold.paid, ["gas:1:1"]);
  } finally { runtime.resetRuntimeForTests(); }
});

test("stock's row goes on past a gas site that cannot be settled, and comes back for it each minute",
  { skip: !world.available && world.reason }, async t => {
    process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "gas-packs");
    require("../src/contentPacks/contentPackManager")
      .installContentPack(path.join(__dirname, "../../content-packs/evejs-gas-sites-1.2.2.json"), { engineVersion: "0.12.9" });
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const hold = realHold(t);
    const runtime = require("../src/services/dungeon/dungeonRuntime");
    const universe = require("../src/services/dungeon/dungeonUniverseRuntime");
    const { createGlobalSiteSchedulerRuntime } = require("../src/services/dungeon/globalSiteSchedulerRuntime");
    runtime.resetRuntimeForTests();

    // Two systems where stock places a gas site: the first ends first and has the load, the second ends a second later.
    const sites = [];
    for (const { solarSystemID } of require("../src/space/worldData").getSolarSystems()) {
      const [plan] = universe._testing.resolveSystemSitePlan(solarSystemID, { families: ["gas", "gas_nebula"] });
      if (!plan) continue;
      const [definition] = universe.listDesiredUniverseDungeonSiteDefinitions([solarSystemID], NOW - 10 * MINUTE, { families: [plan.family] }).definitions;
      if (!definition) continue;
      const { instanceID, siteFamily } = runtime.createInstance({ ...definition, lifecycleState: "active", nowMs: NOW - 10 * MINUTE });
      runtime.setLifecycleState(instanceID, "active", { nowMs: NOW - 10 * MINUTE, expiresAtMs: NOW + 1_000 * (sites.length + 1) });
      sites.push({ instanceID, solarSystemID, siteFamily });
      if (sites.length === 2) break;
    }
    assert.equal(sites.length, 2);
    const [stuck, later] = sites;
    assert.ok(sites.every(site => runtime.getInstance(site.instanceID).runtimeFlags.universePersistent === true), "stock's own sites");
    runtime.mergeSpawnState(stuck.instanceID, { gasExtraction: load(stuck.instanceID) });
    const successors = site => runtime.listInstancesBySystem(site.solarSystemID, { full: true })
      .filter(row => row.siteFamily === site.siteFamily && row.instanceID !== site.instanceID && row.lifecycleState === "active").length;

    const jobs = new Map(), refused = [];
    const scheduler = { schedule: async job => { jobs.set(job.jobID, job); return job; },
      cancel: async id => jobs.delete(id), list: async () => [...jobs.values()] };
    const quiet = { info() {}, warn() {}, error() {}, debug() {} };
    const lane = createGlobalSiteSchedulerRuntime({ log: quiet });
    lane.bindDurableScheduler(scheduler);
    // As the server's scheduler: a job that throws stays and is tried again.
    async function runDue() {
      for (let turn = 0; turn < 8; turn += 1) {
        await lane.reconcileDurableGlobalSites();
        const job = [...jobs.values()].filter(row => row.dueAtMs <= Date.now()).sort((a, b) => a.dueAtMs - b.dueAtMs)[0];
        if (!job) return;
        try { await lane.handleDurableGlobalSiteLifecycle(job); jobs.delete(job.jobID); }
        catch (error) { refused.push(error.message); }
      }
      assert.fail(`the row does not come to rest: ${refused[0] || "no error"}`);
    }
    try {
      t.mock.timers.tick(5_000); // both are due
      await runDue();
      assert.deepEqual(refused, []);
      assert.equal(runtime.getInstance(later.instanceID), null, "the later site is renewed");
      assert.equal(successors(later), 1);
      assert.ok(runtime.getInstance(stuck.instanceID)?.spawnState.gasExtraction, "the site with the load is kept, load and all");
      assert.equal(successors(stuck), 0);
      const asked = hold.asked;
      assert.ok(asked > 0);

      t.mock.timers.tick(MINUTE - 1_000);
      await runDue();
      assert.equal(hold.asked, asked, "not asked again within the minute");
      t.mock.timers.tick(2_000);
      await runDue();
      assert.ok(hold.asked > asked, "asked again after a minute");
      assert.ok(runtime.getInstance(stuck.instanceID)); assert.deepEqual(hold.paid, []); assert.deepEqual(refused, []);

      hold.open = true;
      t.mock.timers.tick(MINUTE + 1_000);
      await runDue();
      assert.deepEqual(hold.paid, [`gas:${stuck.instanceID}:1`], "the load is paid once");
      assert.equal(runtime.getInstance(stuck.instanceID), null); assert.equal(successors(stuck), 1);
      assert.deepEqual(refused, []);
    } finally {
      lane.unbindDurableScheduler(scheduler);
      runtime.resetRuntimeForTests();
    }
  });
