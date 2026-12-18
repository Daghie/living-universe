"use strict";

// A hired mining crew can be sent to an ore anomaly by its site ID, the same as
// to a belt, and moves on to another free site in the system once the anomaly
// is mined out or gone.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const hirelingDir = path.join(__dirname, "..", "src", "services", "industrialHirelings");
const { createIndustrialMiningSiteCatalog, ORE_ANOMALY_SITE_TYPE } = require(path.join(hirelingDir, "industrialHirelingSites"));
const { createIndustrialHirelingRuntime } = require(path.join(hirelingDir, "industrialHirelingRuntime"));
const { syncContractBookmark } = require(path.join(hirelingDir, "industrialHirelingBookmarkLifecycle"));
const { ORDER, ROLE } = require(path.join(hirelingDir, "industrialHirelingContracts"));

const SYSTEM = 30002537;
const OTHER_SYSTEM = 30002538;
const BELT = 40161468;
const BELT_2 = 40161469;

function worldData() {
  const belts = new Map([
    [BELT, { itemID: BELT, itemName: "Belt I", solarSystemID: SYSTEM, x: 1, y: 2, z: 3 }],
    [BELT_2, { itemID: BELT_2, itemName: "Belt II", solarSystemID: SYSTEM, x: 4, y: 5, z: 6 }],
  ]);
  return {
    getSolarSystemByID: (id) => ([SYSTEM, OTHER_SYSTEM].includes(id) ? { solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 } : null),
    getAsteroidBeltByID: (id) => belts.get(id) || null,
    getAsteroidBeltsForSystem: (id) => [...belts.values()].filter((belt) => belt.solarSystemID === id),
  };
}

function anomaly(siteID, fields = {}) {
  return {
    instanceID: siteID + 1_000_000,
    solarSystemID: SYSTEM,
    siteFamily: "ore",
    siteKind: "anomaly",
    lifecycleState: "active",
    position: { x: siteID, y: 0, z: 0 },
    metadata: { siteID, label: `Ore site ${siteID}` },
    ...fields,
  };
}

function dungeonRuntime(summaries) {
  return {
    calls: { bySystem: 0, byFamily: 0 },
    listActiveInstancesBySystem(systemID) {
      this.calls.bySystem += 1;
      return summaries().filter((summary) => summary.solarSystemID === systemID && ["seeded", "active", "paused"].includes(summary.lifecycleState));
    },
    listInstancesByFamily(family) {
      this.calls.byFamily += 1;
      return summaries().filter((summary) => summary.siteFamily === family);
    },
  };
}

test("an ore anomaly's site ID is a site: found by its system, or by id alone", () => {
  const rows = [anomaly(900001), anomaly(900002, { solarSystemID: OTHER_SYSTEM })];
  const runtime = dungeonRuntime(() => rows);
  const catalog = createIndustrialMiningSiteCatalog({ worldData: worldData(), dungeonRuntime: runtime });

  const site = catalog.getSite(900001, SYSTEM);
  assert.equal(catalog.isOreAnomalySite(site), true);
  assert.deepEqual(catalog.describeSite(site), {
    siteID: 900001, siteName: "Ore site 900001", siteType: ORE_ANOMALY_SITE_TYPE, systemID: SYSTEM, instanceID: 1_900_001,
  });
  assert.equal(catalog.getSite(900002, SYSTEM), null, "a site in another system is not this system's");

  const validated = catalog.validateSite(900002, 0);
  assert.equal(validated.success, true, "an order that names only the id finds the anomaly anywhere");
  assert.equal(validated.data.siteDescription.systemID, OTHER_SYSTEM);
  assert.equal(validated.data.siteDescription.siteType, ORE_ANOMALY_SITE_TYPE);
});

test("a belt is still a belt, read without touching the dungeon runtime", () => {
  const runtime = dungeonRuntime(() => [anomaly(900001)]);
  const catalog = createIndustrialMiningSiteCatalog({ worldData: worldData(), dungeonRuntime: runtime });
  const belt = catalog.getSite(BELT, SYSTEM);
  assert.equal(catalog.isOreAnomalySite(belt), false);
  assert.equal(catalog.describeSite(belt).siteType, "asteroid_belt");
  assert.deepEqual(runtime.calls, { bySystem: 0, byFamily: 0 });
  assert.deepEqual(catalog.listSitesForSystem(SYSTEM).map((row) => row.siteID), [BELT, BELT_2],
    "the system's site list stays belts, so a plain mine order still picks a belt");
});

