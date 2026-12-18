"use strict";

require("./helpers/testEnv")();

// Explorers find gas sites (ice and gas mining, step 3): with the window's
// time left after hacking they scan gas sites in range out (one scan time
// each), file them in the corp's Gas Sites folder, mark them scanned by the
// corporation in core, and delete bookmarks of sites core reports gone. The
// scan timer is core's when core has one.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createExploreWork } = require("../src/_secondary/playerCorporations/explore/exploreWork");
const { createScanTimer, scanTimeMs } = require("../src/_secondary/playerCorporations/explore/scanTime");
const { createSiteMining } = require("../src/_secondary/playerCorporations/mining/siteMining");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const HOME = 30000120;
const NEXT = 30000121;

// An in-memory corp folder set, per corporation (as playerCorporations/bookmarks/corpFolders
// files them: one bookmark per siteKey per folder).
function memoryBookmarks() {
  const byCorp = new Map();
  let nextID = 1;
  const folder = (corporationID, name) => {
    if (!byCorp.has(corporationID)) byCorp.set(corporationID, new Map());
    const folders = byCorp.get(corporationID);
    if (!folders.has(name)) folders.set(name, []);
    return folders.get(name);
  };
  return {
    filed: [],
    list: (corporationID, name) => folder(corporationID, name).slice(),
    bookmarkSite({ corporationID, characterID, folderName, site }) {
      const list = folder(corporationID, folderName);
      const existing = list.find((entry) => entry.metadata.playerCorp.siteKey === site.siteKey);
      if (existing) return { success: true, data: { bookmarkID: existing.bookmarkID, existing: true } };
      const bookmark = { bookmarkID: nextID++, locationID: site.systemID, memo: site.name, characterID,
        metadata: { playerCorp: { siteID: site.siteID || null, instanceID: site.instanceID || null, siteKey: site.siteKey } } };
      list.push(bookmark);
      this.filed.push([corporationID, folderName, site.siteKey]);
      return { success: true, data: { bookmarkID: bookmark.bookmarkID, existing: false } };
    },
    removeSite({ corporationID, folderName, siteKey }) {
      const list = folder(corporationID, folderName);
      const before = list.length;
      list.splice(0, list.length, ...list.filter((entry) => entry.metadata.playerCorp.siteKey !== String(siteKey)));
      return { success: true, data: { removed: before - list.length } };
    },
  };
}

function gasWorld() {
  const sites = new Map([
    ["g1", { siteID: "g1", systemID: HOME, family: "gas", active: true, name: "Sizeable Perimeter Reservoir", position: { x: 1, y: 2, z: 3 } }],
    ["g2", { siteID: "g2", systemID: NEXT, family: "gas", active: true, name: "Bountiful Frontier Reservoir", position: { x: 4, y: 5, z: 6 } }],
  ]);
  const marked = [];
  return {
    sites,
    marked,
    gasSitesIn: (systemID) => [...sites.values()].filter((site) => site.systemID === systemID && site.active),
    siteActive: (siteID) => (sites.has(siteID) ? sites.get(siteID).active : null),
    markScanned: (entry) => marked.push(entry),
  };
}

const SCAN_MS = 50_000; // 5 cycles of a 10 s launcher

function explorer({ bookmarks, world, scanTime, hackable = [] }) {
  return createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => ({ coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 }),
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: HOME, jumps: 0 }, { systemID: NEXT, jumps: 1 }],
    sitesIn: () => hackable,
    exploreSites: { hackSite: () => ({ success: true, data: { cans: [{ attempts: 1, outcome: "hacked" }], loot: [], completed: true } }) },
    siteBookmarks: bookmarks,
    gasSitesIn: world.gasSitesIn,
    siteActive: world.siteActive,
    markScanned: world.markScanned,
    ...(scanTime ? { scanTimeMs: scanTime } : {}),
  });
}

const rung = { modules: [{ typeID: 1 }, { typeID: 100 }] };
const member = (characterID, corporationID = CORP) => ({ corporationID, characterID, homeSystemID: HOME });

