"use strict";

// LU Corp's long work runs in short slices of the server's one thread
// (playerCorporations/pace.js): deposit receipts are retired in batches by
// key, an explorer yields between hacking attempts, the simulation between
// members. Yields change no outcome; what a yield can make stale is read
// again; passes never overlap. The member service's boot pass and the kick
// hook around it are in playerCorpRelocationsOnQueue.test.js, the planner's
// stepped refresh in playerCorpPlanningRuntime.test.js.
//
// Ported from the Dynamic Corp mod's test/threadSlices.test.js. Changes for
// LU: the item store's keyed retire is called directly (LU's prune already
// looks only at the listed receipts, so the mod's item store facade is not
// needed), one case runs it against LU's real item store, the simulation
// cases build their own explorer harness (LU has no cross-training work),
// and bookmarks carry metadata.playerCorp.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const reference = require("./helpers/referenceData").linkReferenceData();
// A real deposit needs the item registry.
const skip = reference.available ? false : reference.reason;

const src = path.join(__dirname, "..", "src");
const corp = path.join(src, "_secondary/playerCorporations");
const { createPacer } = require(path.join(corp, "pace"));
const { createCorpHome } = require(path.join(corp, "playerCorpHome"));
const { createExploreSites } = require(path.join(corp, "explore/exploreSites"));
const { createExploreWork } = require(path.join(corp, "explore/exploreWork"));
const { createPlayerCorpMemberStore } = require(path.join(corp, "playerCorpMemberStore"));
const { createMemberWallets } = require(path.join(corp, "playerCorpWallet"));
const { createTreasury } = require(path.join(corp, "playerCorpTreasury"));
const { createRandom } = require(path.join(corp, "playerCorpRecruitment"));
const { createSimulation } = require(path.join(corp, "playerCorpSimulation"));
const { DeadlineQueue } = require(path.join(src, "space/liveEvents/deadlineQueue"));

// ESI's documented example character ID, and a synthetic corp.
const OWNER = 90000001;
const CORP = 98000001;
const SYSTEM = 30000001;
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A pacer that yields at every call, on the real event loop.
function alwaysYield() {
  let count = 0;
  const pace = async () => { count += 1; await tick(); return true; };
  pace.count = () => count;
  return pace;
}

// ---- the pacer ----

test("pace yields only once the slice has run its budget, and a free thread starts a new slice", async () => {
  const clock = { t: 0 };
  const deferred = [];
  const pace = createPacer({ budgetMs: 50, now: () => clock.t, defer: (fn) => deferred.push(fn) });
  assert.equal(await pace(), false, "the first call starts the slice");
  clock.t = 49;
  assert.equal(await pace(), false, "under budget: no yield");
  clock.t = 50;
  const yielding = pace();
  // It waits for the event loop: the slice's reset and then its own turn.
  assert.equal(deferred.length, 2);
  deferred.shift()(); // the thread came back: the slice ended
  deferred.shift()(); // the yield's turn
  assert.equal(await yielding, true);
  assert.equal(pace.yields(), 1);
  clock.t = 60;
  assert.equal(await pace(), false, "a new slice began at the yield");
  // The thread is free again (the reset ran): the next call starts afresh.
  deferred.shift()();
  clock.t = 500;
  assert.equal(await pace(), false);
});

test("the shared pacer measures real time on the event loop", async () => {
  const pace = createPacer({ budgetMs: 5 });
  assert.equal(await pace(), false);
  const until = performance.now() + 8;
  while (performance.now() < until) { /* hold the thread past the budget */ }
  assert.equal(await pace(), true);
  await tick(); // the thread was free: a new slice
  assert.equal(await pace(), false);
});

