"use strict";

require("./helpers/testEnv")();

// Corp miners work ore anomalies beside their belts (owner 2 Dec): a share of
// the ore windows (livingUniverseOreAnomalyMiningPercent, the same setting the
// NPC ore trips use) tries a usable ore anomaly first, and a window whose
// belts have nothing falls back to one. A chosen site is seeded to the
// persisted mining table before it is listed, exactly as the NPC picker seeds
// its anomaly; the site rule keeps defended sites, pirate home-backup
// deposits and living-universe:moon-ore fields out.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createIdleMining } = require("../src/_secondary/playerCorporations/playerCorpIdleMining");
const { createOreAnomalySites } = require("../src/_secondary/playerCorporations/mining/oreAnomalySites");
const { isUsableOreAnomaly } = require("../src/_secondary/oreAnomalyMining");

const ORE = 1230;
const MIN = 60 * 1000;
const SYSTEM = 1;
const BELT = 11;
const SITE = 700;

// A real cosmic ore anomaly as lowsecAnomalyResources.list returns one: an
// anchor with the tracker fields, rocks and the defenders flag.
function oreSite(siteID, extra = {}) {
  return {
    anchor: {
      itemID: siteID,
      signalTrackerAnomalySite: true,
      signalTrackerAnomalySiteFamily: "ore",
      signalTrackerSiteTemplateID: "dungeon:test:ore-anomaly",
    },
    instanceID: siteID + 1_000_000,
    defendersPresent: false,
    rocks: [{
      itemID: siteID + 500_000,
      yieldTypeID: ORE,
      yieldKind: "ore",
      unitVolume: 0.1,
      miningRemainingQuantity: 10_000,
      remainingQuantity: 10_000,
    }],
    ...extra,
  };
}

// A world with one system: beltOre[beltID] = rows of ore on that belt;
// rawSites = the lowsec/ore list the anomaly layer reads; percent = the share
// of windows that try an anomaly first. seedSite writes the site's rocks to
// the persisted table as lowsecAnomalyResources.seed does.
function buildWorld({ belts = [], beltOre = {}, rawSites = {}, percent = 100 } = {}) {
  const rows = { [SYSTEM]: {} };
  const counts = { listed: [], seeded: [], anomalyLists: 0 };
  let nextEntityID = 900_000;
  for (const [beltID, quantity] of Object.entries(beltOre)) {
    rows[SYSTEM][String(nextEntityID)] = {
      entityID: nextEntityID, beltID: Number(beltID), yieldKind: "ore",
      yieldTypeID: ORE, unitVolume: 0.1, remainingQuantity: Number(quantity),
    };
    nextEntityID += 1;
  }
  const offGrid = {
    buildOffGridYieldSnapshots: () => [{ miningAmountM3: 100 }],
    runOffGridMiningCycles: ({ mineables }) => ({
      cyclesRun: 1,
      stopReason: "elapsed",
      allocations: [{
        entityID: mineables[0].entityID, requestedQuantity: 5, transferredQuantity: 5,
        yieldTypeID: ORE, unitVolume: 0.1,
      }],
    }),
    listOffGridMineables: ({ systemID, beltID }) => {
      counts.listed.push(`${systemID}:${beltID}`);
      return Object.values(rows[systemID] || {})
        .filter((row) => row.beltID === beltID && row.remainingQuantity > 0);
    },
  };
  const miningState = {
    readPersistedSystemEntities: (systemID) => rows[systemID] || {},
    ensurePersistedAsteroidBaselines: () => ({ success: true, data: { seededCount: 0 } }),
    applyPersistedMiningBatch: (request) => ({
      success: true,
      data: { results: request.allocations.map((entry) => ({ entityID: entry.entityID, acceptedQuantity: entry.requestedQuantity })) },
    }),
  };
  const oreAnomalies = createOreAnomalySites({
    listSites: (systemID) => {
      counts.anomalyLists += 1;
      return rawSites[systemID] || [];
    },
    seedSite: (systemID, site) => {
      counts.seeded.push(`${systemID}:${site.anchor.itemID}`);
      for (const rock of site.rocks) {
        // lowsecAnomalyResources.seed writes the rock's itemID as entityID.
        rows[systemID][String(rock.itemID)] = {
          ...rock, entityID: rock.itemID, beltID: site.anchor.itemID, yieldKind: "ore",
          remainingQuantity: rock.miningRemainingQuantity ?? rock.remainingQuantity,
        };
      }
    },
    percent: () => percent,
    // Only the test's own marker stands in for pirateMiningSources.
    isHomeBackup: (site) => site.homeBackup === true,
  });
  const idle = createIdleMining({
    offGrid,
    miningState,
    belts: () => belts.map((beltID) => ({ itemID: Number(beltID) })),
    neighbours: () => [],
    getScene: () => null,
    skillMap: () => new Map(),
    holdCapacityM3: () => 5000,
    oreAnomalies,
  });
  return { idle, counts, rows };
}

