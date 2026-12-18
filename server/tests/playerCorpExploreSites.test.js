"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert");
const { createExploreSites } = require("../src/_secondary/playerCorporations/explore/exploreSites");
const { createExploreWork } = require("../src/_secondary/playerCorporations/explore/exploreWork");

function world({ outcomes = ["won"], cans = 2, empty = [], materialize = () => ({ success: true }) } = {}) {
  const entities = new Map();
  for (let i = 1; i <= cans; i += 1) {
    entities.set(i, { itemID: i, dungeonSiteInstanceID: "inst1", dungeonMaterializedContainer: true,
      dungeonSiteContentAnalyzer: "data", dungeonSiteContentHackingDifficulty: 2, st: 0, fails: 0 });
  }
  const scene = { dynamicEntities: entities, staticEntitiesByID: new Map(), sessions: new Map() };
  const log = { deposited: [], near: [], completed: 0, destroyed: [] };
  const queue = outcomes.slice();
  const cst = {
    HACKED: 2,
    isHackable: () => true,
    getState: (e) => e.st,
    isDestroyed: (e) => Boolean(e.gone),
    canAttempt: (e) => e.st === 0 && !e.gone,
    setTransientState: (e, state) => { e.st = state; },
    commitOutcome: (e, { outcome }) => {
      if (outcome === "won") return { success: true };
      e.fails += 1;
      return { success: true, failureCount: e.fails, state: 0, destroyed: e.fails >= 2 };
    },
  };
  const siteService = {
    ensureSiteContentsMaterialized: (...args) => materialize(...args),
    destroyMaterializedContentEntity: (sc, e) => { e.gone = true; log.destroyed.push(e.itemID); return { success: true }; },
    maybeCompleteMaterializedDataRelicSiteForContainerID: () => { log.completed += 1; return { completed: true }; },
  };
  const sites = createExploreSites({
    engine: { create: (o) => ({ ...o }) },
    cst, hms: { retryPendingSuccessEffects() {}, retryPendingFailureEffects() {} }, siteService,
    itemStore: { listContainerItems: (_, canID) => (empty.includes(canID) ? [] : [{ itemID: canID * 10, typeID: 99, quantity: 3 }]) },
    ensureScene: () => scene,
    getScene: () => scene,
    depositLoot: (r) => { log.deposited.push(r.idempotencyKey); log.near.push(r.nearSystemID); return { success: true }; },
    solve: () => ({ outcome: queue.shift() || "won" }),
  });
  return { sites, log, scene };
}
const analyzer = { coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 };

test("a won site is looted into the corp hangar and completes", async () => {
  const { sites, log } = world();
  const r = await sites.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: "inst1", analyzer });
  assert.ok(r.success);
  assert.deepEqual(r.data.cans.map((c) => c.outcome), ["hacked", "hacked"]);
  assert.equal(log.deposited.length, 2);
  assert.equal(r.data.completed, true);
});

test("loot goes to the office closest to the site's system", async () => {
  const { sites, log } = world();
  await sites.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: "inst1", analyzer });
  assert.deepEqual(log.near, [3, 3]);
});

test("two losses destroy a can and it is not looted", async () => {
  const { sites, log } = world({ outcomes: ["lost", "lost", "won"], cans: 2 });
  const r = await sites.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: "inst1", analyzer });
  assert.deepEqual(r.data.cans.map((c) => c.outcome), ["destroyed", "hacked"]);
  assert.deepEqual(log.destroyed, [1]);
  assert.equal(log.deposited.length, 1);
});

test("a player in the system refuses the site", async () => {
  const { sites } = world();
  const busy = createExploreSites({
    engine: {}, cst: {}, hms: {}, siteService: {}, itemStore: {}, ensureScene() {}, depositLoot() {},
    getScene: () => ({ sessions: new Map([[1, {}]]) }),
  });
  assert.equal((await busy.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: "i", analyzer })).errorMsg, "EXPLORE_PLAYER_IN_SYSTEM");
  assert.ok(sites);
});

test("explorer work hacks sites in range, nearest first, and bookmarks combat sites", async () => {
  const { sites } = world();
  const bookmarked = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: 3, jumps: 0 }],
    sitesIn: () => [
      { siteKey: "a", instanceID: "inst1", systemID: 3, hackable: true, name: "Data site" },
      { siteKey: "c", instanceID: "x", systemID: 3, combat: true, name: "Combat site" },
    ],
    exploreSites: sites,
    siteBookmarks: { bookmarkSite: (r) => { bookmarked.push(r.site.siteKey); return { success: true, data: { existing: false } }; } },
  });
  const r = await work.run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs: 3_600_000 });
  assert.ok(r.worked, r.note);
  assert.match(r.note, /hacked Data site/);
  assert.deepEqual(bookmarked, ["c"]);
});

test("explorer without an analyzer does nothing", async () => {
  const { sites } = world();
  const work = createExploreWork({
    kitOf: () => ({ launcherTypeID: 100 }), analyzerStats: () => null, typeAttributes: () => ({}),
    systemsInRange: () => [], sitesIn: () => [], exploreSites: sites, siteBookmarks: {},
  });
  assert.equal((await work.run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 100 }] }, member: { corporationID: 1, characterID: 2 } })).worked, false);
});