test("several callers that yield share one budget: the loop is never held for their budgets back to back", async () => {
  const clock = { t: 0 };
  const deferred = [];
  const pace = createPacer({ budgetMs: 50, now: () => clock.t, defer: (fn) => deferred.push(fn) });
  // One step of work holds the one thread for 10 ms of the injected clock.
  const busy = () => { clock.t += 10; };
  // A caller counts each time a turn of the loop lets it run again.
  let resumed = 0;
  const worker = async () => {
    for (let step = 0; step < 25; step += 1) {
      busy();
      if (await pace()) resumed += 1;
    }
  };
  const workers = [worker(), worker(), worker(), worker()];
  let finished = false;
  const all = Promise.all(workers).then(() => { finished = true; });
  // The thread runs every caller until it waits for the loop.
  await tick();
  // One budget, plus the step each caller was in when it ran out (50 + 4 * 10
  // ms) and no more.
  assert.ok(clock.t <= 50 + 4 * 10, `the first slice held the loop ${clock.t} ms`);
  // Then a turn of the loop runs what the pacer deferred (its reset, then its
  // turn) and the caller it resumed runs its next budget.
  const turns = [];
  while (!finished) {
    const batch = deferred.splice(0);
    assert.ok(batch.length > 0, "a caller that yielded queued a turn of the loop");
    const at = clock.t;
    resumed = 0;
    for (const fn of batch) fn();
    await tick();
    turns.push({ held: clock.t - at, resumed });
  }
  await all;
  assert.ok(turns.length > 0, "the workers yielded");
  // They wait in one line: a turn resumes one caller, never the whole line
  // (four callers taking a budget each in one turn would hold it 200 ms).
  assert.ok(turns.every((turn) => turn.resumed === 1), "a turn of the loop resumed more than one caller");
  const worst = Math.max(...turns.map((turn) => turn.held));
  // One budget and the next step at most (50 + 10 ms) per turn.
  assert.ok(worst <= 60, `a turn of the loop was held ${worst} ms`);
  assert.ok(pace.yields() > 4);
});

// ---- deposit receipts ----

function homeWith(itemStore, deferred, extra = {}) {
  return createCorpHome({
    getCorporationRecord: () => null,
    getStationByID: () => null,
    getCorporationOffices: () => [],
    itemStore,
    deferRelease: (fn) => deferred.push(fn),
    ...extra,
  });
}

test("released receipts are retired later, together, by key: one write for a whole catch-up", () => {
  const retired = [];
  const itemStore = {
    retireIdempotentGrantReceipts: (keys) => { retired.push(keys); return { success: true, removed: keys.length }; },
    pruneIdempotentGrantReceipts: () => { throw new Error("the prune is not used where the keyed retire is"); },
  };
  const deferred = [];
  const home = homeWith(itemStore, deferred);
  home.releaseReceipt(`pcs:${OWNER}:1:buyback`);
  home.releaseReceipt(`pcs:${OWNER}:2:buyback`);
  home.releaseReceipt(`pcs:${OWNER}:2:buyback`);
  assert.deepEqual(retired, [], "nothing is written while the settles run");
  assert.equal(deferred.length, 1, "one batch is scheduled");
  deferred[0]();
  assert.deepEqual(retired, [[`pcs:${OWNER}:1:buyback`, `pcs:${OWNER}:2:buyback`]]);
  // The next release schedules a new batch.
  home.releaseReceipt(`pcs:${OWNER}:3:buyback`);
  assert.equal(deferred.length, 2);
  assert.deepEqual(home.flushReceipts(), { released: 1 });
  assert.deepEqual(retired[1], [`pcs:${OWNER}:3:buyback`]);
  deferred[1](); // the scheduled flush finds nothing left
  assert.equal(retired.length, 2);
});

test("without the keyed retire the batch is one prune of the listed receipts", () => {
  const calls = [];
  const itemStore = {
    pruneIdempotentGrantReceipts: (predicate, options) => {
      calls.push(options.receiptKeys);
      return { success: true, removed: options.receiptKeys.filter((key) => predicate({ receiptKey: key })).length };
    },
  };
  const deferred = [];
  const home = homeWith(itemStore, deferred);
  home.releaseReceipt("a");
  home.releaseReceipt("b");
  deferred[0]();
  assert.deepEqual(calls, [["a", "b"]], "one call, naming the batch's keys");
  // An item store with neither keeps nothing pending.
  const none = [];
  homeWith({}, none).releaseReceipt("c");
  assert.equal(none.length, 0);
});