test("a mined out, despawned or non-ore site is not a site", () => {
  const rows = [
    anomaly(900001, { lifecycleState: "completed", lifecycleReason: "depleted" }),
    anomaly(900003, { siteFamily: "gas", siteKind: "signature" }),
    anomaly(900004, { siteKind: "signature" }),
  ];
  const catalog = createIndustrialMiningSiteCatalog({ worldData: worldData(), dungeonRuntime: dungeonRuntime(() => rows) });
  for (const siteID of [900001, 900003, 900004, 123]) {
    assert.equal(catalog.getSite(siteID, SYSTEM), null, `site ${siteID}`);
    assert.equal(catalog.validateSite(siteID, 0).errorMsg, "INDUSTRIAL_HIRELING_SITE_NOT_FOUND");
  }
});

function crew(contractID, assignedSiteID, fields = {}) {
  return {
    contractID,
    ownerCharacterID: 140000001,
    contractKind: "mining_crew",
    role: ROLE.MINER,
    state: "active",
    order: ORDER.SUPPORT_MINING,
    assignedSystemID: SYSTEM,
    assignedSiteID,
    navigation: { phase: "arrived", currentSystemID: SYSTEM },
    ...fields,
  };
}

function observedScene() {
  return { systemID: SYSTEM, sessions: new Map([[1, { characterID: 140000001 }]]), getEntityByID: () => null };
}

function moveHarness(contracts, rows, options = {}) {
  const assigned = [];
  const runtimeRows = options.failingDungeon
    ? { listActiveInstancesBySystem() { throw new Error("reloading"); }, listInstancesByFamily() { throw new Error("reloading"); } }
    : dungeonRuntime(() => rows);
  // Every live anomaly here passes the ore-anomaly rules and no NPC wing holds one;
  // industrialHirelingOreAnomalyFollowup.test.js covers the rules and the claims.
  const anomalyResources = { list: (systemID) => rows
    .filter((row) => row.solarSystemID === systemID && row.lifecycleState !== "completed")
    .map((row) => ({ instanceID: row.instanceID, anchor: { itemID: row.metadata.siteID, signalTrackerAnomalySite: true } })) };
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(), dungeonRuntime: runtimeRows, anomalyResources, npcAnomalyClaims: null,
  });
  const runtime = createIndustrialHirelingRuntime({
    config: {
      livingUniverseEnabled: true,
      industrialHirelingsEnabled: true,
      industrialHirelingsMiningEnabled: true,
      industrialMiningCrewsEnabled: true,
      industrialHirelingsRemoteSitesEnabled: true,
      industrialHirelingsMaxJobsPerPass: 4,
    },
    siteCatalog: catalog,
    contractService: {
      listForAssignedSystem: () => ({ success: true, data: { contracts } }),
      assignSite(input) {
        assigned.push(input);
        if (options.refuse && options.refuse.includes(input.assignedSiteID)) return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SECURITY" };
        return { success: true, data: {} };
      },
    },
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
  });
  runtime.reconcileForObservedScene(observedScene(), options.reconcileOptions || {});
  return assigned;
}

test("a crew whose ore anomaly ran out moves to the next free anomaly in its system", () => {
  const rows = [anomaly(900001, { lifecycleState: "completed" }), anomaly(900002), anomaly(900005)];
  const contracts = [
    crew("done", 900001),
    crew("busy", 900002, { ownerCharacterID: 140000002 }),
  ];
  const assigned = moveHarness(contracts, rows);
  assert.deepEqual(assigned.map((row) => [row.contractID, row.assignedSiteID]), [["done", 900005]],
    "900002 is another employer's crew's anomaly, so the next free one is 900005");
  assert.equal(assigned[0].ownerCharacterID, 140000001);
  assert.match(assigned[0].commandID, /^ore-anomaly-move-on:900001:900005:\d+$/, "unique per move, so a later move between the same two sites is not taken as a replay");
});