test("the completion check names the site even when the last can was destroyed", async () => {
  let options = null;
  const entities = new Map([[1, { itemID: 1, dungeonSiteInstanceID: 42, dungeonMaterializedContainer: true, dungeonSiteContentAnalyzer: "data", st: 0, fails: 0 }]]);
  const scene = { dynamicEntities: entities, staticEntitiesByID: new Map() };
  const queue = ["lost", "lost"];
  const probe = createExploreSites({
    engine: { create: (o) => o },
    cst: {
      HACKED: 2, isHackable: () => true, getState: (e) => e.st, isDestroyed: (e) => Boolean(e.gone),
      canAttempt: (e) => !e.gone, setTransientState() {},
      commitOutcome: (e) => { e.fails += 1; return { success: true, failureCount: e.fails, state: 0, destroyed: e.fails >= 2 }; },
    },
    hms: { retryPendingSuccessEffects() {}, retryPendingFailureEffects() {} },
    siteService: {
      ensureSiteContentsMaterialized: () => ({ success: true }),
      destroyMaterializedContentEntity: (sc, e) => { e.gone = true; entities.delete(e.itemID); return { success: true }; },
      maybeCompleteMaterializedDataRelicSiteForContainerID: (sc, id, opts) => { options = opts; return { completed: true }; },
    },
    itemStore: { listContainerItems: () => [] },
    ensureScene: () => scene,
    depositLoot: () => ({ success: true }),
    solve: () => ({ outcome: queue.shift() }),
  });
  const r = await probe.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: 42, analyzer });
  assert.deepEqual(r.data.cans.map((c) => c.outcome), ["destroyed"]);
  assert.equal(options.instanceID, 42);
});

test("can difficulty is read the way eve.js's analyzer reads it", async () => {
  const { canDifficulty } = require("../src/_secondary/playerCorporations/explore/exploreSites");
  assert.equal(canDifficulty({ dungeonSiteContentHackingDifficulty: "3" }), 3);
  assert.equal(canDifficulty({ dungeonSiteContentHackingDifficulty: "hard" }), 4);
  assert.equal(canDifficulty({ dungeonSiteContentHackingDifficulty: 9 }), 5);
  assert.equal(canDifficulty({ dungeonSiteContentHackingDifficulty: null, typeID: 7 }, () => ({ 1919: 2 })), 2);
  assert.equal(canDifficulty({ dungeonSiteContentHackingDifficulty: null }), 1);
});

function workWith({ sitesIn, systems = [{ systemID: 3, jumps: 0 }], hackSite, bookmarkSite, windowMs = 3_600_000 }) {
  return createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => systems,
    sitesIn,
    exploreSites: { hackSite },
    siteBookmarks: { bookmarkSite },
  }).run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs, spread: 1 });
}

test("combat sites already bookmarked do not use up the window's bookmarks", async () => {
  const already = new Set(["c1", "c2", "c3", "c4"]);
  const made = [];
  const r = await workWith({
    sitesIn: () => ["c1", "c2", "c3", "c4", "c5"].map((key) => ({ siteKey: key, systemID: 3, combat: true, position: {} })),
    hackSite: () => ({ success: false, errorMsg: "x" }),
    bookmarkSite: ({ site }) => {
      if (already.has(site.siteKey)) return { success: true, data: { existing: true } };
      made.push(site.siteKey);
      return { success: true, data: { existing: false } };
    },
  });
  assert.ok(r.worked);
  assert.deepEqual(made, ["c5"]);
});

test("members spread over equally near sites but never skip a nearer one", async () => {
  const tried = [];
  await workWith({
    systems: [{ systemID: 3, jumps: 0 }, { systemID: 4, jumps: 1 }],
    sitesIn: (systemID) => (systemID === 3 ? ["a", "b"] : ["c", "d", "e"]).map((key) => ({ siteKey: key, instanceID: key, systemID, hackable: true })),
    hackSite: ({ instanceID }) => { tried.push(instanceID); return { success: true, data: { cans: [{ outcome: "hacked", attempts: 1 }], loot: [], completed: false } }; },
    bookmarkSite: () => ({ success: true, data: { existing: true } }),
  });
  assert.deepEqual(tried.slice(0, 2), ["b", "a"]);
});

test("a site with nothing left to do is not counted as hacked", async () => {
  const r = await workWith({
    sitesIn: () => [{ siteKey: "a", instanceID: "a", systemID: 3, hackable: true }],
    hackSite: () => ({ success: true, data: { cans: [{ outcome: "hacked", attempts: 0 }], loot: [], completed: false } }),
    bookmarkSite: () => ({ success: true, data: { existing: true } }),
  });
  assert.equal(r.worked, false);
  assert.equal(r.note, "no site in range had work left");
});