test("a batch that fails is logged and never throws into the timer", () => {
  const warned = [];
  const deferred = [];
  const home = homeWith({ retireIdempotentGrantReceipts: () => { throw new Error("store down"); } }, deferred, {
    log: { warn: (text) => warned.push(text) },
  });
  home.releaseReceipt("k1");
  assert.doesNotThrow(() => deferred[0]());
  assert.match(warned[0], /1 receipt\(s\) not released: store down/);
  // A refusal is logged too, and counts nothing released.
  const refused = homeWith({ retireIdempotentGrantReceipts: () => ({ success: false, errorMsg: "NOPE" }) }, deferred, {
    log: { warn: (text) => warned.push(text) },
  });
  refused.releaseReceipt("k2");
  assert.deepEqual(refused.flushReceipts(), { released: 0 });
  assert.match(warned[1], /1 receipt\(s\) not released: NOPE/);
});

test("a batch retires the deposits' receipts in LU's item store: kept until the batch, gone after it", { skip }, () => {
  const itemStore = require(path.join(src, "services/inventory/itemStore"));
  const OFFICE = 77000901;
  const STATION = 60003760;
  const VELDSPAR = 1230;
  const deferred = [];
  const home = homeWith(itemStore, deferred, {
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, isNPC: false, stationID: STATION } : null),
    getStationByID: (id) => (id === STATION ? { stationID: STATION, solarSystemID: 30000142, stationName: "Station" } : null),
    getCorporationOffices: () => [{ officeID: OFFICE, stationID: STATION }],
  });
  const keys = [`pcs:${OWNER}:1:buyback`, `pcs:${OWNER}:2:buyback`];
  // dropToHangar is the one deposit path; without a repo it keeps no drop
  // record, so a replay is answered by the eve.js receipt alone.
  const deposit = (key) => home.dropToHangar({ corporationID: CORP, division: 1, items: [{ typeID: VELDSPAR, quantity: 10 }], key });
  const ore = () => (itemStore.listOwnedItems(CORP, { locationID: OFFICE }) || [])
    .filter((item) => Number(item.typeID) === VELDSPAR)
    .reduce((sum, item) => sum + Number(item.quantity || item.stacksize || 0), 0);
  for (const key of keys) assert.equal(deposit(key).success, true);
  assert.equal(ore(), 20);
  for (const key of keys) home.releaseReceipt(key, CORP);
  // Pending: a replay of a released deposit is still a replay.
  assert.equal(deposit(keys[0]).data.duplicate, true);
  assert.equal(ore(), 20);
  deferred[0]();
  for (const key of keys) assert.equal(itemStore.getIdempotentGrantReceipt(key).found, false, "retired");
  // Retired: the same key grants again (its caller never replays it once released).
  assert.equal(deposit(keys[0]).data.duplicate, false);
  assert.equal(ore(), 30);
  for (const item of itemStore.listOwnedItems(CORP, { locationID: OFFICE }) || []) itemStore.removeInventoryItem(item.itemID, { removeContents: true });
});

// ---- an explorer's site ----

function siteWorld({ cans = 3, outcomes = [], pace } = {}) {
  const entities = new Map();
  for (let i = 1; i <= cans; i += 1) {
    entities.set(i, { itemID: i, dungeonSiteInstanceID: "inst1", dungeonMaterializedContainer: true,
      dungeonSiteContentAnalyzer: "data", dungeonSiteContentHackingDifficulty: 2, st: 0, fails: 0 });
  }
  const scene = { dynamicEntities: entities, staticEntitiesByID: new Map(), sessions: new Map() };
  const queue = outcomes.slice();
  const played = [];
  const deposited = [];
  const deps = {
    engine: { create: (options) => ({ ...options }) },
    cst: {
      HACKED: 2,
      isHackable: () => true,
      getState: (entity) => entity.st,
      isDestroyed: (entity) => Boolean(entity.gone),
      canAttempt: (entity) => entity.st === 0 && !entity.gone,
      setTransientState: (entity, state) => { entity.st = state; },
      commitOutcome: (entity, { outcome }) => {
        if (outcome === "won") return { success: true };
        entity.fails += 1;
        return { success: true, failureCount: entity.fails, state: 0, destroyed: entity.fails >= 2 };
      },
    },
    hms: { retryPendingSuccessEffects() {}, retryPendingFailureEffects() {} },
    siteService: {
      ensureSiteContentsMaterialized: () => ({ success: true }),
      destroyMaterializedContentEntity: (sc, entity) => { entity.gone = true; entities.delete(entity.itemID); return { success: true }; },
      maybeCompleteMaterializedDataRelicSiteForContainerID: () => ({ completed: true }),
    },
    itemStore: { listContainerItems: (_, canID) => [{ itemID: canID * 10, typeID: 99, quantity: 1 }] },
    ensureScene: () => scene,
    getScene: () => scene,
    depositLoot: (request) => { deposited.push(request.idempotencyKey); return { success: true }; },
    solve: (engine, board) => { played.push(board.seed); return { outcome: queue.shift() || "won" }; },
    createSeed: (text) => text,
    ...(pace ? { pace } : {}),
  };
  const sites = createExploreSites(deps);
  return { sites, scene, entities, played, deposited, deps };
}