test("with no free anomaly left the crew takes a free belt; a crew on a live site stays", () => {
  const rows = [anomaly(900002)];
  const contracts = [
    crew("gone", 900009),
    crew("onAnomaly", 900002),
    crew("onBelt", BELT),
  ];
  const assigned = moveHarness(contracts, rows);
  assert.deepEqual(assigned.map((row) => [row.contractID, row.assignedSiteID]), [["gone", BELT_2]]);
});

test("a later batch of the same pass does not move crews again", () => {
  const rows = [anomaly(900005)];
  // The scene lifecycle resets offset to 0 and passes what it has done.
  const assigned = moveHarness([crew("done", 900009)], rows, { reconcileOptions: { offset: 0, processedContractIDs: ["other"] } });
  assert.deepEqual(assigned, []);
});

test("a paused crew keeps its site: a moving crew does not take it", () => {
  const rows = [anomaly(900002), anomaly(900005)];
  const contracts = [
    crew("done", 900009),
    crew("paused", 900002, { state: "paused", order: ORDER.STANDBY }),
  ];
  const assigned = moveHarness(contracts, rows);
  assert.deepEqual(assigned.map((row) => [row.contractID, row.assignedSiteID]), [["done", 900005]]);
});

test("a crew still travelling, standing by, or in another system is not moved", () => {
  const rows = [anomaly(900002)];
  const contracts = [
    crew("travelling", 900009, { navigation: { phase: "in_transit", currentSystemID: OTHER_SYSTEM } }),
    crew("standby", 900009, { order: ORDER.STANDBY }),
    crew("elsewhere", 900009, { assignedSystemID: OTHER_SYSTEM, navigation: { phase: "arrived", currentSystemID: OTHER_SYSTEM } }),
  ];
  assert.deepEqual(moveHarness(contracts, rows), []);
});

test("an ore anomaly crew's bookmark gets the anomaly's place and name", () => {
  const rows = [anomaly(900001)];
  const catalog = createIndustrialMiningSiteCatalog({ worldData: worldData(), dungeonRuntime: dungeonRuntime(() => rows) });
  const synced = [];
  const result = syncContractBookmark(crew("c1", 900001), {
    config: { industrialHirelingsEnabled: true, industrialHirelingsOperationBookmarksEnabled: true, livingUniverseEnabled: true },
    siteCatalog: catalog,
    bookmarkService: { syncOperationBookmark: (input) => { synced.push(input); return { success: true }; } },
  });
  assert.equal(result.success, true);
  assert.deepEqual(synced[0].site, {
    itemID: 900001, itemName: "Ore site 900001", solarSystemID: SYSTEM, position: { x: 900001, y: 0, z: 0 },
  });

  const beltSynced = [];
  syncContractBookmark(crew("c2", BELT), {
    config: { industrialHirelingsEnabled: true, industrialHirelingsOperationBookmarksEnabled: true, livingUniverseEnabled: true },
    siteCatalog: catalog,
    bookmarkService: { syncOperationBookmark: (input) => { beltSynced.push(input); return { success: true }; } },
  });
  assert.equal("site" in beltSynced[0], false, "a belt's bookmark reads static world data as before");
});

test("a seeded or paused anomaly is still there, so its crew stays", () => {
  const rows = [anomaly(900001, { lifecycleState: "paused" }), anomaly(900002, { lifecycleState: "seeded" })];
  assert.deepEqual(moveHarness([crew("paused", 900001), crew("seeded", 900002)], rows), []);
});

test("when the dungeon runtime cannot be read, no crew is moved off its anomaly", () => {
  assert.deepEqual(moveHarness([crew("onAnomaly", 900001)], [], { failingDungeon: true }), []);
});

test("a refused site is skipped and the next free one is tried", () => {
  const rows = [anomaly(900002), anomaly(900005)];
  const assigned = moveHarness([crew("done", 900009)], rows, { refuse: [900002] });
  assert.deepEqual(assigned.map((row) => row.assignedSiteID), [900002, 900005]);
});

test("an anomaly in another system is a system mismatch, as a belt is", () => {
  const rows = [anomaly(900002, { solarSystemID: OTHER_SYSTEM })];
  const catalog = createIndustrialMiningSiteCatalog({ worldData: worldData(), dungeonRuntime: dungeonRuntime(() => rows) });
  assert.equal(catalog.validateSite(900002, SYSTEM).errorMsg, "INDUSTRIAL_HIRELING_SITE_SYSTEM_MISMATCH");
});