const request = (extra = {}) => ({
  homeSystemID: SYSTEM,
  shipTypeID: 32880,
  modules: [{ typeID: 483, quantity: 1 }],
  windowMs: 60 * MIN,
  nowMs: 1_000_000,
  spread: 1,
  random: () => 0.5,
  ...extra,
});

test("R1 a window above the share mines the anomaly, not its ore-bearing belt; below it the belt stands", () => {
  const shared = buildWorld({ belts: [BELT], beltOre: { [BELT]: 5_000 }, rawSites: { [SYSTEM]: [oreSite(SITE)] }, percent: 100 });
  const planned = shared.idle.plan(request());
  assert.equal(planned.success, true, planned.errorMsg);
  assert.deepEqual(
    [planned.data.systemID, planned.data.beltID, planned.data.siteID, planned.data.anomalySite],
    [SYSTEM, SITE, SITE, true],
    "the anomaly site is the trip, its anchor ID the beltID its rocks carry",
  );
  assert.deepEqual(shared.counts.listed, [`${SYSTEM}:${SITE}`], "the belt was not even listed");

  const beltOnly = buildWorld({ belts: [BELT], beltOre: { [BELT]: 5_000 }, rawSites: { [SYSTEM]: [oreSite(SITE)] }, percent: 0 });
  const belt = beltOnly.idle.plan(request());
  assert.equal(belt.success, true, belt.errorMsg);
  assert.deepEqual([belt.data.systemID, belt.data.beltID, belt.data.siteID], [SYSTEM, BELT, undefined]);
  assert.equal(beltOnly.counts.anomalyLists, 0, "a below-the-share window does not read anomalies");
});

test("R2 a window whose belts have nothing falls back to the anomaly; share 0 keeps belts only", () => {
  // The belt exists but has no rows yet: the window looks at it and finds
  // nothing, then falls back to the anomaly. A watched window (onGridMs) keeps
  // its belt first, so the fallback is reached whatever the share draw does.
  const world = buildWorld({ belts: [BELT], rawSites: { [SYSTEM]: [oreSite(SITE)] }, percent: 50 });
  const planned = world.idle.plan(request({ onGridMs: 1, preferBeltID: BELT }));
  assert.equal(planned.success, true, planned.errorMsg);
  assert.deepEqual([planned.data.beltID, planned.data.anomalySite], [SITE, true]);
  assert.deepEqual(world.counts.listed, [`${SYSTEM}:${BELT}`, `${SYSTEM}:${SITE}`], "belt looked at first, then the site");

  const off = buildWorld({ belts: [BELT], rawSites: { [SYSTEM]: [oreSite(SITE)] }, percent: 0 });
  const refused = off.idle.plan(request());
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "NO_ORE_IN_RANGE", "share 0 is belts only, no anomaly fallback");
  assert.equal(off.counts.anomalyLists, 0);
});

test("R3 the chosen site is seeded before it is listed, and its rocks reach the hold on commit", () => {
  const world = buildWorld({ rawSites: { [SYSTEM]: [oreSite(SITE)] }, percent: 100 });
  const planned = world.idle.plan(request());
  assert.equal(planned.success, true, planned.errorMsg);
  assert.deepEqual(world.counts.seeded, [`${SYSTEM}:${SITE}`], "one seed of the chosen site");
  assert.deepEqual(world.counts.listed, [`${SYSTEM}:${SITE}`], "listed only after the seed wrote its rocks");
  assert.deepEqual(planned.data.allocations.map((entry) => entry.entityID), [SITE + 500_000]);
  const committed = world.idle.commit({ ...planned.data, key: "anomaly-row", characterID: 42 }, 1_000_000);
  assert.equal(committed.success, true);
  assert.deepEqual(committed.data.ore, [{ typeID: ORE, quantity: 5 }]);
});

test("R4 the site rule keeps only usable ore anomalies: rats, home-backup deposits and moon fields are dropped", () => {
  const sites = [
    oreSite(101),
    oreSite(102, { defendersPresent: true }),
    oreSite(103, { homeBackup: true }),
    oreSite(104, { anchor: { ...oreSite(104).anchor, signalTrackerSiteTemplateID: "living-universe:moon-ore:test" } }),
    oreSite(105, { anchor: { ...oreSite(105).anchor, signalTrackerAnomalySite: false } }),
  ];
  const layer = createOreAnomalySites({
    listSites: () => sites,
    seedSite: () => {},
    isUsable: isUsableOreAnomaly,
    isHomeBackup: (site) => site.homeBackup === true,
    percent: () => 250,
  });
  assert.deepEqual(layer.list(SYSTEM).map((entry) => entry.siteID), [101]);
  assert.equal(layer.percent(), 100, "a share above 100 is clamped");
});