const analyzer = { coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 };
const request = { corporationID: CORP, characterID: OWNER, systemID: SYSTEM, instanceID: "inst1", analyzer };

test("an explorer that yields between attempts plays and settles every can as one that never yields", async () => {
  const outcomes = ["lost", "won", "lost", "lost", "won"];
  const straight = siteWorld({ outcomes, pace: async () => false });
  const sliced = siteWorld({ outcomes, pace: alwaysYield() });
  const a = await straight.sites.hackSite(request);
  const b = await sliced.sites.hackSite(request);
  assert.deepEqual(b, a);
  assert.deepEqual(b.data.cans.map((can) => can.outcome), ["hacked", "destroyed", "hacked"]);
  assert.deepEqual(sliced.played, straight.played, "the same boards, in the same order");
  assert.deepEqual(sliced.deposited, straight.deposited);
});

test("a player who comes into the system while the explorer yields stops it; the cans left wait", async () => {
  let calls = 0;
  let world = null;
  const pace = async () => {
    calls += 1;
    await tick();
    if (calls === 2) world.scene.sessions.set(1, {}); // after the first can
    return true;
  };
  world = siteWorld({ cans: 3, pace });
  const result = await world.sites.hackSite(request);
  assert.equal(result.success, true);
  assert.equal(result.interrupted, true);
  assert.deepEqual(result.data.cans.map((can) => can.outcome), ["hacked"]);
  assert.equal(result.data.completed, false, "the site is not closed with cans left");
  assert.equal(world.entities.get(2).st, 0, "the next can was not touched");
  assert.equal((await world.sites.hackSite(request)).errorMsg, "EXPLORE_PLAYER_IN_SYSTEM");
});

test("a can hacked or destroyed by someone else while the explorer yields is read as it now is", async () => {
  let calls = 0;
  let world = null;
  const pace = async () => {
    calls += 1;
    await tick();
    if (calls === 2) {
      world.entities.get(2).st = 2; // hacked meanwhile
      world.entities.delete(3); // destroyed and removed meanwhile
    }
    return true;
  };
  world = siteWorld({ cans: 3, pace });
  const result = await world.sites.hackSite(request);
  assert.deepEqual(result.data.cans.map((can) => [can.itemID, can.outcome, can.attempts]), [[1, "hacked", 1], [2, "hacked", 0]]);
  assert.deepEqual(world.played, ["inst1:1:0"], "no board was played for a can someone else settled");
});

test("a scene the server unloaded while the explorer yields stops the site", async () => {
  let unloaded = false;
  let calls = 0;
  const pace = async () => {
    calls += 1;
    await tick();
    if (calls === 2) unloaded = true; // after the first can
    return true;
  };
  const world = siteWorld({ cans: 2, pace });
  const sites = createExploreSites({
    ...world.deps,
    getScene: () => (unloaded ? null : world.scene),
    pace,
  });
  const result = await sites.hackSite(request);
  assert.equal(result.interrupted, true);
  assert.deepEqual(result.data.cans.map((can) => can.outcome), ["hacked"]);
  assert.equal(world.entities.get(2).st, 0, "nothing was settled on the old scene's can");
});

const KIT = { hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] } };