test("To Hack bookmarks are worked first and only once", async () => {
  const { sites } = world();
  const hacked = [];
  const removed = [];
  const spy = { ...sites, hackSite: (request) => { hacked.push(request.instanceID); return sites.hackSite(request); } };
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: 3, jumps: 0 }],
    sitesIn: () => [{ siteKey: "a", instanceID: "inst2", systemID: 3, hackable: true, name: "Near" }],
    exploreSites: spy,
    siteBookmarks: {
      bookmarkSite: () => ({ success: true, data: {} }),
      removeSite: (request) => { removed.push(request); return { success: true }; },
      list: () => [{ locationID: 9, memo: "Cans", metadata: { playerCorp: { instanceID: "inst1", siteKey: "to-hack:inst1" } } }],
    },
  });
  const args = { hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs: 3_600_000 };
  await work.run(args);
  assert.deepEqual(hacked, ["inst1", "inst2"]);
  await work.run(args);
  // the same hand-off is not walked again; the nearby site is looked at as usual
  assert.deepEqual(hacked.slice(2), ["inst2"]);
  // its To Hack bookmark is deleted once the cans are done
  assert.deepEqual(removed, [{ corporationID: 1, folderName: "To Hack", siteKey: "to-hack:inst1" }]);
});

test("a combat site waiting in To Hack is not filed into Combat Sites again", async () => {
  const { sites } = world();
  const filed = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: 3, jumps: 0 }],
    sitesIn: () => [
      { siteKey: "s1", instanceID: "inst1", systemID: 3, combat: true, name: "Cleared" },
      { siteKey: "s2", instanceID: "inst9", systemID: 3, combat: true, name: "Fresh" },
    ],
    exploreSites: { ...sites, hackSite: () => ({ success: false, errorMsg: "EXPLORE_PLAYER_IN_SYSTEM" }) },
    siteBookmarks: {
      bookmarkSite: (request) => { filed.push(request.site.siteKey); return { success: true, data: { existing: false } }; },
      list: () => [{ locationID: 3, memo: "Cans", metadata: { playerCorp: { instanceID: "inst1", siteKey: "to-hack:inst1" } } }],
    },
  });
  await work.run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs: 3_600_000 });
  assert.deepEqual(filed, ["s2"]);
});

test("unfinishedCans counts cans still to hack or still holding loot", async () => {
  const { sites, scene } = world({ cans: 4, empty: [3] });
  scene.dynamicEntities.get(2).st = 2; // hacked, loot still inside
  scene.dynamicEntities.get(3).st = 2; // hacked and emptied
  scene.dynamicEntities.get(4).gone = true; // destroyed
  assert.equal(sites.unfinishedCans(scene, "inst1"), 2);
  assert.equal(sites.unfinishedCans(scene, "other"), 0);
});

test("a To Hack bookmark whose site eve.js no longer has is deleted", async () => {
  const { sites } = world();
  const removed = [];
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: 3, jumps: 0 }],
    sitesIn: () => [],
    exploreSites: { ...sites, hackSite: () => ({ success: false, errorMsg: "INSTANCE_NOT_FOUND" }) },
    siteBookmarks: {
      bookmarkSite: () => ({ success: true, data: {} }),
      removeSite: (request) => { removed.push(request); return { success: true }; },
      list: () => [{ locationID: 9, memo: "Gone", metadata: { playerCorp: { instanceID: "inst9", siteKey: "to-hack:inst9" } } }],
    },
  });
  await work.run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs: 3_600_000 });
  assert.deepEqual(removed, [{ corporationID: 1, folderName: "To Hack", siteKey: "to-hack:inst9" }]);
});

function runTwoSites(sites, warns) {
  const work = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: 3, jumps: 0 }],
    sitesIn: () => [
      { siteKey: "s1", instanceID: "bad", systemID: 3, hackable: true, name: "Site one" },
      { siteKey: "s2", instanceID: "inst1", systemID: 3, hackable: true, name: "Site two" },
    ],
    exploreSites: sites,
    siteBookmarks: { bookmarkSite: () => ({ success: true, data: { existing: false } }) },
    log: { warn: (m) => warns.push(m), info() {}, debug() {} },
  });
  return work.run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] }, member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs: 3_600_000 });
}

test("a site whose materialize throws FLUSH_ERROR fails alone; the run goes on to the next site", async () => {
  const { sites } = world({
    materialize: (sc, { instanceID }) => {
      if (instanceID === "bad") throw new Error("Dungeon runtime state mutation was not committed: FLUSH_ERROR");
      return { success: true };
    },
  });
  const direct = await sites.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: "bad", analyzer });
  assert.equal(direct.success, false);
  assert.match(direct.reason, /FLUSH_ERROR/);
  const warns = [];
  const r = await runTwoSites(sites, warns);
  assert.ok(r.worked, r.note);
  assert.match(r.note, /hacked Site two/);
  assert.ok(warns.some((m) => /s1/.test(m) && /FLUSH_ERROR/.test(m)), warns.join("|"));
});

test("a materialize that returns a failure (no throw) is reported as before", async () => {
  const { sites } = world({ materialize: () => ({ success: false, errorMsg: "NOPE" }) });
  const r = await sites.hackSite({ corporationID: 1, characterID: 2, systemID: 3, instanceID: "inst1", analyzer });
  assert.deepEqual(r, { success: false, errorMsg: "NOPE" });
});