test("an explorer scans gas sites in range out, files them in Gas Sites and marks them scanned by the corp", async () => {
  const bookmarks = memoryBookmarks();
  const world = gasWorld();
  const work = explorer({ bookmarks, world });
  const result = await work.run({ member: member(2129000301), hull: { typeID: 5 }, rung, windowMs: 3_600_000 });
  assert.equal(result.worked, true);
  assert.equal(result.note, "bookmarked 2 gas sites");
  assert.deepEqual(bookmarks.filed, [[CORP, "Gas Sites", "g1"], [CORP, "Gas Sites", "g2"]]);
  const filed = bookmarks.list(CORP, "Gas Sites");
  assert.deepEqual(filed.map((entry) => [entry.locationID, entry.memo, entry.metadata.playerCorp.siteID]),
    [[HOME, "Sizeable Perimeter Reservoir", "g1"], [NEXT, "Bountiful Frontier Reservoir", "g2"]]);
  assert.deepEqual(world.marked, [
    { ownerID: CORP, siteID: "g1", systemID: HOME, family: "gas" },
    { ownerID: CORP, siteID: "g2", systemID: NEXT, family: "gas" },
  ]);
});

test("each gas site costs one scan time of the window left after hacking", async () => {
  const world = gasWorld();
  // Window for one scan only: the nearest site.
  const short = memoryBookmarks();
  await explorer({ bookmarks: short, world, scanTime: () => SCAN_MS }).run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  assert.deepEqual(short.list(CORP, "Gas Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["g1"]);
  // A hacked site takes scan time plus hacking: nothing left for gas.
  const busy = memoryBookmarks();
  const hackable = [{ siteKey: "d1", instanceID: "i1", systemID: HOME, hackable: true, name: "Data site" }];
  const result = await explorer({ bookmarks: busy, world, scanTime: () => SCAN_MS, hackable })
    .run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 60_000 + 10 });
  assert.match(result.note, /^hacked Data site/);
  assert.deepEqual(busy.list(CORP, "Gas Sites"), []);
  // A site already filed costs nothing: the next one is scanned instead.
  const again = memoryBookmarks();
  const work = explorer({ bookmarks: again, world, scanTime: () => SCAN_MS });
  await work.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  const second = await work.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  assert.equal(second.note, "bookmarked 1 gas site");
  assert.deepEqual(again.list(CORP, "Gas Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["g1", "g2"]);
  const third = await work.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  assert.equal(third.note, "no sites to scan out in range");
});

test("a Gas Sites bookmark whose site core reports gone is deleted; one core cannot find is kept", async () => {
  const bookmarks = memoryBookmarks();
  const world = gasWorld();
  const work = explorer({ bookmarks, world });
  await work.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: 3_600_000 });
  world.sites.get("g1").active = false;
  bookmarks.bookmarkSite({ corporationID: CORP, characterID: 1, folderName: "Gas Sites",
    site: { siteKey: "unknown", siteID: "unknown", systemID: HOME, position: { x: 0, y: 0, z: 0 }, name: "?" } });
  await work.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: 3_600_000 });
  assert.deepEqual(bookmarks.list(CORP, "Gas Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["g2", "unknown"]);
});

test("without core's gas calls an explorer works as before; a failing core leaves the window alone", async () => {
  const bookmarks = memoryBookmarks();
  const plain = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => ({ coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 }),
    typeAttributes: () => ({}), systemsInRange: () => [{ systemID: HOME, jumps: 0 }], sitesIn: () => [],
    exploreSites: { hackSite: () => ({ success: false }) }, siteBookmarks: bookmarks,
  });
  assert.equal((await plain.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: 3_600_000 })).note, "no sites to scan out in range");
  const warned = [];
  const broken = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => ({ coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 }),
    typeAttributes: () => ({}), systemsInRange: () => [{ systemID: HOME, jumps: 0 }], sitesIn: () => [],
    exploreSites: { hackSite: () => ({ success: false }) }, siteBookmarks: bookmarks,
    gasSitesIn: () => { throw new Error("core drifted"); },
    siteActive: () => { throw new Error("core drifted"); },
    log: { warn: (text) => warned.push(text), info() {} },
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await broken.run({ member: member(1), hull: { typeID: 5 }, rung, windowMs: 3_600_000 })).worked, false);
  }
  assert.equal(warned.length, 1);
});