test("an explore run stops at a yield once its member has left the corp", async () => {
  let active = true;
  const tried = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: SYSTEM, jumps: 0 }],
    sitesIn: () => ["a", "b"].map((key) => ({ siteKey: key, instanceID: key, systemID: SYSTEM, hackable: true })),
    exploreSites: { hackSite: async ({ instanceID }) => { tried.push(instanceID); active = false; return { success: true, data: { cans: [{ outcome: "hacked", attempts: 1 }], loot: [], completed: true } }; } },
    siteBookmarks: { bookmarkSite: () => ({ success: true, data: { existing: true } }) },
    memberActive: () => active,
    pace: alwaysYield(),
  });
  const result = await work.run({ ...KIT, member: { corporationID: CORP, characterID: OWNER, homeSystemID: SYSTEM }, windowMs: 3_600_000 });
  assert.deepEqual(tried, ["a"]);
  assert.equal(result.worked, false);
});

test("a To Hack site whose work a player stopped partway keeps its bookmark and is worked again", async () => {
  let calls = 0;
  let world = null;
  // The player comes in while the explorer yields before its first can.
  const pace = async () => {
    calls += 1;
    await tick();
    if (calls === 1) world.scene.sessions.set(1, {});
    return true;
  };
  world = siteWorld({ cans: 2, pace });
  const removed = [];
  const hacked = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [],
    sitesIn: () => [],
    exploreSites: { ...world.sites, hackSite: (asked) => { hacked.push(asked.instanceID); return world.sites.hackSite(asked); } },
    siteBookmarks: {
      bookmarkSite: () => ({ success: true, data: {} }),
      removeSite: (asked) => { removed.push(asked); return { success: true }; },
      list: () => [{ locationID: SYSTEM, memo: "Cans", metadata: { playerCorp: { instanceID: "inst1", siteKey: "to-hack:inst1" } } }],
    },
    pace: async () => false,
  });
  const args = { ...KIT, member: { corporationID: CORP, characterID: OWNER, homeSystemID: SYSTEM }, windowMs: 3_600_000 };
  await work.run(args);
  assert.deepEqual(removed, [], "the bookmark stays: no can was worked");
  // The player left: the site is not 'handled', so the next window works it, and only then is it done.
  world.scene.sessions.clear();
  await work.run(args);
  assert.deepEqual(hacked, ["inst1", "inst1"]);
  assert.deepEqual(removed, [{ corporationID: CORP, folderName: "To Hack", siteKey: "to-hack:inst1" }]);
});

test("a member who leaves partway through a site, or a simulation that stops, ends the work at the next can", async () => {
  for (const why of ["left", "stopped"]) {
    let calls = 0;
    let active = true;
    let stopped = false;
    let world = null;
    const pace = async () => {
      calls += 1;
      await tick();
      // After the first can (yields: system, site, first can, second can).
      if (calls === 4) {
        if (why === "left") active = false;
        else stopped = true;
      }
      return true;
    };
    world = siteWorld({ cans: 3, pace });
    const work = createExploreWork({
      kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
      analyzerStats: () => analyzer,
      typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
      systemsInRange: () => [{ systemID: SYSTEM, jumps: 0 }],
      sitesIn: () => [{ siteKey: "a", instanceID: "inst1", systemID: SYSTEM, hackable: true }],
      exploreSites: world.sites,
      siteBookmarks: { bookmarkSite: () => ({ success: true, data: { existing: true } }) },
      memberActive: () => active,
      pace,
    });
    const result = await work.run({ ...KIT, member: { corporationID: CORP, characterID: OWNER, homeSystemID: SYSTEM }, windowMs: 3_600_000,
      shouldStop: () => stopped });
    assert.equal(result.worked, false, why);
    assert.equal(result.note, why === "left" ? "no longer a member" : "stopped");
    assert.equal(world.entities.get(1).st, 2, `${why}: the first can was hacked`);
    assert.equal(world.entities.get(2).st, 0, `${why}: the second was not touched`);
  }
});

// ---- the simulation's passes ----

