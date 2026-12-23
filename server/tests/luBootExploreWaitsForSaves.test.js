"use strict";

// LU 102 boot fix (EXP-1): a corp explorer starts no site while the save queue is deep or old, because the
// site's own save would give up after 5 s. A save that only timed out is reported as pending, not failed.

require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");

const { createExploreSites } = require("../src/_secondary/playerCorporations/explore/exploreSites");
const { createExploreWork } = require("../src/_secondary/playerCorporations/explore/exploreWork");

const MB = 1024 * 1024;
const queue = (backlogBytes, oldestBatchAgeMs) => () => ({ direct: { backlogBytes }, oldestBatchAgeMs });
const analyzer = { coherence: 70, strength: 20, slots: 3, accessBonusPercent: 0 };
const site = (siteKey, extra) => ({ siteKey, instanceID: siteKey, systemID: 3, name: `Site ${siteKey}`, ...extra });
const done = () => ({ success: true, data: { cans: [{ attempts: 1, outcome: "hacked" }], loot: [], completed: true } });

function work({ exploreSites, sites = [site("a", { hackable: true })], lines = [], filed = [], ...deps }) {
  const worker = createExploreWork({
    kitOf: () => ({ analyzerTypeID: 1, launcherTypeID: 100 }),
    analyzerStats: () => analyzer,
    typeAttributes: (id) => (id === 100 ? { 73: 10000 } : {}),
    systemsInRange: () => [{ systemID: 3, jumps: 0 }],
    sitesIn: () => sites,
    exploreSites,
    siteBookmarks: { bookmarkSite: (request) => { filed.push([request.folderName, request.site.siteKey || request.site.siteID]); return { success: true, data: { existing: false } }; } },
    log: { info: (line) => lines.push(["info", line]), warn: (line) => lines.push(["warn", line]) },
    ...deps,
  });
  return () => worker.run({ hull: { typeID: 5 }, rung: { modules: [{ typeID: 1 }, { typeID: 100 }] },
    member: { corporationID: 1, characterID: 2, homeSystemID: 3 }, windowMs: 3_600_000 });
}
function counting() {
  const calls = [];
  return { calls, hackSite: async ({ instanceID }) => { calls.push(instanceID); return done(); } };
}

for (const [name, counters] of [["121 MB of saves are waiting", queue(121 * MB, 471)], ["a 1.8 MB save has waited 2.3 s", queue(1.8 * MB, 2332)]]) {
  test(`no site is started while ${name}`, async () => {
    const sites = counting();
    const result = await work({ exploreSites: sites, persistenceCounters: counters })();
    assert.deepEqual(sites.calls, []);
    assert.deepEqual(result, { worked: false, note: "waiting for saves" });
  });
}

test("with an empty save queue, or no queue reading at all, the site is hacked", async () => {
  for (const deps of [{ persistenceCounters: queue(0, 0) }, {}]) {
    const sites = counting();
    const result = await work({ exploreSites: sites, ...deps })();
    assert.deepEqual(sites.calls, ["a"]);
    assert.match(result.note, /^hacked Site a in 3/);
    assert.doesNotMatch(result.note, /waiting/);
  }
});

test("saves falling behind partway keep the finished site's note and still file combat and gas bookmarks", async () => {
  const sites = counting(), filed = [];
  const result = await work({
    exploreSites: sites, filed,
    sites: [site("a", { hackable: true }), site("b", { hackable: true }), site("c", { combat: true })],
    gasSitesIn: () => [{ siteID: "g", systemID: 3, name: "Gas" }],
    persistenceCounters: () => queue(sites.calls.length ? 121 * MB : 0, 0)(),
  })();
  assert.deepEqual(sites.calls, ["a"]);
  assert.equal(result.worked, true);
  assert.equal(result.systemID, 3);
  assert.match(result.note, /^hacked Site a in 3.*; bookmarked 1 combat site; bookmarked 1 gas site; waiting for saves$/);
  assert.deepEqual(filed, [["Combat Sites", "c"], ["Gas Sites", "g"]]);
});

// The real exploreSites over a site service that, as eve.js does, saves a site's layout once and reads it after.
function siteWorld(failure) {
  const state = { layoutSaved: false, durableSaves: 0 };
  const entity = { itemID: 1, dungeonSiteInstanceID: "a", dungeonMaterializedContainer: true, dungeonSiteContentAnalyzer: "data" };
  const scene = { dynamicEntities: new Map([[1, entity]]), staticEntitiesByID: new Map(), sessions: new Map() };
  const sites = createExploreSites({
    engine: { create: (o) => o },
    cst: { HACKED: 2, isHackable: () => true, getState: () => 0, isDestroyed: () => false, canAttempt: () => true,
      setTransientState() {}, commitOutcome: () => ({ success: true }) },
    hms: { retryPendingSuccessEffects() {}, retryPendingFailureEffects() {} },
    siteService: {
      ensureSiteContentsMaterialized: () => {
        if (!state.layoutSaved) {
          state.durableSaves += 1;
          // A timed-out fence keeps the value (the batch commits later); a real failure rolls it back.
          state.layoutSaved = failure.reason === "timedOut";
          const error = new Error("Dungeon runtime state mutation was not committed: FLUSH_ERROR");
          error.persistenceResult = { success: false, rollback: failure };
          throw error;
        }
        return { success: true };
      },
      maybeCompleteMaterializedDataRelicSiteForContainerID: () => ({ completed: true }),
    },
    itemStore: { listContainerItems: () => [] },
    ensureScene: () => scene,
    getScene: () => scene,
    depositLoot: () => ({ success: true }),
    solve: () => ({ outcome: "won" }),
  });
  return { sites, state };
}

test("a timed-out site save is logged as pending; the next run hacks the site without saving again", async () => {
  const { sites, state } = siteWorld({ success: true, skipped: true, reason: "timedOut" });
  const lines = [];
  const run = work({ exploreSites: sites, lines });
  assert.equal((await run()).worked, false);
  assert.deepEqual(lines.map(([level]) => level), ["info"]);
  assert.match(lines[0][1], /^\[ExploreWork\] a: its save is still pending/);
  assert.match((await run()).note, /^hacked Site a in 3: 1 of 1 cans/);
  assert.equal(state.durableSaves, 1);
});

test("a real site write error stays a warning", async () => {
  const { sites } = siteWorld({ success: true, durable: true });
  const lines = [];
  await work({ exploreSites: sites, lines })();
  assert.deepEqual(lines.map(([level]) => level), ["warn"]);
  assert.match(lines[0][1], /^\[ExploreWork\] a: EXPLORE_MATERIALIZE_FAILED/);
});

test("the persistence counters carry the age of the oldest waiting batch", (t) => {
  const worker = require("../src/gameStore/persistenceWorker");
  const store = require("../src/gameStore");
  t.mock.method(worker, "saveQueueNow", () => ({ depth: 1, bytes: 10, oldestAgeMs: 2332 }));
  assert.equal(store.getPersistenceCounters().oldestBatchAgeMs, 2332);
});

test("wiring gives the corp explorers the save-queue reading", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.match(source, /^\s*persistenceCounters: gameStore\?\.getPersistenceCounters \? \(\) => gameStore\.getPersistenceCounters\(\) : null,\r?$/m);
});