test("the scan timer is core's when core has one, else the local one", async () => {
  const options = { launcherTypeID: 100, attrs: (id) => (id === 100 ? { 73: 10000 } : {}) };
  assert.equal(createScanTimer({ getCore: () => null }).scanTimeMs(options), scanTimeMs(options));
  assert.equal(createScanTimer({ getCore: () => null }).fromCore(), false);
  const seen = [];
  const core = { scan: { scanTime: { scanTimeMs: (opts) => { seen.push(opts); return 12_345; } } } };
  const timer = createScanTimer({ getCore: () => core });
  assert.equal(timer.fromCore(), true);
  assert.equal(timer.scanTimeMs(options), 12_345);
  assert.equal(seen[0], options);
  // A core timer that throws or answers nonsense: the local one, logged once.
  const warned = [];
  const bad = createScanTimer({ getCore: () => ({ scan: { scanTime: { scanTimeMs: () => NaN } } }), log: { warn: (text) => warned.push(text) } });
  assert.equal(bad.scanTimeMs(options), scanTimeMs(options));
  assert.equal(bad.scanTimeMs(options), scanTimeMs(options));
  assert.equal(warned.length, 1);
  assert.equal(createScanTimer({ getCore: () => { throw new Error("x"); } }).scanTimeMs(options), scanTimeMs(options));
});

test("two real players in one corp: explorers file for the corp, once, and the corp's gas miners all see it", async () => {
  const bookmarks = memoryBookmarks();
  const world = gasWorld();
  const work = explorer({ bookmarks, world, scanTime: () => SCAN_MS });
  // Two explorers of the corp (hired under different players) in one window each.
  await work.run({ member: member(2129000301), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  await work.run({ member: member(2129000302), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  assert.deepEqual(bookmarks.list(CORP, "Gas Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["g1", "g2"]);
  assert.deepEqual(world.marked.map((entry) => entry.ownerID), [CORP, CORP]);
  // Another corp's explorer files its own; nothing crosses over.
  await work.run({ member: member(2129000400, OTHER_CORP), hull: { typeID: 5 }, rung, windowMs: SCAN_MS + 1 });
  assert.deepEqual(bookmarks.list(OTHER_CORP, "Gas Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["g1"]);
  assert.equal(bookmarks.list(CORP, "Gas Sites").length, 2);
  // A gas miner of either player of the corp mines the corp's sites; another
  // corp's folder is its own.
  const core = {
    sites: { listIceFields: () => [], getSite: (siteID) => world.sites.get(siteID) || null },
    offGridMining: {
      sceneOccupied: () => false,
      buildYieldSnapshots: ({ resourceFamily }) => (resourceFamily === "gas" ? [{}] : []),
      holdCapacityM3: () => 5000,
      listMineables: ({ siteID }) => [{ entityID: siteID === "g1" ? 1 : 2, yieldTypeID: 25268, unitVolume: 10, remainingQuantity: 100, yieldKind: "gas" }],
      runCycles: ({ mineables }) => ({ cyclesRun: 1, allocations: [{ entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 25268, unitVolume: 10 }] }),
      commitBatch: () => ({ success: true, data: { results: [] } }),
    },
  };
  const mining = createSiteMining({
    getCore: () => core,
    systemsInRange: (home) => [{ systemID: home, jumps: 0 }, { systemID: home === HOME ? NEXT : HOME, jumps: 1 }],
    gasSites: (corporationID) => bookmarks.list(corporationID, "Gas Sites").map((entry) => ({ siteID: entry.metadata.playerCorp.siteID, systemID: entry.locationID, name: entry.memo })),
    removeGasSite: ({ corporationID, siteID }) => bookmarks.removeSite({ corporationID, folderName: "Gas Sites", siteKey: String(siteID) }),
  });
  const plan = (corporationID, spread) => mining.plan({ resourceFamily: "gas", corporationID, homeSystemID: HOME, shipTypeID: 1,
    modules: [{ typeID: 25266, quantity: 1 }], pilotSkills: [], windowMs: 1_200_000, spread, random: () => 0.5, nowMs: 1 });
  assert.equal(plan(CORP, 0).success, true);
  assert.equal(plan(CORP, 1).success, true);
  assert.equal(plan(OTHER_CORP, 0).data.siteID, "g1");
  // A site gone for one corp's miner drops that corp's bookmark only.
  world.sites.get("g1").active = false;
  plan(OTHER_CORP, 0);
  assert.deepEqual(bookmarks.list(OTHER_CORP, "Gas Sites"), []);
  assert.deepEqual(bookmarks.list(CORP, "Gas Sites").map((entry) => entry.metadata.playerCorp.siteKey), ["g1", "g2"]);
});