function memoryRepo() {
  const tables = {};
  const walk = (table, pathArg, create) => {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) {
        if (!create) return { parent: null };
        node[segment] = {};
      }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  };
  return {
    read(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent ? { success: true, data: parent[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, pathArg, value) {
      const { parent, key } = walk(table, pathArg, true);
      parent[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      if (parent) delete parent[key];
      return { success: true };
    },
  };
}

const T0 = Date.UTC(2026, 9, 21, 12, 0, 0);

// Explorers on a simulation whose explore run is the test's: sim.work.explore(request).
function explorers(count, { pace } = {}) {
  const repo = memoryRepo();
  const store = createPlayerCorpMemberStore({ repo });
  const clock = { t: T0 };
  const work = { explore: () => ({ worked: true, note: "hacked a data site", systemID: SYSTEM }) };
  const calls = { explore: [] };
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const actorNumber = 9000001 + i;
    const characterID = OWNER + i;
    store.saveMember({
      characterID, actorNumber, corporationID: CORP, careerRole: "explorer", tier: "rookie", state: "active",
      homeStationID: 60003760, homeSystemID: SYSTEM,
      hangar: [{ hullID: `h-${i}`, typeID: 605, name: "Heron", source: "purchased" }], activeHullID: `h-${i}`,
      movement: null, pilot: { characterName: `Explorer ${i}` },
    });
    ids.push(characterID);
  }
  const simulation = createSimulation({
    store,
    members: {
      settleMember: () => ({ success: true }),
      getMemberActor: () => ({ pilotSkills: [] }),
      reviewShip: () => Promise.resolve({ success: false }),
    },
    ladders: { getLadder: () => [], listCareers: () => ["explorer"] },
    idleMining: { plan: () => ({ success: false, errorMsg: "none" }), commit: () => ({ success: true, data: { ore: [] } }) },
    oreMarket: {},
    wallets: createMemberWallets({ store, now: () => clock.t }),
    corpWallet: { getBalance: () => 1e12, adjust: async () => ({ success: true }) },
    treasury: createTreasury({ store, now: () => clock.t }),
    getCorporationRecord: (corporationID) => ({ corporationID, isNPC: false, taxRate: 0.1, ceoID: 1 }),
    DeadlineQueue,
    createRandom,
    exploreWork: { run: (asked) => { calls.explore.push(asked); return work.explore(asked); } },
    ...(pace ? { pace } : {}),
    now: () => clock.t,
    setTimer: () => ({ fake: true }),
    clearTimer: () => {},
  });
  simulation.start();
  return { simulation, store, clock, work, calls, ids, row: (id) => store.getSimulation(id) };
}

test("a pass yields between members, never runs beside another pass, and settles what one straight pass settles", async () => {
  const run = async (pace) => {
    const sim = explorers(3, { pace });
    let running = 0;
    let most = 0;
    sim.work.explore = async () => {
      running += 1;
      most = Math.max(most, running);
      await tick();
      running -= 1;
      return { worked: true, note: "hacked a data site", systemID: SYSTEM };
    };
    // Every member has a window or more due.
    sim.clock.t += 3 * 60 * 60 * 1000;
    const first = sim.simulation.kick();
    const second = sim.simulation.kick(); // a timer or a track while the pass is out
    assert.equal(second, first, "a second caller gets the running pass");
    await first;
    return { most, passes: sim.simulation.stats().passes, serials: sim.ids.map((id) => sim.row(id).serial), windows: sim.calls.explore.length };
  };
  const pace = alwaysYield();
  const sliced = await run(pace);
  const straight = await run(async () => false);
  assert.equal(sliced.most, 1, "one member's turn at a time");
  assert.ok(pace.count() >= 3, "the pass yielded between members");
  assert.equal(sliced.passes, 1);
  assert.ok(sliced.serials.every((serial) => serial >= 2), "every member settled a window");
  assert.deepEqual(sliced, { ...straight, most: 1 });
});

test("a member removed while its explore run yields closes no window", async () => {
  const sim = explorers(1, { pace: alwaysYield() });
  const [id] = sim.ids;
  sim.clock.t += 60 * 60 * 1000;
  sim.work.explore = async () => {
    await tick();
    // Kicked by a CEO meanwhile.
    sim.store.saveMember({ ...sim.store.getMember(id), state: "departed" });
    return { worked: true, note: "hacked a data site", systemID: SYSTEM };
  };
  const before = JSON.parse(JSON.stringify(sim.row(id) || null));
  await sim.simulation.kick();
  assert.equal(sim.calls.explore.length, 1, "its window was being worked");
  assert.deepEqual(JSON.parse(JSON.stringify(sim.row(id) || null)), before, "its row is left as it was");
});

// ---- the member service's boot pass ----

const { createPlayerCorpMemberService } = require(path.join(corp, "playerCorpMemberService"));
const OLD_HQ = { stationID: 60000001, solarSystemID: 30000001 };
const FAR = { stationID: 60000009, solarSystemID: 30000009 };

// A member service over an in-memory store; pace(phase) is the test's, and
// setTimer queues timers that the test's pace runs (as the event loop would
// during a yield).
function bootWorld(pace) {
  const rows = new Map();
  const state = { clock: 9000, timers: [] };
  const copy = (row) => JSON.parse(JSON.stringify(row));
  const store = {
    listMembers: ({ corporationID } = {}) => [...rows.values()].filter((row) => !corporationID || row.corporationID === corporationID).map(copy),
    getMember: (id) => (rows.has(id) ? copy(rows.get(id)) : null),
    saveMember: (row) => { rows.set(row.characterID, copy(row)); return { success: true }; },
  };
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: { syncActorChanges: () => ({ pilots: [] }), syncActors: () => ({ pilots: [] }), prepareActorIdentities: () => [], getPilotRecord: () => null, removePilots() {} },
    chatRuntime: { upsertSyntheticCorporationMembers() {}, syncSyntheticCorporationMembers() {}, removeSyntheticPilotMembers() {} },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: OWNER - 1, stationID: OLD_HQ.stationID } : null),
    getStationByID: (id) => ({ [OLD_HQ.stationID]: { ...OLD_HQ, stationName: "Old" }, [FAR.stationID]: { ...FAR, stationName: "Far" } })[id] || null,
    sourceID: "test",
    ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}), seedSkills: () => ({}) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    queue: () => null,
    defer: () => {},
    DeadlineQueue,
    now: () => state.clock,
    setTimer: (fn) => { state.timers.push(fn); return {}; },
    clearTimer: () => {},
    pace: (...args) => pace(state, rows, ...args),
  });
  const base = { corporationID: CORP, careerRole: "combat", state: "active", pilot: { characterName: "P" }, hangar: [] };
  const add = (characterID, extra = {}) => rows.set(characterID, { ...base, characterID, actorNumber: characterID - OWNER + 1,
    homeStationID: OLD_HQ.stationID, homeSystemID: OLD_HQ.solarSystemID, ...extra });
  return { service, rows, state, add };
}

const OVERDUE = { kind: "relocating", fromStationID: FAR.stationID, fromSystemID: FAR.solarSystemID, toStationID: OLD_HQ.stationID,
  toSystemID: OLD_HQ.solarSystemID, startedAtMs: 1, arrivesAtMs: 5000, relocate: true };

test("an arrival overdue at boot lands once, and no boot-pass save puts the member back on the road", async () => {
  // Every yield runs the timers that fell due, as the event loop would.
  const world = bootWorld(async (state) => { await tick(); for (const fn of state.timers.splice(0)) fn(); return true; });
  world.add(OWNER, { homeStationID: FAR.stationID, homeSystemID: FAR.solarSystemID, movement: OVERDUE });
  world.add(OWNER + 1);
  const started = await world.service.start();
  assert.equal(world.rows.get(OWNER).movement ?? null, null, "arrived");
  assert.equal(world.rows.get(OWNER).homeStationID, OLD_HQ.stationID);
  assert.equal(started.data.landedCount, 1);
});

test("a row written while the boot pass saves keeps that write; the pass adds only the identity", async () => {
  let calls = 0;
  const world = bootWorld(async (state, rows) => {
    calls += 1;
    await tick();
    // The second member's row changes at the save loop's first yield (calls 1-2: the read loop).
    if (calls === 3) rows.set(OWNER + 1, { ...rows.get(OWNER + 1), marker: "written meanwhile", pilot: { characterName: "Old" } });
    return true;
  });
  world.add(OWNER);
  world.add(OWNER + 1);
  const started = await world.service.start();
  assert.equal(started.data.identityWriteFailures, 0);
  const row = world.rows.get(OWNER + 1);
  assert.equal(row.marker, "written meanwhile", "the write made during the yield stands");
  assert.notEqual(row.pilot.characterName, "Old", "the published identity is saved onto it");
});

test("after any yield the boot pass reads each later member again, not only at the yield", async () => {
  let calls = 0;
  // One yield, before the first member; the second member moves meanwhile.
  const world = bootWorld(async (state, rows) => {
    calls += 1;
    if (calls !== 1) return false;
    await tick();
    rows.set(OWNER + 1, { ...rows.get(OWNER + 1), homeStationID: FAR.stationID, homeSystemID: FAR.solarSystemID, marker: "moved" });
    return true;
  });
  world.add(OWNER);
  world.add(OWNER + 1);
  await world.service.start();
  assert.equal(world.rows.get(OWNER + 1).marker, "moved", "the save was built from the row read after the yield");
});

// ---- the service's exec ----

test("exec answers at once with the state starting, and a start that fails rejects and leaves the state failed", async () => {
  const server = require(path.join(corp, "server"));
  // The wiring's start, and the engine module probe that follows it (it loads
  // every engine module), stand in for the real ones.
  let fail = null;
  const stand = {
    wiring: { start: () => new Promise((resolve, reject) => { fail = reject; }) },
    runtimeAccess: { probe: () => [] },
  };
  const saved = {};
  for (const [name, exports] of Object.entries(stand)) {
    const file = require.resolve(path.join(corp, name));
    saved[file] = require.cache[file];
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  }
  try {
    const running = server.exec({});
    assert.equal(server.getState(), "starting");
    fail(new Error("boot pass failed"));
    await assert.rejects(running, /boot pass failed/);
    assert.equal(server.getState(), "failed");
  } finally {
    for (const [file, module] of Object.entries(saved)) {
      if (module) require.cache[file] = module;
      else delete require.cache[file];
    }
  }
});

test("a simulation stopped while an explore run yields closes no window, and the run is told to stop", async () => {
  const sim = explorers(1, { pace: alwaysYield() });
  const [id] = sim.ids;
  sim.clock.t += 60 * 60 * 1000;
  let toldToStop = null;
  sim.work.explore = async (asked) => {
    await tick();
    sim.simulation.stop();
    toldToStop = asked.shouldStop();
    return { worked: false, note: "stopped" };
  };
  const before = JSON.parse(JSON.stringify(sim.row(id) || null));
  await sim.simulation.kick();
  assert.equal(toldToStop, true);
  assert.deepEqual(JSON.parse(JSON.stringify(sim.row(id) || null)), before, "the window settles again after the next start");
});

test("a stop and a start while a pass yields leave that one pass: no member is worked twice at once, and it settles what a straight pass settles", async () => {
  const run = async (restart) => {
    const sim = explorers(3, { pace: alwaysYield() });
    let running = 0;
    let most = 0;
    let restarted = false;
    sim.work.explore = async () => {
      running += 1;
      most = Math.max(most, running);
      await tick();
      if (restart && !restarted) {
        restarted = true;
        // A stop and a start while the first member's run yields: start tracks
        // every member again, the one in flight too, and kicks a pass.
        sim.simulation.stop();
        sim.simulation.start();
      }
      await tick();
      running -= 1;
      return { worked: true, note: "hacked a data site", systemID: SYSTEM };
    };
    sim.clock.t += 3 * 60 * 60 * 1000;
    await sim.simulation.kick();
    // A second pass started beside the first would have shown by now.
    for (let i = 0; i < 50; i += 1) await tick();
    return { most, passes: sim.simulation.stats().passes, serials: sim.ids.map((id) => sim.row(id).serial), windows: sim.calls.explore.length };
  };
  const straight = await run(false);
  const restarted = await run(true);
  assert.equal(restarted.most, 1, "the member in flight is not worked again beside its own turn");
  assert.equal(restarted.passes, 1, "start's kick joined the running pass");
  assert.deepEqual(restarted, straight);
});
